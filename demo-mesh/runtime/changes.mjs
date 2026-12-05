// Change detection: the "GitOps controller + Kubernetes audit log" of the demo mesh.
//
// Polls mesh/**/*.json and services/*.mjs every second. A changed mesh object is applied to every pod (the new
// mesh state is pushed, like xDS) and one revision is recorded per changed field; a changed service file is a new
// "image" (Deployment revision) and is rolled out to its pod. Each revision says where the change came from:
//   - the file is clean in git (it arrived by checkout / pull / revert)  → source "git", with the commit
//   - the file was saved but not committed                               → source "k8s_audit" (applied outside Git)
// When a later commit makes an applied working-tree change clean, its revision is upgraded in place to "git".
//
// The applied state and the revisions are kept in demo-mesh/.state/changes.json, as a cluster keeps its history:
// restarting the mesh keeps every revision, and an edit made while the mesh was stopped is detected on start.
// Every file content the mesh has applied is also kept by content hash under demo-mesh/.state/blobs/<sha256>, so an
// approved revert (runtime/remediator.mjs) can restore the exact previous file. A change the remediator announced
// with expectChange() is recorded as the platform's own revision (a service account), not as a human edit.
//
// GitOps mode (start.mjs --gitops, runtime/gitops-controller.mjs): meshDir is the controller's live directory
// (.state/cluster/mesh), not the working tree. The controller announces each write with expectChange() and a
// `gitops_sync` / `gitops_self_heal` / `gitops_reapply` attribution carrying the per-commit revisions it computed
// from Git; those are recorded as source "gitops" (repository = repositoryId, full commit SHA, author, merger and
// commit / merge / sync times kept apart, errata 10). Any other change in the live directory is an out-of-band
// "kubectl edit": source "k8s_audit". Service code (services/*.mjs) keeps the working-tree rules in both modes.

import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { MESH_KINDS, NAMESPACE, SERVICE_IDS } from "./topology.mjs";

export const sha = (buf) => createHash("sha256").update(buf).digest("hex");
/** The service account the platform's approved reverts are applied as. */
export const PLATFORM_SERVICE_ACCOUNT = `system:serviceaccount:${NAMESPACE}:cha-bagan-ops`;
const pathKey = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
const BLOB_PRUNE_EVERY_MS = 60_000;

function git(repoRoot, args) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: repoRoot, windowsHide: true, timeout: 10_000 }, (err, stdout) => {
      resolve(err ? null : String(stdout));
    });
  });
}

/** Leaf paths of a mesh object, per PROTOCOL.md: spec.* without the prefix, data.<KEY>, metadata.labels/annotations. */
export function flattenObject(obj) {
  const out = {};
  const walk = (v, path) => {
    if (Array.isArray(v)) {
      if (v.length === 0) out[path] = "[]";
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
    } else if (v !== null && typeof v === "object") {
      const keys = Object.keys(v);
      if (keys.length === 0 && path) out[path] = "{}";
      for (const k of keys) walk(v[k], path ? `${path}.${k}` : k);
    } else if (path) {
      out[path] = v === null ? "null" : String(v);
    }
  };
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "apiVersion" || k === "kind") continue;
    if (k === "metadata") {
      if (v && typeof v === "object") {
        if (v.labels) walk(v.labels, "metadata.labels");
        if (v.annotations) walk(v.annotations, "metadata.annotations");
      }
      continue;
    }
    if (k === "spec") walk(v, "");
    else walk(v, k);
  }
  return out;
}

