// GitOps controller: the demo mesh's own Argo CD / Flux. Git is the source of truth; the "cluster" is a live
// directory (default demo-mesh/.state/cluster/mesh) that the change watcher reads and pushes to the pods.
//
//   - Mirror: `git clone --mirror <source>` into <stateDir>/mirror.git, `git fetch --prune` every interval.
//   - Sync: a new revision of the branch is applied to the live directory (atomic writes; files deleted in Git are
//     pruned). Every first-parent commit between the last synced revision and the new one that touches a managed
//     path gives one config revision per changed field (source "gitops", full SHA, author / merger / bot kept apart,
//     commit / merge / sync times separately), because R11's revert analysis needs the later commits.
//   - Drift: a managed live file that differs from Git, field by field.
//       argocd + self-heal on : re-applied from Git after a growing backoff (5, 10, 20, 40 … capped at 180 s, errata 9)
//                               and reported as a self-heal revert (the ownership conflict of scenario G);
//       argocd + self-heal off: left alone and reported as drift;
//       flux                  : every interval re-applies Git whatever the self-heal flag (errata 11: a live patch
//                               silently regresses at the next reconcile, by default 10 minutes later).
//   - Sync window closed (Argo deny window): no apply and no self-heal until it opens.
//   - Paused (Flux suspend / Argo auto-sync off): nothing is fetched or applied; the heartbeat says degraded.
//   - Reporting: after every sync / self-heal / re-apply, and as a heartbeat, POST /api/gitops/controllers/status
//     (wire JSON in runtime/PROTOCOL.md, "GitOps mode"). A platform without that route (404) is retried with a
//     growing backoff, quietly.
//
// Git runs with GIT_TERMINAL_PROMPT=0, no system config and an empty hooks directory; every argument is passed as an
// array (no shell), the source is preceded by `--`, branch and managed paths are validated.

import { execFile, spawn } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { flattenObject, sha } from "./changes.mjs";
import { MESH_KINDS } from "./topology.mjs";

export const DEFAULT_CONTROLLER = "demo-mesh-sync";
export const DEFAULT_REPO_ID = "local/demo-mesh-mesh";
export const DEFAULT_BRANCH = "main";
export const DEFAULT_MANAGED_PATHS = Object.freeze(["destinationrules", "virtualservices", "envoyfilters", "configmaps"]);
/** Reconcile (Git poll) interval per style when none is given: Argo CD ~30 s, Flux 10 min. */
export const DEFAULT_INTERVAL_S = Object.freeze({ argocd: 30, flux: 600 });
/** The platform's own commits (GitProvider author); a commit by it, or by any "[bot]", is a bot change. */
export const PLATFORM_BOT = Object.freeze({ name: "cha-bagan-ops[bot]", email: "ops@cha-bagan.local" });

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const ABSENT = "(absent)";
const TICK_MS = 1000;
const HEARTBEAT_MAX_MS = 30_000;
const SELF_HEAL_BASE_MS = 5_000;
const SELF_HEAL_CAP_MS = 180_000;
const SELF_HEAL_RESET_MS = 10 * 60_000;
const MAX_OUTBOX = 200;
const MAX_DRIFT = 100;
const SEP = "\x1f";
const COMMIT_FORMAT = ["%H", "%P", "%an", "%ae", "%cn", "%ce", "%at", "%ct", "%s"].join("%x1f");

const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}$/;
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const posix = (p) => p.split("\\").join("/");
const pathKey = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

/** `https://user:secret@host/x` → `https://***@host/x`: a source URL is never printed with its credentials. */
export function redactSource(source) {
  return String(source).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]+@/i, "$1***@");
}

/** git with no prompt, no system config, no repo/worktree env leaking in, and (optionally) no hooks. */
export function runGit(args, o = {}) {
  return new Promise((res) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...(o.env ?? {}) };
    for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_COMMON_DIR"]) delete env[k];
    const pre = o.hooksDir ? ["-c", `core.hooksPath=${o.hooksDir}`] : [];
    execFile(
      "git",
      [...pre, ...args],
      { cwd: o.cwd, env, windowsHide: true, timeout: o.timeoutMs ?? 15_000, maxBuffer: 32 * 1024 * 1024, encoding: o.buffer ? "buffer" : "utf8" },
      (err, stdout, stderr) => res({ ok: !err, stdout, stderr: String(stderr ?? "").trim(), error: err ? (err.killed ? "timed out" : String(stderr ?? err.message).trim().split("\n").pop()) : null }),
    );
  });
}

/**
 * Many objects in one git process (`git cat-file --batch`; one spawn instead of one per file, which matters on
 * Windows). `specs` are object names (`<oid>` or `<rev>:<path>`); returns a Map spec → Buffer (missing ones absent).
 */