export class ChangeWatcher {
  /**
   * @param {{ meshDir: string, servicesDir: string, repoRoot: string, pollMs?: number,
   *           onMesh?: (mesh) => void, onCode?: (service, version) => void, log?: (rec) => void, now?: () => number,
   *           statePath?: string, repositoryId?: string, gitopsMode?: boolean, revisionPrefix?: string }} opts
   */
  constructor(opts) {
    this.meshDir = opts.meshDir;
    /** Repository id of the mesh objects' git revisions (working-tree mode: "demo-mesh/mesh"). */
    this.repositoryId = opts.repositoryId ?? "demo-mesh/mesh";
    /** GitOps mode: meshDir is the controller's live directory; mesh changes there are never "from the working tree". */
    this.gitopsMode = opts.gitopsMode === true;
    this.revisionPrefix = opts.revisionPrefix ?? "CFG-L";
    /** True once init() has read the baseline (the GitOps controller only asks for scans after that). */
    this.ready = false;
    this.servicesDir = opts.servicesDir;
    this.repoRoot = opts.repoRoot;
    this.pollMs = opts.pollMs ?? 1000;
    this.onMesh = opts.onMesh ?? (() => {});
    this.onCode = opts.onCode ?? (() => {});
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? (() => Date.now());
    /** abs path → { mtimeMs, size, hash, kind: "mesh"|"code", rel, plural?, name?, objKind?, obj?, service? } */
    this.files = new Map();
    this.mesh = { DestinationRule: {}, VirtualService: {}, EnvoyFilter: {}, ConfigMap: {} };
    /** service → { hash, version } */
    this.code = new Map();
    this.revisions = [];
    this.seq = 0;
    this.head = null;
    this.timers = [];
    this.busy = false;
    this.gitBusy = false;
    this.userEmail = null;
    /** Where the applied state and revisions survive a restart (null: memory only). */
    this.statePath = opts.statePath ?? null;
    this.dirty = false;
    /** Content-addressed copies of every applied file content (null: no state dir, memory only). */
    this.blobDir = this.statePath ? join(dirname(this.statePath), "blobs") : null;
    /** hash → Buffer, when there is no state dir; also a cache of blobs known to be on disk (value true). */
    this.blobs = new Map();
    this.lastPruneMs = 0;
    /** pathKey(abs) → { hash, attribution, untilMs }: a change the remediator is about to make. */
    this.expected = new Map();
  }

  // ---------- blob store ----------