export function catFiles(gitDir, specs, o = {}) {
  return new Promise((res) => {
    const out = new Map();
    const list = [...new Set(specs)].filter((s) => s && !/[\r\n]/.test(s));
    if (!list.length) return res(out);
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };
    for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_COMMON_DIR"]) delete env[k];
    const pre = o.hooksDir ? ["-c", `core.hooksPath=${o.hooksDir}`] : [];
    const child = spawn("git", [...pre, "--git-dir", gitDir, "cat-file", "--batch"], { env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const chunks = [];
    const timer = setTimeout(() => child.kill(), o.timeoutMs ?? 30_000);
    child.stdout.on("data", (d) => chunks.push(d));
    child.on("error", () => {
      clearTimeout(timer);
      res(out);
    });
    child.on("close", () => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      let pos = 0;
      for (const spec of list) {
        const nl = buf.indexOf(0x0a, pos);
        if (nl < 0) break;
        const header = buf.subarray(pos, nl).toString("utf-8");
        pos = nl + 1;
        const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
        if (!m) continue; // "<spec> missing" / "ambiguous": nothing follows
        const size = Number(m[2]);
        if (m[1] === "blob") out.set(spec, buf.subarray(pos, pos + size));
        pos += size + 1;
      }
      res(out);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(`${list.join("\n")}\n`);
  });
}

function validateManagedPath(p) {
  const s = posix(String(p)).replace(/\/+$/, "");
  if (!s || s.startsWith("/") || s.startsWith("-") || /(^|\/)\.\.?(\/|$)/.test(s) || /[:*?"<>|\x00-\x1f]/.test(s)) throw new Error(`managed path ${JSON.stringify(p)} must be a plain relative path`);
  return s;
}

function parseJson(buf) {
  if (!buf) return null;
  try {
    const v = JSON.parse(buf.toString("utf-8").replace(/^\uFEFF/, ""));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function fieldsOf(rel, buf) {
  if (!buf) return {};
  if (!rel.endsWith(".json")) return { "(content)": sha(buf).slice(0, 12) };
  const obj = parseJson(buf);
  return obj ? flattenObject(obj) : { "(document)": "(invalid JSON)" };
}

function diffFields(a, b) {
  const out = [];
  for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const from = a[field] ?? ABSENT;
    const to = b[field] ?? ABSENT;
    if (from !== to) out.push({ field, from, to });
  }
  return out;
}

function objectRefOf(rel, buf) {
  const parts = rel.split("/");
  const kind = MESH_KINDS[parts[0]];
  if (!kind) return rel;
  const obj = parseJson(buf);
  const name = (obj?.metadata?.name && String(obj.metadata.name)) || parts[parts.length - 1].replace(/\.json$/, "");
  return `${kind}/${name}`;
}

function parseCommit(line) {
  const [sha1, parents, an, ae, cn, ce, at, ct, ...subject] = String(line).replace(/\r?\n$/, "").split(SEP);
  return {
    sha: sha1,
    parents: parents ? parents.split(" ").filter(Boolean) : [],
    authorName: an,
    authorEmail: ae,
    committerName: cn,
    committerEmail: ce,
    authoredAtMs: Number(at) * 1000,
    committedAtMs: Number(ct) * 1000,
    // Commit text is untrusted: one line, no control characters, bounded.
    subject: subject.join(SEP).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 300),
  };
}

const isBot = (name, email) => /\[bot\]$/i.test(name ?? "") || /\[bot\]@/i.test(email ?? "") || email === PLATFORM_BOT.email || name === PLATFORM_BOT.name;
const who = (name, email) => (/\[bot\]$/i.test(name ?? "") ? name : email || name || "unknown");

export class GitOpsController {
  /**
   * @param {{ source: string, branch: string, repoId: string, managedPaths: string[], liveDir: string, stateDir: string,
   *           intervalS: number, selfHeal: boolean, style: "argocd" | "flux", changes: import("./changes.mjs").ChangeWatcher | null,
   *           report?: (payload: object) => Promise<void>, log: (rec: object) => void, now?: () => number,
   *           controller?: string, syncWindow?: { open: boolean, opensAtMs?: number, reason?: string },
   *           paused?: boolean, selfHealBackoffMs?: number, selfHealCapMs?: number }} o
   */
  constructor(o) {
    if (!o?.source || String(o.source).startsWith("-")) throw new Error("GitOpsController: source (a bare repo path or a git URL) is required");
    this.source = String(o.source);
    this.branch = o.branch ?? DEFAULT_BRANCH;
    if (!BRANCH_RE.test(this.branch)) throw new Error(`GitOpsController: invalid branch ${JSON.stringify(this.branch)}`);
    this.repoId = o.repoId ?? DEFAULT_REPO_ID;
    this.managedPaths = (o.managedPaths?.length ? o.managedPaths : DEFAULT_MANAGED_PATHS).map(validateManagedPath);
    this.liveDir = resolve(o.liveDir);
    this.stateDir = resolve(o.stateDir);
    this.mirrorDir = join(this.stateDir, "mirror.git");
    this.hooksDir = join(this.stateDir, "no-hooks");
    this.statePath = join(this.stateDir, "controller.json");
    this.style = o.style === "flux" ? "flux" : "argocd";
    this.intervalS = Number(o.intervalS) > 0 ? Number(o.intervalS) : DEFAULT_INTERVAL_S[this.style];
    this.selfHeal = o.selfHeal === true;
    this.changes = o.changes ?? null;
    this.reportFn = typeof o.report === "function" ? o.report : null;
    this.logFn = typeof o.log === "function" ? o.log : () => {};
    this.now = o.now ?? (() => Date.now());
    this.controller = o.controller ?? DEFAULT_CONTROLLER;
    this.window = { open: true, opensAtMs: null, reason: null };
    if (o.syncWindow) this.setWindow(o.syncWindow, { quiet: true });
    this.paused = o.paused === true;
    this.healBaseMs = o.selfHealBackoffMs ?? SELF_HEAL_BASE_MS;
    this.healCapMs = o.selfHealCapMs ?? SELF_HEAL_CAP_MS;

    /** Persisted: { revision, syncedAtMs, committedAtMs, seq } */
    this.st = { revision: null, syncedAtMs: null, committedAtMs: null, seq: 0 };
    this.head = null;
    this.health = "healthy";
    this.lastError = null;
    this.lastFetchOk = null;
    this.lastReconcileAtMs = null;
    this.nextFetchAtMs = 0;
    this.nextHeartbeatAtMs = 0;
    this.drift = [];
    this.desiredCache = { rev: null, files: null };
    /** rel → { count, lastHealMs, firstSeenMs, sig } */
    this.heal = new Map();
    this.driftSig = "";
    this.outbox = [];
    this.heartbeatPending = false;
    this.retryAtMs = 0;
    this.failures = 0;
    this.lastProblem = null;
    this.flushing = false;
    this.initialized = false;
    this.running = Promise.resolve();
    this.busy = false;
    this.timer = null;
    this.stopped = false;
  }

  // ---------- public API ----------

  /** Mirror the source, apply the branch head, then reconcile every second (Git polled every intervalS). */
  async start() {
    this.stopped = false;
    await this.reconcileNow();
    if (!this.timer && !this.stopped) {
      this.timer = setInterval(() => void this.tick(), TICK_MS);
      this.timer.unref?.();
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A full reconcile now: fetch, sync a new revision, handle drift, report. Returns what it did. */
  reconcileNow() {
    return this.exclusive(() => this.reconcile());
  }

  /** Sync window: closed = no apply and no self-heal until `opensAtMs` (or until opened again). */
  setWindow(w, o = {}) {
    const open = w?.open !== false;
    this.window = { open, opensAtMs: open ? null : Number.isFinite(w?.opensAtMs) ? w.opensAtMs : null, reason: open ? null : (w?.reason ?? "deny window") };
    if (!o.quiet) this.say("info", open ? `sync window open` : `sync window closed (${this.window.reason})${this.window.opensAtMs ? ` until ${iso(this.window.opensAtMs)}` : ""}: no sync, no self-heal`);
    if (open) this.nextFetchAtMs = 0;
    this.heartbeatPending = true;
  }

  /** Pause (true) or resume (false) reconciliation. */
  pause(p) {
    this.paused = p !== false;
    this.say("info", this.paused ? "paused: nothing is fetched or applied until resumed" : "resumed");
    if (!this.paused) this.nextFetchAtMs = 0;
    this.heartbeatPending = true;
  }

  /** Everything the platform (collector context, status) needs, in camelCase. */
  state() {
    return {
      controller: this.controller,
      repositoryId: this.repoId,
      branch: this.branch,
      kind: this.style,
      selfHeal: this.selfHeal,
      reconcileIntervalSeconds: this.intervalS,
      managedPaths: [...this.managedPaths],
      syncWindow: { ...this.window },
      paused: this.paused,
      health: this.healthNow(),
      lastError: this.lastError,
      revision: this.st.revision,
      headRevision: this.head,
      syncedAtMs: this.st.syncedAtMs,
      lastReconcileAtMs: this.lastReconcileAtMs,
      reachable: this.lastFetchOk !== false,
      drift: this.drift.map((d) => ({ ...d })),
      pendingReports: this.outbox.length,
    };
  }

  /**
   * Who owns a live file: the controller when `abs` is inside the live directory under a managed path (else null).
   * The remediator refuses to write a GitOps-owned file (change Git through a PR instead).
   */
  ownerOf(abs) {
    if (!abs) return null;
    const rel = relative(this.liveDir, resolve(abs));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    const p = posix(rel);
    if (!this.managedPaths.some((m) => p === m || p.startsWith(`${m}/`))) return null;
    return { controller: this.controller, repository: this.repoId, branch: this.branch, path: p, selfHeal: this.selfHeal, style: this.style };
  }

  /** The status wire JSON (POST /api/gitops/controllers/status) without a sync report: a heartbeat. */
  statusPayload() {
    return {
      controller: this.controller,
      repository: this.repoId,
      branch: this.branch,
      kind: this.style,
      self_heal: this.selfHeal,
      reconcile_interval_seconds: this.intervalS,
      sync_window: { open: this.window.open, reason: this.window.reason ?? null, opens_at: iso(this.window.opensAtMs) },
      health: this.healthNow(),
      revision: this.st.revision,
      synced_at: iso(this.st.syncedAtMs),
      drift: this.drift.slice(0, MAX_DRIFT).map((d) => ({ object: d.object, field: d.field, live_value: d.liveValue, git_value: d.gitValue })),
    };
  }

  /** One timer step (every second): fetch when due, self-heal (argocd) on drift, open an expired window, report. */
  async tick() {
    if (this.busy || this.stopped) return;
    await this.exclusive(async () => {
      const now = this.now();
      this.maybeOpenWindow(now);
      if (now >= this.nextFetchAtMs) await this.reconcile();
      else if (!this.paused && this.window.open && this.style === "argocd" && this.st.revision) await this.handleDrift(this.selfHeal ? "self_heal" : null);
      if (now >= this.nextHeartbeatAtMs) this.heartbeatPending = true;
    });
    await this.flush();
  }

  // ---------- reconcile ----------

  async exclusive(fn) {
    const run = this.running.then(async () => {
      this.busy = true;
      try {
        return await fn();
      } finally {
        this.busy = false;
      }
    });
    this.running = run.catch(() => {});
    return run;
  }

  async reconcile() {
    await this.init();
    const now = this.now();
    this.maybeOpenWindow(now);
    this.nextFetchAtMs = now + this.intervalS * 1000;
    this.heartbeatPending = true;
    const result = { revision: this.st.revision, head: this.head, applied: false, trigger: null, deferred: null, changed: [], selfHealReverts: [], drift: [], report: null };
    if (this.paused) {
      result.deferred = "paused";
      result.drift = this.drift;
      await this.flush();
      return result;
    }
    const fetched = await this.fetch();
    this.lastReconcileAtMs = now;
    if (fetched) this.head = fetched;
    result.head = this.head;

    if (!this.window.open) {
      if (this.st.revision) this.drift = await this.computeDrift(await this.desiredAt(this.st.revision));
      if (this.head && this.head !== this.st.revision) this.sayOnce(`window:${this.head}`, "info", `sync window closed (${this.window.reason}): revision ${this.head.slice(0, 7)} waits${this.window.opensAtMs ? ` until ${iso(this.window.opensAtMs)}` : ""}`);
      result.deferred = "window_closed";
      result.drift = this.drift;
      await this.flush();
      return result;
    }

    if (this.head && this.head !== this.st.revision) {
      const r = await this.syncTo(this.head);
      Object.assign(result, r, { applied: true, trigger: "new_revision", revision: this.st.revision });
    } else if (this.st.revision) {
      const trig = this.style === "flux" ? "interval" : this.selfHeal ? "self_heal" : null;
      const r = await this.handleDrift(trig);
      if (r) Object.assign(result, r);
    }
    result.drift = this.drift;
    await this.flush();
    return result;
  }

  async init() {
    if (this.initialized) return;
    await mkdir(this.stateDir, { recursive: true });
    await mkdir(this.hooksDir, { recursive: true });
    await mkdir(this.liveDir, { recursive: true });
    try {
      const doc = JSON.parse(await readFile(this.statePath, "utf-8"));
      if (doc?.version === 1 && doc.source === this.source && doc.branch === this.branch && doc.repoId === this.repoId) {
        this.st = { revision: doc.revision ?? null, syncedAtMs: doc.syncedAtMs ?? null, committedAtMs: doc.committedAtMs ?? null, seq: Number(doc.seq) || 0 };
      } else if (doc?.version === 1) this.st.seq = Number(doc.seq) || 0;
    } catch {
      /* first start */
    }
    // An emptied live directory is synced from scratch.
    if (this.st.revision && (await this.listLive()).size === 0) this.st.revision = null;
    await this.ensureMirror();
    this.initialized = true;
  }

  async ensureMirror() {
    const there = await stat(this.mirrorDir).then(() => true, () => false);
    const have = there ? await runGit(["--git-dir", this.mirrorDir, "config", "--get", "remote.origin.url"], { hooksDir: this.hooksDir }) : { ok: false };
    if (have.ok && have.stdout.trim() === this.source) return;
    if (have.ok) await rm(this.mirrorDir, { recursive: true, force: true });
    else if (there) await rm(this.mirrorDir, { recursive: true, force: true });
    const r = await runGit(["clone", "--mirror", "--quiet", "--", this.source, this.mirrorDir], { hooksDir: this.hooksDir, timeoutMs: 120_000 });
    if (!r.ok) throw new Error(`could not mirror ${redactSource(this.source)}: ${redactSource(r.error ?? "")}`);
    this.lastFetchOk = true;
    this.justCloned = true;
  }

  /** `git fetch --prune`, then the branch head (null when unreachable and never fetched). */
  async fetch() {
    // Right after the clone the mirror is current: no second network round-trip.
    const f = this.justCloned ? { ok: true } : await runGit(["--git-dir", this.mirrorDir, "fetch", "--prune", "--quiet", "origin"], { hooksDir: this.hooksDir, timeoutMs: 60_000 });
    this.justCloned = false;
    if (!f.ok) {
      this.lastFetchOk = false;
      this.lastError = `fetch failed: ${redactSource(f.error ?? "")}`;
      this.sayOnce(`fetch:${this.lastError}`, "warning", `could not fetch ${redactSource(this.source)} (${redactSource(f.error ?? "")}); keeping ${this.st.revision ? this.st.revision.slice(0, 7) : "nothing"}`);
    } else {
      if (this.lastFetchOk === false) this.say("info", `fetching ${redactSource(this.source)} again`);
      this.lastFetchOk = true;
      if (this.lastError?.startsWith("fetch failed")) this.lastError = null;
    }
    const h = await runGit(["--git-dir", this.mirrorDir, "rev-parse", "--verify", "--quiet", `refs/heads/${this.branch}^{commit}`], { hooksDir: this.hooksDir });
    if (!h.ok || !/^[0-9a-f]{40,64}$/.test(h.stdout.trim())) {
      this.lastError = `branch ${this.branch} not found in ${redactSource(this.source)}`;
      this.sayOnce(`branch:${this.branch}`, "warning", this.lastError);
      return null;
    }
    return h.stdout.trim();
  }

  maybeOpenWindow(now) {
    if (!this.window.open && this.window.opensAtMs !== null && now >= this.window.opensAtMs) {
      this.window = { open: true, opensAtMs: null, reason: null };
      this.nextFetchAtMs = 0;
      this.heartbeatPending = true;
      this.say("info", "sync window opened");
    }
  }

  healthNow() {
    if (this.lastFetchOk === false || (this.lastError && !this.lastError.startsWith("fetch failed"))) return "error";
    if (this.paused) return "degraded";
    return "healthy";
  }

  // ---------- Git reads ----------

  async git(args, o) {
    return runGit(["--git-dir", this.mirrorDir, ...args], { hooksDir: this.hooksDir, ...(o ?? {}) });
  }

  async commit(rev) {
    const r = await this.git(["log", "-1", "--no-show-signature", `--format=${COMMIT_FORMAT}`, rev]);
    return r.ok && r.stdout.trim() ? parseCommit(r.stdout.trim()) : null;
  }

  /** Managed files of `rev`: rel → { buf, hash }. Cached for the last revision asked. */
  async desiredAt(rev) {
    if (this.desiredCache.rev === rev) return this.desiredCache.files;
    const r = await this.git(["ls-tree", "-r", "-z", "--full-tree", rev, "--", ...this.managedPaths], { buffer: true });
    if (!r.ok) throw new Error(`cannot list ${rev.slice(0, 7)}: ${r.error}`);
    const entries = [];
    for (const entry of r.stdout.toString("utf-8").split("\0")) {
      const m = /^(\d+) blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
      if (m && this.safeRel(posix(m[3]))) entries.push({ oid: m[2], rel: posix(m[3]) });
    }
    const blobs = await catFiles(this.mirrorDir, entries.map((e) => e.oid), { hooksDir: this.hooksDir });
    const files = new Map();
    for (const { oid, rel } of entries) {
      const content = blobs.get(oid);
      if (content) files.set(rel, { buf: content, hash: sha(content) });
    }
    this.desiredCache = { rev, files };
    return files;
  }

  /** First-parent commits after `prev` up to `rev` that touch a managed path (null: no linear history to walk). */
  async commitsBetween(prev, rev) {
    const anc = await this.git(["merge-base", "--is-ancestor", prev, rev]);
    if (!anc.ok) return null;
    const r = await this.git(["rev-list", "--reverse", "--first-parent", `${prev}..${rev}`, "--", ...this.managedPaths]);
    if (!r.ok) return null;
    return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  }

  /** Per-commit, per-field revisions of one first-parent commit (a merge: the branch's last commit per file). */
  async revisionsOfCommit(c) {
    const info = await this.commit(c);
    if (!info) return [];
    const p1 = info.parents[0] ?? EMPTY_TREE;
    const merge = info.parents.length > 1;
    const d = await this.git(["diff", "--name-only", "-z", "--no-renames", p1, c, "--", ...this.managedPaths]);
    if (!d.ok) return [];
    const out = [];
    const rels = d.stdout.split("\0").filter(Boolean).map(posix).filter((rel) => this.safeRel(rel));
    const blobs = await catFiles(this.mirrorDir, rels.flatMap((rel) => [...(info.parents[0] ? [`${p1}:${rel}`] : []), `${c}:${rel}`]), { hooksDir: this.hooksDir });
    for (const rel of rels) {
      const before = info.parents[0] ? (blobs.get(`${p1}:${rel}`) ?? null) : null;
      const after = blobs.get(`${c}:${rel}`) ?? null;
      let change = info;
      if (merge) {
        const l = await this.git(["log", "-1", "--no-show-signature", `--format=${COMMIT_FORMAT}`, `${info.parents[0]}..${info.parents[1]}`, "--", rel]);
        change = l.ok && l.stdout.trim() ? parseCommit(l.stdout.trim()) : ((await this.commit(info.parents[1])) ?? info);
      }
      const objectRef = objectRefOf(rel, after ?? before);
      for (const f of diffFields(fieldsOf(rel, before), fieldsOf(rel, after))) {
        out.push({
          rel,
          objectRef,
          descriptor: {
            path: rel,
            field: f.field,
            previousValue: f.from,
            currentValue: f.to,
            commitSha: change.sha,
            author: who(change.authorName, change.authorEmail),
            authorKind: isBot(change.authorName, change.authorEmail) ? "bot" : "human",
            // The merge commit's author is the one who merged (a forge's web merge commits as the forge itself).
            mergedBy: merge ? who(info.authorName, info.authorEmail) : undefined,
            committedAtMs: change.committedAtMs,
            mergedAtMs: info.committedAtMs,
            message: change.subject,
            isEmergency: /^EMERGENCY-/.test(change.subject) || (merge && /^EMERGENCY-/.test(info.subject)),
            ...(merge ? { mergeCommitSha: info.sha } : {}),
            trigger: "gitops_sync",
          },
        });
      }
    }
    return out;
  }

  // ---------- live directory ----------

  safeRel(rel) {
    if (!rel || rel.startsWith("/") || /(^|\/)\.\.?(\/|$)/.test(rel) || /[:\x00]/.test(rel)) return false;
    if (!this.managedPaths.some((m) => rel === m || rel.startsWith(`${m}/`))) return false;
    const abs = resolve(this.liveDir, rel);
    const back = relative(this.liveDir, abs);
    return !!back && !back.startsWith("..") && !isAbsolute(back);
  }

  liveAbs(rel) {
    return resolve(this.liveDir, rel);
  }

  /** Managed files in the live directory: rel → { abs, buf, hash }. */
  async listLive() {
    const out = new Map();
    const walk = async (dirRel) => {
      let entries = [];
      try {
        entries = await readdir(join(this.liveDir, dirRel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const rel = `${dirRel}/${e.name}`;
        if (e.isDirectory()) await walk(rel);
        else if (e.isFile() && !e.name.endsWith(".tmp") && this.safeRel(rel)) {
          try {
            const buf = await readFile(join(this.liveDir, rel));
            out.set(rel, { abs: this.liveAbs(rel), buf, hash: sha(buf) });
          } catch {
            /* vanished */
          }
        }
      }
    };
    for (const m of this.managedPaths) {
      const st = await stat(join(this.liveDir, m)).catch(() => null);
      if (st?.isDirectory()) await walk(m);
      else if (st?.isFile() && this.safeRel(m)) out.set(m, { abs: this.liveAbs(m), buf: await readFile(join(this.liveDir, m)), hash: "" });
    }
    for (const v of out.values()) if (!v.hash) v.hash = sha(v.buf);
    return out;
  }

  /** Per-object differences between Git (`desired`) and the live directory. Formatting-only differences are not drift. */
  async computeDrift(desired, live) {
    live = live ?? (await this.listLive());
    const out = [];
    for (const rel of [...new Set([...desired.keys(), ...live.keys()])].sort()) {
      const g = desired.get(rel);
      const l = live.get(rel);
      if (g && l && g.hash === l.hash) continue;
      const diffs = diffFields(fieldsOf(rel, g?.buf ?? null), fieldsOf(rel, l?.buf ?? null));
      if (g && l && diffs.length === 0) continue;
      const objectRef = objectRefOf(rel, g?.buf ?? l?.buf);
      const fields = diffs.length ? diffs : [{ field: "(object)", from: g ? "(present)" : ABSENT, to: l ? "(present)" : ABSENT }];
      for (const f of fields) out.push({ object: objectRef, path: rel, field: f.field, liveValue: f.to, gitValue: f.from });
    }
    return out;
  }

  async writeLive(rel, buf, attribution) {
    const abs = this.liveAbs(rel);
    if (this.changes) this.changes.expectChange(abs, buf ? sha(buf) : null, attribution);
    if (!buf) {
      await unlink(abs).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      return abs;
    }
    await mkdir(dirname(abs), { recursive: true });
    const tmp = join(dirname(abs), `.${rel.split("/").pop()}.gitops-${process.pid}.tmp`);
    await writeFile(tmp, buf);
    for (let i = 0; ; i++) {
      try {
        await rename(tmp, abs);
        break;
      } catch (e) {
        // Windows: a reader holding the file open makes rename fail briefly.
        if (i >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
          await unlink(tmp).catch(() => {});
          throw e;
        }
        await new Promise((r) => setTimeout(r, 50 * (i + 1)));
      }
    }
    return abs;
  }

  /** Let the change watcher record writes (and out-of-band edits) now, if it is running. */
  async settle(absList) {
    if (!this.changes?.ready) return;
    for (const abs of absList) this.changes.invalidate(abs);
    await this.changes.scanNow();
  }

  /** The newest non-gitops revision of `abs`.`field` (the out-of-band change a sync or self-heal replaces). */
  outOfBand(abs, field) {
    const revs = this.changes?.revisions ?? [];
    const k = pathKey(abs);
    for (let i = revs.length - 1; i >= 0; i--) {
      const r = revs[i];
      if (r.field !== field || !r.abs || pathKey(r.abs) !== k) continue;
      if (r.source === "gitops") return null;
      return r;
    }
    return null;
  }

  // ---------- sync a new revision ----------

  async syncTo(rev) {
    const now = this.now();
    const prev = this.st.revision;
    const info = await this.commit(rev);
    const desired = await this.desiredAt(rev);
    const history = new Map(); // rel → descriptors
    const changed = [];
    let commits = [];
    if (prev) {
      const list = await this.commitsBetween(prev, rev);
      if (list) {
        commits = list;
        for (const c of list) {
          for (const x of await this.revisionsOfCommit(c)) {
            if (!history.has(x.rel)) history.set(x.rel, []);
            history.get(x.rel).push(x.descriptor);
            changed.push({ object: x.objectRef, path: x.rel, field: x.descriptor.field, from: x.descriptor.previousValue, to: x.descriptor.currentValue, commit: x.descriptor.commitSha });
          }
        }
      } else {
        // Not a fast-forward (force-push / rewrite): one step from the old tree to the new one, attributed to `rev`.
        const old = await this.desiredAt(prev).catch(() => new Map());
        this.desiredCache = { rev: null, files: null };
        await this.desiredAt(rev);
        for (const rel of new Set([...old.keys(), ...desired.keys()])) {
          for (const f of diffFields(fieldsOf(rel, old.get(rel)?.buf ?? null), fieldsOf(rel, desired.get(rel)?.buf ?? null))) {
            const d = this.headDescriptor(info, rel, f, "history rewritten; applied as one change");
            if (!history.has(rel)) history.set(rel, []);
            history.get(rel).push(d);
            changed.push({ object: objectRefOf(rel, desired.get(rel)?.buf ?? old.get(rel)?.buf), path: rel, field: f.field, from: f.from, to: f.to, commit: rev });
          }
        }
        this.say("warning", `${this.branch} moved from ${prev.slice(0, 7)} to ${rev.slice(0, 7)} without a fast-forward (history rewritten)`);
      }
    }

    // Apply: every managed file whose live content differs from Git (new commits, and drift the sync overwrites).
    // Out-of-band edits are recorded first, so the revisions that replace them can name them.
    let live = await this.listLive();
    if (prev) {
      const differing = [...live].filter(([rel, l]) => desired.get(rel)?.hash !== l.hash).map(([, l]) => l.abs);
      if (differing.length) {
        await this.settle(differing);
        live = await this.listLive();
      }
    }
    const written = [];
    const touched = new Set();
    for (const rel of [...new Set([...desired.keys(), ...live.keys()])].sort()) {
      const g = desired.get(rel);
      const l = live.get(rel);
      const descriptors = history.get(rel) ?? [];
      if (g && l && g.hash === l.hash) {
        if (descriptors.length && this.changes?.ready) this.changes.recordGitOpsRevisions(l.abs, descriptors);
        if (descriptors.length) touched.add(rel);
        continue;
      }
      const covered = new Set(descriptors.map((d) => d.field));
      const reverted = {};
      for (const f of diffFields(fieldsOf(rel, l?.buf ?? null), fieldsOf(rel, g?.buf ?? null))) {
        if (covered.has(f.field)) continue;
        const oob = prev ? this.outOfBand(this.liveAbs(rel), f.field) : null;
        if (oob) reverted[f.field] = oob.id;
        // Live drift (or a first sync) that this sync overwrites: part of what changed in the cluster.
        if (prev) changed.push({ object: objectRefOf(rel, g?.buf ?? l?.buf), path: rel, field: f.field, from: f.from, to: f.to, commit: rev });
      }
      const attribution = {
        kind: "gitops_sync",
        controller: this.controller,
        revision: rev,
        revisions: descriptors,
        reverted,
        // No earlier sync: the whole tree arrives as the head commit's content.
        ...(prev ? {} : { author: who(info?.authorName, info?.authorEmail), authorKind: isBot(info?.authorName, info?.authorEmail) ? "bot" : "human" }),
        committedAtMs: info?.committedAtMs,
        mergedAtMs: info?.committedAtMs,
      };
      written.push(await this.writeLive(rel, g?.buf ?? null, attribution));
      touched.add(rel);
    }
    await this.settle(written);

    this.st.revision = rev;
    this.st.syncedAtMs = now;
    this.st.committedAtMs = info?.committedAtMs ?? null;
    this.lastError = null;
    this.heal.clear();
    this.drift = await this.computeDrift(desired);
    await this.persist();
    this.say(
      "info",
      `synced ${this.repoId}@${rev.slice(0, 7)} (${this.branch}${prev ? `, ${commits.length} commit${commits.length === 1 ? "" : "s"} since ${prev.slice(0, 7)}` : ", first sync"}; ${written.length} file${written.length === 1 ? "" : "s"} applied)${info?.subject ? `: ${info.subject}` : ""}`,
    );
    const report = this.queueReport("new_revision", changed, [...touched], [], desired);
    return { changed, selfHealReverts: [], report };
  }

  headDescriptor(info, rel, f, note) {
    return {
      path: rel,
      field: f.field,
      previousValue: f.from,
      currentValue: f.to,
      commitSha: info?.sha,
      author: who(info?.authorName, info?.authorEmail),
      authorKind: isBot(info?.authorName, info?.authorEmail) ? "bot" : "human",
      mergedBy: undefined,
      committedAtMs: info?.committedAtMs,
      mergedAtMs: info?.committedAtMs,
      message: `${info?.subject ?? ""} (${note})`.trim(),
      isEmergency: /^EMERGENCY-/.test(info?.subject ?? ""),
      trigger: "gitops_sync",
    };
  }

  // ---------- drift: self-heal / re-apply / report ----------

  /**
   * `trigger`: "self_heal" (argocd, self-heal on: re-apply after the backoff), "interval" (flux: re-apply now),
   * null (argocd, self-heal off: only record the drift).
   */
  async handleDrift(trigger) {
    const rev = this.st.revision;
    if (!rev) return null;
    const desired = await this.desiredAt(rev);
    let live = await this.listLive();
    let drift = await this.computeDrift(desired, live);
    const now = this.now();
    const sig = drift.map((d) => `${d.path}|${d.field}|${d.liveValue}`).join("\n");
    if (sig !== this.driftSig) {
      this.driftSig = sig;
      this.heartbeatPending = true;
      if (drift.length && !trigger) {
        const objs = [...new Set(drift.map((d) => d.object))];
        this.say("warning", `drift: ${objs.join(", ")} differ from ${rev.slice(0, 7)} (${drift.slice(0, 3).map((d) => `${d.field.split(".").pop()} live ${d.liveValue}, git ${d.gitValue}`).join("; ")}); self-heal is off, left as is`);
      }
    }
    // Objects back in sync on their own: forget their first-seen time (the flap count decays on its own).
    for (const [rel, h] of this.heal) if (!drift.some((d) => d.path === rel)) h.firstSeenMs = null;
    if (!drift.length || !trigger) {
      this.drift = drift;
      return null;
    }

    const due = [];
    for (const rel of new Set(drift.map((d) => d.path))) {
      if (trigger === "interval") {
        due.push(rel);
        continue;
      }
      let h = this.heal.get(rel);
      if (!h) this.heal.set(rel, (h = { count: 0, lastHealMs: null, firstSeenMs: null }));
      if (h.lastHealMs !== null && now - h.lastHealMs > SELF_HEAL_RESET_MS) h.count = 0;
      if (h.firstSeenMs === null) h.firstSeenMs = now;
      const wait = Math.min(this.healBaseMs * 2 ** h.count, this.healCapMs);
      if (now - h.firstSeenMs >= wait) due.push(rel);
    }
    if (!due.length) {
      this.drift = drift;
      return null;
    }

    // Make sure the out-of-band edits are recorded (and named) before Git overwrites them.
    await this.settle(due.map((rel) => this.liveAbs(rel)));
    live = await this.listLive();
    const info = await this.commit(rev);
    const changed = [];
    const reverts = [];
    const written = [];
    for (const rel of due) {
      const g = desired.get(rel);
      const l = live.get(rel);
      if (g && l && g.hash === l.hash) continue;
      const diffs = diffFields(fieldsOf(rel, g?.buf ?? null), fieldsOf(rel, l?.buf ?? null));
      const objectRef = objectRefOf(rel, g?.buf ?? l?.buf);
      const reverted = {};
      for (const f of diffs) {
        const oob = this.outOfBand(this.liveAbs(rel), f.field);
        if (oob) reverted[f.field] = oob.id;
        changed.push({ object: objectRef, path: rel, field: f.field, from: f.to, to: f.from, commit: rev });
        if (trigger === "self_heal") {
          reverts.push({ object: objectRef, field: f.field, live_value: f.to, git_value: f.from, ...(oob ? { reverted_revision_id: oob.id, author: oob.author } : {}) });
        }
      }
      written.push(
        await this.writeLive(rel, g?.buf ?? null, {
          kind: trigger === "self_heal" ? "gitops_self_heal" : "gitops_reapply",
          controller: this.controller,
          revision: rev,
          revisions: [],
          reverted,
          committedAtMs: info?.committedAtMs,
        }),
      );
      if (trigger === "self_heal") {
        const h = this.heal.get(rel);
        h.count += 1;
        h.lastHealMs = now;
        h.firstSeenMs = null;
      }
      const shown = diffs.slice(0, 3).map((f) => `${f.field.split(".").pop()} ${f.to} → ${f.from}`).join(", ");
      const ids = [...new Set(Object.values(reverted))];
      this.say(
        trigger === "self_heal" ? "warning" : "info",
        trigger === "self_heal"
          ? `self-heal: re-applied ${rev.slice(0, 7)} to ${objectRef} over out-of-band change ${ids.join(", ") || "(unrecorded)"} (${shown}); next self-heal of it after ${Math.round(Math.min(this.healBaseMs * 2 ** this.heal.get(rel).count, this.healCapMs) / 1000)} s`
          : `reconcile: re-applied ${rev.slice(0, 7)} to ${objectRef} (${shown})${ids.length ? `; out-of-band change ${ids.join(", ")} overwritten` : ""}`,
      );
    }
    await this.settle(written);
    this.drift = await this.computeDrift(desired);
    this.driftSig = this.drift.map((d) => `${d.path}|${d.field}|${d.liveValue}`).join("\n");
    if (!written.length) return null;
    const report = this.queueReport(trigger, changed, due, reverts, desired);
    return { trigger, changed, selfHealReverts: reverts, report };
  }

  // ---------- reporting ----------

  queueReport(trigger, changed, touchedRels, reverts, desired) {
    this.st.seq += 1;
    void this.persist();
    const objects = touchedRels.map((rel) => {
      const buf = desired.get(rel)?.buf ?? null;
      return { object: objectRefOf(rel, buf), path: rel, fields: buf ? fieldsOf(rel, buf) : {} };
    });
    const payload = {
      ...this.statusPayload(),
      report: {
        report_id: `${this.controller}:${this.st.revision}:${this.st.seq}`,
        trigger,
        changed,
        objects,
        self_heal_reverts: reverts,
      },
    };
    this.outbox.push(payload);
    if (this.outbox.length > MAX_OUTBOX) this.outbox.splice(0, this.outbox.length - MAX_OUTBOX);
    return payload;
  }

  /** Send queued reports in order, then a heartbeat if one is due. Failures back off; nothing is lost but the oldest. */
  async flush() {
    if (!this.reportFn) {
      this.heartbeatPending = false;
      return;
    }
    const now = this.now();
    if (this.flushing || now < this.retryAtMs) return;
    this.flushing = true;
    try {
      while (this.outbox.length) {
        await this.reportFn(this.outbox[0]);
        this.outbox.shift();
        this.heartbeatPending = false;
      }
      if (this.heartbeatPending) {
        await this.reportFn(this.statusPayload());
        this.heartbeatPending = false;
      }
      this.nextHeartbeatAtMs = this.now() + Math.min(this.intervalS * 1000, HEARTBEAT_MAX_MS);
      if (this.failures) this.say("info", `platform accepts controller status again (${this.outbox.length} queued)`);
      this.failures = 0;
      this.lastProblem = null;
    } catch (e) {
      this.failures += 1;
      const status = Number(e?.status) || null;
      // 404: a platform without the GitOps routes yet; ask rarely. Anything else: a short, growing backoff.
      const backoff = status === 404 ? Math.min(30_000 * 2 ** (this.failures - 1), 300_000) : Math.min(2_000 * 2 ** (this.failures - 1), 60_000);
      this.retryAtMs = this.now() + backoff;
      const problem = status ? `HTTP ${status}` : String(e?.message ?? e).slice(0, 120);
      if (problem !== this.lastProblem) {
        this.lastProblem = problem;
        this.say(
          status === 404 ? "info" : "warning",
          status === 404
            ? `the platform has no /api/gitops/controllers/status yet (404); status is kept and retried every ${Math.round(backoff / 1000)} s or so`
            : `could not report status (${problem}${status === 401 ? ": check LIVE_INGEST_TOKEN" : ""}); retrying`,
        );
      }
    } finally {
      this.flushing = false;
    }
  }

  /** Saves are chained, so two never race on the temp file. */
  persist() {
    this.persisting = (this.persisting ?? Promise.resolve()).then(() => this.writeState());
    return this.persisting;
  }

  async writeState() {
    const doc = { version: 1, source: this.source, branch: this.branch, repoId: this.repoId, ...this.st };
    try {
      await mkdir(this.stateDir, { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(doc));
      await rename(tmp, this.statePath);
    } catch (e) {
      this.say("warning", `could not save controller state: ${e.message}`);
    }
  }

  // ---------- logging ----------

  say(level, text) {
    this.logFn({ tsMs: this.now(), service: "demo-mesh-sync", level, message: `${this.controller}: ${text}`, traceId: null });
  }

  /** Say it once per distinct key (a warning repeated every second is noise). */
  sayOnce(key, level, text) {
    if (this.lastSaid === key) return;
    this.lastSaid = key;
    this.say(level, text);
  }
}

/**
 * The default `report` function: POST the payload to the platform. Throws an Error with `.status` on a non-2xx
 * answer (the controller backs off; 404 means the platform does not have the GitOps routes yet).
 */
export function platformReporter({ platform, token, fetchImpl }) {
  const url = `${String(platform).replace(/\/+$/, "")}/api/gitops/controllers/status`;
  const f = fetchImpl ?? fetch;
  return async (payload) => {
    let res;
    try {
      res = await f(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new Error(`could not reach ${url} (${e?.cause?.code ?? e?.name ?? "error"})`);
    }
    await res.text().catch(() => "");
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  };
}