  async writeBlob(hash, buf) {
    if (!hash || !buf || this.blobs.has(hash)) return;
    if (!this.blobDir) {
      this.blobs.set(hash, Buffer.from(buf));
      return;
    }
    const path = join(this.blobDir, hash);
    try {
      await stat(path);
      this.blobs.set(hash, true);
      return;
    } catch {
      /* not there yet */
    }
    try {
      await mkdir(this.blobDir, { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, buf);
      await rename(tmp, path);
      this.blobs.set(hash, true);
    } catch (e) {
      this.log({ tsMs: this.now(), service: "demo-mesh-sync", level: "warning", message: `demo-mesh-sync: could not keep a copy of content ${hash.slice(0, 7)}: ${e.message}`, traceId: null });
    }
  }

  /** The exact bytes of an applied content, by full hash (null when not kept). */
  async readBlob(hash) {
    if (!hash) return null;
    const mem = this.blobs.get(hash);
    if (Buffer.isBuffer(mem)) return mem;
    if (!this.blobDir) return null;
    try {
      const buf = await readFile(join(this.blobDir, hash));
      return sha(buf) === hash ? buf : null;
    } catch {
      return null;
    }
  }

  /** Full hashes of kept contents whose hash starts with `prefix` (an image tag is the first 7 hex digits). */
  async findBlobs(prefix) {
    if (!prefix) return [];
    const p = String(prefix).toLowerCase();
    const names = new Set([...this.blobs.keys()].filter((h) => h.startsWith(p)));
    if (this.blobDir) {
      try {
        for (const n of await readdir(this.blobDir)) if (/^[0-9a-f]{64}$/.test(n) && n.startsWith(p)) names.add(n);
      } catch {
        /* no blobs yet */
      }
    }
    return [...names];
  }

  /** Drop kept contents that no current file and none of the last 500 revisions refers to. */
  async pruneBlobs() {
    if (!this.blobDir) return;
    const keep = new Set();
    for (const rec of this.files.values()) if (rec.hash) keep.add(rec.hash);
    for (const rev of this.revisions.slice(-500)) {
      if (rev.hash) keep.add(rev.hash);
      if (rev.prevHash) keep.add(rev.prevHash);
    }
    let names = [];
    try {
      names = await readdir(this.blobDir);
    } catch {
      return;
    }
    for (const n of names) {
      if (keep.has(n)) continue;
      // Leftover temp files are removed too; a hash still being written is protected by its .tmp name + pid.
      if (n.endsWith(`.${process.pid}.tmp`)) continue;
      await unlink(join(this.blobDir, n)).catch(() => {});
      this.blobs.delete(n);
    }
  }

  // ---------- platform reverts ----------

  /**
   * The remediator is about to write `contentHash` to `absPath`: the next change detected there with that content is
   * recorded as the platform's revert (service account), not as a human edit.
   * @param {{ revisionId?: string|null, incidentId?: string, actionId?: string, approvedBy?: string, remediationId?: string }} attribution
   */
  expectChange(absPath, contentHash, attribution) {
    this.expected.set(pathKey(absPath), { hash: contentHash, attribution: attribution ?? {}, untilMs: this.now() + 120_000 });
  }

  takeExpected(abs, hash) {
    const k = pathKey(abs);
    const e = this.expected.get(k);
    if (!e) return null;
    if (e.untilMs < this.now()) {
      this.expected.delete(k);
      return null;
    }
    if (e.hash !== hash) return null;
    this.expected.delete(k);
    return e.attribution;
  }

  findRevision(id) {
    if (!id) return null;
    for (let i = this.revisions.length - 1; i >= 0; i--) if (this.revisions[i].id === id) return this.revisions[i];
    return null;
  }

  /** Revisions the platform's remediation `remediationId` produced (empty until the watcher has seen the write). */
  revisionsOfRemediation(remediationId) {
    return this.revisions.filter((r) => r.remediationId && r.remediationId === remediationId);
  }

  /** The mesh file that holds `kind/name` (by the applied object's metadata.name, else by file name). */
  meshFileOf(kind, name) {
    for (const [abs, rec] of this.files) {
      if (rec.kind !== "mesh" || rec.objKind !== kind) continue;
      const n = (rec.obj?.metadata?.name && String(rec.obj.metadata.name)) || rec.name;
      if (n === name) return abs;
    }
    const plural = Object.keys(MESH_KINDS).find((p) => MESH_KINDS[p] === kind);
    return plural ? join(this.meshDir, plural, `${name}.json`) : null;
  }

  codeFileOf(service) {
    return join(this.servicesDir, `${service}.mjs`);
  }

  /** Flattened fields of the applied object in `abs` ({} when unknown). */
  currentValues(abs) {
    return flattenObject(this.files.get(abs)?.obj ?? null);
  }

  /** Content hash of the code that is rolled out for `service` (null when unknown). */
  currentCodeHash(service) {
    return this.code.get(service)?.hash ?? null;
  }

  /**
   * First start: read everything as the baseline, record no revisions. Later starts: restore the last applied state
   * and its revisions, then diff the files against it, so an edit made while the mesh was stopped is a revision.
   */
  async init() {
    this.userEmail = ((await git(this.repoRoot, ["config", "user.email"])) ?? "").trim() || "developer@demo-mesh.local";
    this.head = ((await git(this.repoRoot, ["rev-parse", "HEAD"])) ?? "").trim() || null;
    const restored = await this.restore();
    await this.scan(!restored);
    // A baseline records nothing, so announcements made before it (the GitOps controller's first sync) are spent.
    if (!restored) this.expected.clear();
    await this.save(true);
    this.ready = true;
    return this;
  }

  /** Forget what is known about `abs`'s mtime, so the next scan re-reads it and compares by content. */
  invalidate(abs) {
    const rec = this.files.get(abs);
    if (rec) rec.mtimeMs = -1;
  }

  /** Scan now (waits for a scan already running), so a write just made is recorded before the caller goes on. */
  async scanNow() {
    while (this.busy) await new Promise((r) => setTimeout(r, 10));
    await this.tick();
  }

  /**
   * Git history that reached the cluster without changing the live file (it already had the value): recorded as
   * gitops revisions of `abs` all the same, because R11's revert analysis needs every commit.
   */
  recordGitOpsRevisions(abs, descriptors) {
    const rec = this.files.get(abs);
    const plural = rec?.plural ?? relative(this.meshDir, abs).split(/[\\/]/)[0];
    const objectKind = MESH_KINDS[plural] ?? "File";
    const objectName = (rec?.obj?.metadata?.name && String(rec.obj.metadata.name)) || rec?.name || abs.split(/[\\/]/).pop().replace(/\.json$/, "");
    const detected = this.now();
    const out = [];
    for (const d of descriptors ?? []) {
      out.push(
        this.newRevision({
          abs,
          hash: rec?.hash ?? null,
          prevHash: rec?.hash ?? null,
          plural,
          objectKind,
          objectName,
          relPath: d.path ?? rec?.rel ?? relative(this.meshDir, abs).split("\\").join("/"),
          repository: this.repositoryId,
          field: d.field,
          previousValue: d.previousValue,
          currentValue: d.currentValue,
          detected,
          gitops: d,
          applyText: "",
        }),
      );
    }
    if (out.length) this.dirty = true;
    return out;
  }

  async restore() {
    if (!this.statePath) return false;
    let doc;
    try {
      doc = JSON.parse(await readFile(this.statePath, "utf-8"));
    } catch {
      return false;
    }
    if (doc?.version !== 1) return false;
    const base = dirname(this.meshDir);
    const files = Object.entries(doc.files ?? {});
    if (files.length === 0) return false;
    for (const [key, rec] of files) {
      // Keys are stored relative to demo-mesh/ (an absolute path's drive-letter case differs between terminals).
      const abs = isAbsolute(key) ? key : join(base, key);
      // mtime 0: every file is re-read once and compared by content hash.
      this.files.set(abs, { ...rec, mtimeMs: 0, size: -1 });
      if (rec.kind === "mesh" && rec.obj) {
        const name = (rec.obj.metadata?.name && String(rec.obj.metadata.name)) || rec.name;
        this.mesh[rec.objKind][name] = rec.objKind === "ConfigMap" ? { ...(rec.obj.data ?? {}) } : JSON.parse(JSON.stringify(rec.obj.spec ?? {}));
      }
    }
    for (const [svc, c] of Object.entries(doc.code ?? {})) this.code.set(svc, c);
    this.revisions = Array.isArray(doc.revisions) ? doc.revisions : [];
    this.seq = Number(doc.seq) || this.revisions.length;
    return true;
  }

  /** Persist the applied state (atomic rename); only when something changed unless forced. */
  async save(force = false) {
    if (!this.statePath || (!this.dirty && !force)) return;
    this.dirty = false;
    const doc = {
      version: 1,
      savedAt: new Date(this.now()).toISOString(),
      files: Object.fromEntries([...this.files].map(([abs, { mtimeMs: _m, size: _s, ...rec }]) => [relative(dirname(this.meshDir), abs).split("\\").join("/"), rec])),
      code: Object.fromEntries(this.code),
      revisions: this.revisions,
      seq: this.seq,
    };
    try {
      await mkdir(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      await writeFile(tmp, JSON.stringify(doc));
      await rename(tmp, this.statePath);
      if (force || this.now() - this.lastPruneMs >= BLOB_PRUNE_EVERY_MS) {
        this.lastPruneMs = this.now();
        await this.pruneBlobs();
      }
    } catch (e) {
      this.dirty = true;
      this.log({ tsMs: this.now(), service: "demo-mesh-sync", level: "warning", message: `demo-mesh-sync: could not save state: ${e.message}`, traceId: null });
    }
  }

  start() {
    this.timers.push(setInterval(() => this.tick(), this.pollMs));
    this.timers.push(setInterval(() => this.checkHead(), 2000));
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  meshState() {
    return JSON.parse(JSON.stringify(this.mesh));
  }

  codeVersion(service) {
    return this.code.get(service)?.version ?? "missing";
  }

  /** Revisions detected since `sinceMs` (newest last). */
  revisionsSince(sinceMs) {
    return this.revisions.filter((r) => r.syncedAtMs >= sinceMs);
  }

  lastChange() {
    return this.revisions[this.revisions.length - 1] ?? null;
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.scan(false);
      await this.save();
    } catch (e) {
      this.log({ tsMs: this.now(), service: "demo-mesh-sync", level: "warning", message: `demo-mesh-sync: scan failed: ${e.message}`, traceId: null });
    } finally {
      this.busy = false;
    }
  }

  async listMeshFiles() {
    const out = [];
    let dirs = [];
    try {
      dirs = await readdir(this.meshDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const d of dirs) {
      if (!d.isDirectory() || !MESH_KINDS[d.name]) continue;
      let entries = [];
      try {
        entries = await readdir(join(this.meshDir, d.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of entries) if (f.isFile() && f.name.endsWith(".json")) out.push({ abs: join(this.meshDir, d.name, f.name), plural: d.name, name: f.name.replace(/\.json$/, "") });
    }
    return out;
  }

  async scan(baseline) {
    const seen = new Set();
    for (const f of await this.listMeshFiles()) {
      seen.add(f.abs);
      await this.checkMeshFile(f, baseline);
    }
    // Deleted mesh files: the object is removed.
    for (const [abs, rec] of this.files) {
      if (rec.kind !== "mesh" || seen.has(abs)) continue;
      // Only a file that is really gone removes its object.
      if (await stat(abs).then(() => true, () => false)) continue;
      await this.applyMesh(abs, rec, null, null, baseline);
    }
    for (const svc of SERVICE_IDS) await this.checkCodeFile(svc, baseline);
  }

  async readIfChanged(abs) {
    let st;
    try {
      st = await stat(abs);
    } catch {
      return { missing: true };
    }
    const prev = this.files.get(abs);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return { unchanged: true };
    const buf = await readFile(abs);
    const hash = sha(buf);
    // Keep every content the mesh reads (baseline, restore, each change): a later revert restores it exactly.
    await this.writeBlob(hash, buf);
    if (prev && prev.hash === hash) {
      prev.mtimeMs = st.mtimeMs;
      prev.size = st.size;
      return { unchanged: true };
    }
    return { buf, hash, st };
  }

  async checkMeshFile(f, baseline) {
    const r = await this.readIfChanged(f.abs);
    if (r.unchanged || r.missing) return;
    const prev = this.files.get(f.abs);
    let obj;
    try {
      obj = JSON.parse(r.buf.toString("utf-8").replace(/^﻿/, ""));
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("not a JSON object");
    } catch (e) {
      // Admission rejected the object: keep the old state, but remember this content so it is not re-reported.
      const rel = `${f.plural}/${f.name}.json`;
      this.log({ tsMs: this.now(), service: "demo-mesh-sync", level: "warning", message: `demo-mesh-sync: rejected ${rel}: ${e.message} (previous version stays applied)`, traceId: null });
      if (prev) Object.assign(prev, { mtimeMs: r.st.mtimeMs, size: r.st.size, hash: r.hash });
      else this.files.set(f.abs, { kind: "mesh", rel, plural: f.plural, name: f.name, objKind: MESH_KINDS[f.plural], obj: null, mtimeMs: r.st.mtimeMs, size: r.st.size, hash: r.hash });
      return;
    }
    await this.applyMesh(f.abs, prev ?? { kind: "mesh", rel: `${f.plural}/${f.name}.json`, plural: f.plural, name: f.name, objKind: MESH_KINDS[f.plural], obj: null }, obj, r, baseline);
  }

  async applyMesh(abs, rec, obj, r, baseline) {
    const objKind = MESH_KINDS[rec.plural];
    const name = (obj?.metadata?.name && String(obj.metadata.name)) || rec.name;
    const before = flattenObject(rec.obj);
    const after = flattenObject(obj);
    const oldName = (rec.obj?.metadata?.name && String(rec.obj.metadata.name)) || rec.name;
    if (rec.obj) delete this.mesh[objKind][oldName];
    if (obj) this.mesh[objKind][name] = objKind === "ConfigMap" ? { ...(obj.data ?? {}) } : JSON.parse(JSON.stringify(obj.spec ?? {}));
    this.dirty = true;
    if (obj && r) this.files.set(abs, { ...rec, obj, mtimeMs: r.st.mtimeMs, size: r.st.size, hash: r.hash });
    else this.files.delete(abs);
    if (baseline) return;

    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]);
    const detected = this.now();
    const platform = this.takeExpected(abs, r?.hash ?? null);
    if (isGitOpsAttribution(platform)) {
      this.recordGitOpsApply(abs, rec, objKind, name, fields, before, after, r, detected, platform);
      this.onMesh(this.meshState());
      return;
    }
    // GitOps mode: the live directory is not the working tree, so a change there is never a commit (kubectl edit).
    const origin = obj && !platform && !this.gitopsMode ? await this.originOf(abs, r.hash) : null;
    for (const field of fields) {
      const rev = this.newRevision({
        abs,
        hash: r?.hash ?? null,
        prevHash: rec.hash ?? null,
        platform,
        plural: rec.plural,
        objectKind: objKind,
        objectName: name,
        relPath: rec.rel,
        repository: this.repositoryId,
        field,
        previousValue: before[field] ?? "(absent)",
        currentValue: after[field] ?? "(absent)",
        detected,
        origin,
        applyText: `kubectl apply -f mesh/${rec.rel}`,
      });
      this.log({ tsMs: detected, service: "demo-mesh-sync", level: "info", message: `demo-mesh-sync: applied ${rec.rel} (${field} ${rev.previousValue} → ${rev.currentValue})`, traceId: null });
    }
    this.onMesh(this.meshState());
  }

  /**
   * The GitOps controller wrote this file. Its per-commit revisions (computed from Git) are recorded as they are; a
   * field the write changed that no commit explains (live drift the sync or self-heal overwrote) is recorded as the
   * controller's own re-apply of the synced revision, naming the out-of-band revision it replaced when known.
   */
  recordGitOpsApply(abs, rec, objKind, name, fields, before, after, r, detected, at) {
    const descriptors = Array.isArray(at.revisions) ? at.revisions : [];
    const covered = new Set(descriptors.map((d) => d.field));
    const base = { abs, hash: r?.hash ?? null, prevHash: rec.hash ?? null, plural: rec.plural, objectKind: objKind, objectName: name, relPath: rec.rel, repository: this.repositoryId, detected, applyText: "" };
    for (const d of descriptors) {
      const rev = this.newRevision({ ...base, relPath: d.path ?? rec.rel, field: d.field, previousValue: d.previousValue, currentValue: d.currentValue, gitops: d });
      this.log({ tsMs: detected, service: "demo-mesh-sync", level: "info", message: `demo-mesh-sync: synced ${rev.path} (${d.field} ${rev.previousValue} → ${rev.currentValue}) from commit ${String(d.commitSha).slice(0, 7)} → ${rev.id}`, traceId: null });
    }
    const short = String(at.revision ?? "").slice(0, 7);
    for (const field of fields) {
      if (covered.has(field)) continue;
      const replaced = at.reverted?.[field] ?? null;
      const message =
        at.kind === "gitops_self_heal"
          ? `self-heal: re-applied ${short} over out-of-band change ${replaced ?? "(unrecorded)"}`
          : at.kind === "gitops_reapply"
            ? `reconcile: re-applied ${short} over out-of-band change ${replaced ?? "(unrecorded)"}`
            : `sync: applied ${short}${replaced ? ` over out-of-band change ${replaced}` : ""}`;
      const g = {
        commitSha: at.revision,
        author: at.author ?? at.controller ?? "demo-mesh-sync",
        authorKind: at.authorKind ?? "bot",
        mergedBy: undefined,
        committedAtMs: at.committedAtMs ?? detected,
        mergedAtMs: at.mergedAtMs,
        message,
        isEmergency: false,
        trigger: at.kind,
      };
      const rev = this.newRevision({ ...base, field, previousValue: before[field] ?? "(absent)", currentValue: after[field] ?? "(absent)", gitops: g });
      this.log({ tsMs: detected, service: "demo-mesh-sync", level: "info", message: `demo-mesh-sync: ${message.split(":")[0]} ${rev.path} (${field} ${rev.previousValue} → ${rev.currentValue}) → ${rev.id}`, traceId: null });
    }
  }

  async checkCodeFile(svc, baseline) {
    const abs = join(this.servicesDir, `${svc}.mjs`);
    const r = await this.readIfChanged(abs);
    if (r.unchanged || r.missing) return;
    const prev = this.code.get(svc);
    const version = r.hash.slice(0, 12);
    this.files.set(abs, { kind: "code", rel: `services/${svc}.mjs`, service: svc, mtimeMs: r.st.mtimeMs, size: r.st.size, hash: r.hash });
    this.code.set(svc, { hash: r.hash, version });
    this.dirty = true;
    if (baseline || !prev || prev.hash === r.hash) return;
    const detected = this.now();
    const platform = this.takeExpected(abs, r.hash);
    const origin = platform ? null : await this.originOf(abs, r.hash);
    const image = (h) => `registry.local/${svc}:${h.slice(0, 7)}`;
    const rev = this.newRevision({
      abs,
      hash: r.hash,
      prevHash: prev.hash,
      platform,
      plural: "deployments",
      objectKind: "Deployment",
      objectName: svc,
      relPath: `services/${svc}.mjs`,
      repository: "demo-mesh/services",
      field: `spec.template.spec.containers[${svc}].image`,
      previousValue: image(prev.hash),
      currentValue: image(r.hash),
      detected,
      origin,
      applyText: `kubectl apply -f services/${svc}.mjs`,
    });
    this.log({ tsMs: detected, service: "demo-mesh-sync", level: "info", message: `demo-mesh-sync: rolled out services/${svc}.mjs (image ${rev.previousValue} → ${rev.currentValue})`, traceId: null });
    this.onCode(svc, version);
  }

  /** Where the file's current content came from: a commit (clean in git) or the working tree. */
  async originOf(abs, hash) {
    const status = await git(this.repoRoot, ["status", "--porcelain", "--", abs]);
    if (status === null || status.trim() !== "") return null;
    const tracked = await git(this.repoRoot, ["ls-files", "--error-unmatch", "--", abs]);
    if (tracked === null || !tracked.trim()) return null;
    const line = ((await git(this.repoRoot, ["log", "-1", "--format=%h|%ae|%ct|%s", "--", abs])) ?? "").trim();
    if (!line) return null;
    const [short, email, ct, ...rest] = line.split("|");
    return { commitSha: short, author: email || this.userEmail, committedAtMs: Number(ct) * 1000, message: rest.join("|"), hash };
  }

  newRevision(a) {
    const id = `${this.revisionPrefix}${String(++this.seq).padStart(4, "0")}`;
    const rev = {
      id,
      field: a.field,
      objectKind: a.objectKind,
      objectName: a.objectName,
      previousValue: a.previousValue,
      currentValue: a.currentValue,
      authorKind: "human",
      syncedAtMs: a.detected,
      // bookkeeping (not published)
      abs: a.abs,
      hash: a.hash,
      prevHash: a.prevHash ?? null,
      plural: a.plural,
      relPath: a.relPath,
      gitRepository: a.repository,
      applyText: a.applyText,
    };
    if (a.gitops) this.asGitOps(rev, a.gitops);
    else if (a.platform) this.asPlatform(rev, a.detected, a.platform);
    else if (a.origin) this.asGit(rev, a.origin);
    else this.asAudit(rev, a.detected);
    this.revisions.push(rev);
    this.dirty = true;
    if (this.revisions.length > 500) this.revisions.splice(0, this.revisions.length - 500);
    return rev;
  }

  asGit(rev, o) {
    Object.assign(rev, {
      source: "git",
      repository: rev.gitRepository,
      path: rev.relPath,
      commitSha: o.commitSha,
      author: o.author,
      mergedBy: undefined,
      committedAtMs: o.committedAtMs,
      mergedAtMs: o.committedAtMs,
      message: o.message,
      isEmergency: /^EMERGENCY-/.test(o.message),
    });
  }

  /**
   * A change the GitOps controller applied from Git (§8 of the GitOps design): the repository's id and repo-relative
   * path, the full commit SHA, author and merger kept apart, and commit / merge / sync times recorded separately.
   */
  asGitOps(rev, g) {
    Object.assign(rev, {
      source: "gitops",
      repository: this.repositoryId,
      path: g.path ?? rev.relPath,
      commitSha: g.commitSha,
      author: g.author,
      authorKind: g.authorKind ?? "human",
      mergedBy: g.mergedBy,
      committedAtMs: g.committedAtMs,
      mergedAtMs: g.mergedAtMs,
      message: g.message,
      isEmergency: g.isEmergency === true,
      gitopsTrigger: g.trigger ?? "gitops_sync",
      ...(g.mergeCommitSha ? { mergeCommitSha: g.mergeCommitSha } : {}),
    });
  }

  asAudit(rev, detected) {
    Object.assign(rev, {
      source: "k8s_audit",
      repository: `k8s-audit/${NAMESPACE}`,
      path: `namespaces/${NAMESPACE}/${rev.plural}/${rev.objectName}`,
      commitSha: `audit-${randomBytes(5).toString("hex")}`,
      author: this.userEmail ?? "developer@demo-mesh.local",
      committedAtMs: detected,
      mergedAtMs: undefined,
      message:
        this.gitopsMode && rev.objectKind !== "Deployment"
          ? `kubectl edit ${rev.objectKind.toLowerCase()}/${rev.objectName} -n ${NAMESPACE} (out-of-band change to the live cluster, not in Git)`
          : `${rev.applyText} (working-tree change, not committed)`,
      isEmergency: false,
    });
  }

  /** The platform's approved revert, applied by the remediator as the platform's service account. */
  asPlatform(rev, detected, at) {
    Object.assign(rev, {
      source: "k8s_audit",
      repository: `k8s-audit/${NAMESPACE}`,
      path: `namespaces/${NAMESPACE}/${rev.plural}/${rev.objectName}`,
      commitSha: `audit-${randomBytes(5).toString("hex")}`,
      author: PLATFORM_SERVICE_ACCOUNT,
      authorKind: "service_account",
      committedAtMs: detected,
      mergedAtMs: undefined,
      message: `revert ${at.revisionId ?? "(no revision)"} for ${at.incidentId ?? "(no incident)"} (${at.actionId ?? "(no action)"}, approved by ${at.approvedBy ?? "(unknown)"})`,
      isEmergency: false,
      remediationId: at.remediationId ?? null,
    });
  }

  /** Upgrade-on-commit: a working-tree change that a new commit made clean becomes a git revision (same id). */
  async checkHead() {
    if (this.gitBusy) return;
    this.gitBusy = true;
    try {
      const head = ((await git(this.repoRoot, ["rev-parse", "HEAD"])) ?? "").trim() || null;
      if (!head || head === this.head) return;
      this.head = head;
      for (const rev of this.revisions) {
        // The platform's own reverts stay service-account changes even when the file later matches a commit.
        if (rev.source !== "k8s_audit" || rev.authorKind === "service_account" || !rev.abs || !rev.hash) continue;
        // GitOps mode: a live-directory edit never becomes a commit (Git reaches the cluster through the controller).
        if (this.gitopsMode && rev.objectKind !== "Deployment") continue;
        let cur;
        try {
          cur = sha(await readFile(rev.abs));
        } catch {
          continue;
        }
        if (cur !== rev.hash) continue;
        const o = await this.originOf(rev.abs, cur);
        if (!o) continue;
        this.asGit(rev, o);
        this.dirty = true;
        this.log({ tsMs: this.now(), service: "demo-mesh-sync", level: "info", message: `demo-mesh-sync: ${rev.relPath} is now committed (${o.commitSha} "${o.message}"); ${rev.id} recorded as a git change`, traceId: null });
      }
      await this.save();
    } finally {
      this.gitBusy = false;
    }
  }
}

const GITOPS_ATTRIBUTIONS = new Set(["gitops_sync", "gitops_self_heal", "gitops_reapply"]);
/** An expectChange() attribution from the GitOps controller (not a platform revert). */
export const isGitOpsAttribution = (at) => !!at && GITOPS_ATTRIBUTIONS.has(at.kind);
