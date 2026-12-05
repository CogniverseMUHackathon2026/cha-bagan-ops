// demo-mesh GitOps controller (WP3): real git on a temp bare repo, the controller in-process, a fake clock, no platform.
// Covers: sync applies commits (per-commit, per-field gitops revisions with full SHAs, author / merger / bot apart),
// self-heal on re-applies an out-of-band live edit after the backoff and reports it, self-heal off leaves the drift
// and reports it, a closed sync window defers, Flux style waits for its interval and silently re-applies, pause,
// report delivery with 404 backoff, the remediator's GitOps ownership refusal, and the default (working-tree) mode
// unchanged.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { repo } from "../helpers";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
// Variable specifiers keep TypeScript from asking for declaration files for the .mjs modules.
const ctlUrl = pathToFileURL(repo("demo-mesh/runtime/gitops-controller.mjs")).href;
const changesUrl = pathToFileURL(repo("demo-mesh/runtime/changes.mjs")).href;
const collectorUrl = pathToFileURL(repo("demo-mesh/runtime/collector.mjs")).href;
const remediatorUrl = pathToFileURL(repo("demo-mesh/runtime/remediator.mjs")).href;
const C = (await import(ctlUrl)) as Any;
const W = (await import(changesUrl)) as Any;
const Col = (await import(collectorUrl)) as Any;
const R = (await import(remediatorUrl)) as Any;

const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const gd = gitAvailable ? describe : describe.skip;

const REPO_ID = "local/demo-mesh-mesh";
const ALICE = { name: "Alice Dev", email: "alice@example.test" };
const CAROL = { name: "Carol Lead", email: "carol@example.test" };
const BOT = { name: "cha-bagan-ops[bot]", email: "ops@cha-bagan.local" };
const DR = "destinationrules/ledger-service.json";
const MAXCONN = "trafficPolicy.connectionPool.tcp.maxConnections";
const T0 = Date.parse("2026-12-05T10:00:00.000Z");

function git(cwd: string, args: string[], who?: { name: string; email: string }): string {
  const id = who ? ["-c", `user.name=${who.name}`, "-c", `user.email=${who.email}`] : [];
  return execFileSync("git", [...id, "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function editJson(file: string, mutate: (o: Any) => void) {
  const o = JSON.parse(readFileSync(file, "utf-8"));
  mutate(o);
  writeFileSync(file, `${JSON.stringify(o, null, 2)}\n`);
}
const maxConnOf = (file: string) => JSON.parse(readFileSync(file, "utf-8")).spec.trafficPolicy.connectionPool.tcp.maxConnections;

interface Env {
  root: string;
  bare: string;
  work: string;
  live: string;
  t: { now: number };
  sent: Any[];
  logs: string[];
  changes: Any;
  ctl: Any;
  commit(who: { name: string; email: string }, msg: string, mutate: (o: Any) => void, file?: string): string;
  push(): void;
}

let tplDirs: { root: string; bare: string; work: string } | null = null;
/** A bare repo seeded with demo-mesh/mesh/** (one commit by Alice) and a work clone whose pushes go to the copy's own bare repo. */
function template() {
  if (tplDirs) return tplDirs;
  const root = mkdtempSync(join(tmpdir(), "gitops-tpl-"));
  const bare = join(root, "mesh.git");
  const work = join(root, "work");
  git(root, ["init", "--bare", "-q", "--initial-branch=main", bare]);
  git(root, ["init", "-q", "--initial-branch=main", work]);
  cpSync(repo("demo-mesh/mesh"), work, { recursive: true });
  git(work, ["add", "--all"]);
  git(work, ["commit", "-q", "-m", "seed"], ALICE);
  git(work, ["push", "-q", bare, "HEAD:refs/heads/main"]);
  tplDirs = { root, bare, work };
  return tplDirs;
}
afterAll(() => {
  if (tplDirs) rmSync(tplDirs.root, { recursive: true, force: true });
});

const envs: Env[] = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.ctl?.stop();
    e.changes?.stop();
    rmSync(e.root, { recursive: true, force: true });
  }
});

/** A temp bare repo seeded with demo-mesh/mesh/**, a work clone, a live dir, a change watcher and a controller (first sync done). */
async function setup(o: { style?: "argocd" | "flux"; selfHeal?: boolean; intervalS?: number; report?: (p: Any) => Promise<void> } = {}): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), "gitops-ctl-"));
  const bare = join(root, "mesh.git");
  const work = join(root, "work");
  const live = join(root, "cluster", "mesh");
  mkdirSync(join(root, "services"), { recursive: true });
  // A copy of the seeded template (git is slow to spawn on Windows; seed once per file).
  const tpl = template();
  cpSync(tpl.bare, bare, { recursive: true });
  cpSync(tpl.work, work, { recursive: true });
  const t = { now: T0 };
  const sent: Any[] = [];
  const logs: string[] = [];
  const changes = new W.ChangeWatcher({
    meshDir: live,
    servicesDir: join(root, "services"),
    repoRoot: root,
    gitopsMode: true,
    repositoryId: REPO_ID,
    revisionPrefix: "CFG-G",
    now: () => t.now,
    log: () => {},
  });
  const ctl = new C.GitOpsController({
    source: bare,
    branch: "main",
    repoId: REPO_ID,
    managedPaths: [...C.DEFAULT_MANAGED_PATHS],
    liveDir: live,
    stateDir: join(root, "state"),
    intervalS: o.intervalS ?? 30,
    selfHeal: o.selfHeal ?? false,
    style: o.style ?? "argocd",
    changes,
    report: o.report ?? (async (p: Any) => void sent.push(JSON.parse(JSON.stringify(p)))),
    log: (r: Any) => logs.push(r.message),
    now: () => t.now,
  });
  const env: Env = {
    root,
    bare,
    work,
    live,
    t,
    sent,
    logs,
    changes,
    ctl,
    commit(who, msg, mutate, file = DR) {
      editJson(join(work, file), mutate);
      git(work, ["commit", "-q", "-am", msg], who);
      return git(work, ["rev-parse", "HEAD"]);
    },
    push() {
      git(work, ["push", "-q", bare, "HEAD:refs/heads/main"]);
    },
  };
  envs.push(env);
  await ctl.reconcileNow(); // first sync fills the live dir …
  await changes.init(); // … which the watcher reads as its baseline
  return env;
}

const reportsOf = (sent: Any[], trigger?: string) => sent.filter((p) => p.report && (!trigger || p.report.trigger === trigger));
const gitopsRevs = (changes: Any) => changes.revisions.filter((r: Any) => r.source === "gitops");

gd("GitOpsController: sync", { timeout: 60_000 }, () => {
  it("first sync: the live dir equals Git, the report carries the full 40-hex revision", async () => {
    const e = await setup();
    const head = git(e.work, ["rev-parse", "HEAD"]);
    expect(readFileSync(join(e.live, DR), "utf-8")).toBe(readFileSync(join(e.work, DR), "utf-8"));
    const first = reportsOf(e.sent, "new_revision")[0];
    expect(first.revision).toBe(head);
    expect(first.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(first.report.report_id).toBe(`demo-mesh-sync:${head}:1`);
    expect(first).toMatchObject({ controller: "demo-mesh-sync", repository: REPO_ID, branch: "main", kind: "argocd", self_heal: false, reconcile_interval_seconds: 30, health: "healthy" });
    expect(first.sync_window).toEqual({ open: true, reason: null, opens_at: null });
    // The baseline records no revisions (like the working-tree mode's first start).
    expect(e.changes.revisions).toEqual([]);
  });

  it("a pushed commit is applied; one gitops revision per commit and field, full SHA, author kept", async () => {
    const e = await setup();
    const c1 = e.commit(ALICE, "lower ledger pool", (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 20));
    const c2 = e.commit(ALICE, "EMERGENCY-1 ledger pool to 1", (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 1));
    e.push();
    e.t.now += 31_000;
    const r = await e.ctl.reconcileNow();
    expect(r).toMatchObject({ applied: true, trigger: "new_revision", revision: c2 });
    expect(maxConnOf(join(e.live, DR))).toBe(1);
    // The pods' mesh state follows the live dir.
    expect(e.changes.meshState().DestinationRule["ledger-service"].trafficPolicy.connectionPool.tcp.maxConnections).toBe(1);

    const revs = gitopsRevs(e.changes);
    expect(revs.map((x: Any) => [x.commitSha, x.previousValue, x.currentValue])).toEqual([
      [c1, "200", "20"],
      [c2, "20", "1"],
    ]);
    for (const x of revs) {
      expect(x.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(x).toMatchObject({ source: "gitops", repository: REPO_ID, path: DR, objectKind: "DestinationRule", objectName: "ledger-service", field: MAXCONN, author: ALICE.email, authorKind: "human" });
      expect(x.mergedBy).toBeUndefined();
      expect(x.syncedAtMs).toBe(e.t.now);
      expect(x.id).toMatch(/^CFG-G\d{4}$/);
    }
    expect(revs[0].isEmergency).toBe(false);
    expect(revs[1].isEmergency).toBe(true);
    expect(revs[1].message).toBe("EMERGENCY-1 ledger pool to 1");

    const rep = reportsOf(e.sent, "new_revision").pop();
    expect(rep.revision).toBe(c2);
    expect(rep.synced_at).toBe(new Date(e.t.now).toISOString());
    expect(rep.report.changed).toEqual([
      { object: "DestinationRule/ledger-service", path: DR, field: MAXCONN, from: "200", to: "20", commit: c1 },
      { object: "DestinationRule/ledger-service", path: DR, field: MAXCONN, from: "20", to: "1", commit: c2 },
    ]);
    expect(rep.report.objects).toEqual([{ object: "DestinationRule/ledger-service", path: DR, fields: expect.objectContaining({ [MAXCONN]: "1" }) }]);
    expect(rep.report.self_heal_reverts).toEqual([]);
  });

  it("a merged PR: the change is the bot's commit, merged_by the merger, commit/merge/sync times apart", async () => {
    const e = await setup();
    git(e.work, ["checkout", "-q", "-b", "ops/revert-1"]);
    editJson(join(e.work, DR), (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 300));
    git(e.work, ["commit", "-q", "-am", "revert: ledger pool"], BOT);
    const botSha = git(e.work, ["rev-parse", "HEAD"]);
    git(e.work, ["checkout", "-q", "main"]);
    git(e.work, ["merge", "-q", "--no-ff", "-m", "Merge pull request #1 from ops/revert-1", "ops/revert-1"], CAROL);
    const mergeSha = git(e.work, ["rev-parse", "HEAD"]);
    e.push();
    e.t.now += 31_000;
    await e.ctl.reconcileNow();
    const [rev] = gitopsRevs(e.changes);
    expect(rev).toMatchObject({ commitSha: botSha, author: BOT.name, authorKind: "bot", mergedBy: CAROL.email, mergeCommitSha: mergeSha, previousValue: "200", currentValue: "300" });
    expect(typeof rev.committedAtMs).toBe("number");
    expect(typeof rev.mergedAtMs).toBe("number");
    expect(rev.syncedAtMs).toBe(e.t.now);
    const rep = reportsOf(e.sent, "new_revision").pop();
    expect(rep.revision).toBe(mergeSha);
    expect(rep.report.changed[0]).toMatchObject({ commit: botSha, from: "200", to: "300" });
    // The collector publishes them as config_revisions with merged_by / merged_at.
    const snap = new Col.Collector().snapshot({ startMs: e.t.now - 60_000, endMs: e.t.now, pods: {}, revisions: e.changes.revisions, rps: 1, windowSeconds: 60, gitops: e.ctl.state() });
    expect(snap.config_revisions[0]).toMatchObject({ source: "gitops", repository: REPO_ID, path: DR, commit_sha: botSha, author: BOT.name, author_kind: "bot", merged_by: CAROL.email });
    expect(snap.config_revisions[0].merged_at).toBeDefined();
  });

  it("context.gitops and change_sources reflect the real controller", async () => {
    const e = await setup({ selfHeal: true });
    const snap = new Col.Collector().snapshot({ startMs: T0 - 60_000, endMs: T0, pods: {}, revisions: [], rps: 1, windowSeconds: 60, gitops: e.ctl.state() });
    const head = git(e.work, ["rev-parse", "HEAD"]);
    expect(snap.context.gitops).toMatchObject({
      controller: "demo-mesh-sync",
      repository: REPO_ID,
      kind: "argocd",
      self_heal: true,
      auto_sync: true,
      reconcile_interval_seconds: 30,
      last_reconcile_at: new Date(T0).toISOString(),
      managed_paths: ["destinationrules", "virtualservices", "envoyfilters", "configmaps"],
      sync_window: null,
      branch: "main",
      revision: head,
    });
    expect(snap.context.change_sources).toContainEqual({ source: "gitops", controller: "demo-mesh-sync", repository: REPO_ID, reachable: true });
    e.ctl.setWindow({ open: false, opensAtMs: T0 + 60_000, reason: "change freeze" });
    const closed = Col.gitopsContextOf(e.ctl.state());
    expect(closed.sync_window).toBe("closed: change freeze");
    expect(closed.sync_window_opens_at).toBe(new Date(T0 + 60_000).toISOString());
  });
});

gd("GitOpsController: drift and self-heal", { timeout: 60_000 }, () => {
  it("self-heal on: an out-of-band live edit is re-applied after the backoff and reported as a self-heal revert", async () => {
    const e = await setup({ selfHeal: true });
    const head = git(e.work, ["rev-parse", "HEAD"]);
    editJson(join(e.live, DR), (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 1)); // "kubectl edit"
    e.t.now += 1_000;
    await e.ctl.tick(); // drift seen; backoff (5 s) not over
    expect(maxConnOf(join(e.live, DR))).toBe(1);
    e.t.now += 5_000;
    await e.ctl.tick();
    expect(maxConnOf(join(e.live, DR))).toBe(200);

    // The out-of-band edit was recorded (k8s_audit, a human) before the controller overwrote it with its own revision.
    const oob = e.changes.revisions.find((r: Any) => r.source === "k8s_audit");
    expect(oob).toMatchObject({ field: MAXCONN, previousValue: "200", currentValue: "1", authorKind: "human" });
    const heal = gitopsRevs(e.changes).pop();
    expect(heal).toMatchObject({ field: MAXCONN, previousValue: "1", currentValue: "200", commitSha: head, author: "demo-mesh-sync", authorKind: "bot", gitopsTrigger: "gitops_self_heal" });
    expect(heal.message).toBe(`self-heal: re-applied ${head.slice(0, 7)} over out-of-band change ${oob.id}`);

    const rep = reportsOf(e.sent, "self_heal").pop();
    expect(rep.revision).toBe(head);
    expect(rep.report.self_heal_reverts).toEqual([{ object: "DestinationRule/ledger-service", field: MAXCONN, live_value: "1", git_value: "200", reverted_revision_id: oob.id, author: oob.author }]);
    expect(rep.report.changed).toEqual([{ object: "DestinationRule/ledger-service", path: DR, field: MAXCONN, from: "1", to: "200", commit: head }]);
    expect(rep.drift).toEqual([]);

    // Flap (errata 9): the next self-heal of the same object waits longer (10 s).
    editJson(join(e.live, DR), (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 2));
    e.t.now += 1_000;
    await e.ctl.tick();
    e.t.now += 6_000;
    await e.ctl.tick();
    expect(maxConnOf(join(e.live, DR))).toBe(2);
    e.t.now += 5_000;
    await e.ctl.tick();
    expect(maxConnOf(join(e.live, DR))).toBe(200);
    expect(reportsOf(e.sent, "self_heal")).toHaveLength(2);
  });

  it("self-heal reverting the platform's own live write names the platform service account (alert 3)", async () => {
    const e = await setup({ selfHeal: true });
    const abs = join(e.live, DR);
    editJson(abs, (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 500));
    // What the remediator does before a write: announce it as the platform's own change.
    e.changes.expectChange(abs, W.sha(readFileSync(abs)), { revisionId: "CFG-G0001", incidentId: "INC-1", actionId: "ACT-1", approvedBy: "owner", remediationId: "LRM-1" });
    await e.changes.scanNow();
    e.t.now += 6_000;
    await e.ctl.tick();
    e.t.now += 6_000;
    await e.ctl.tick();
    const rep = reportsOf(e.sent, "self_heal").pop();
    expect(rep.report.self_heal_reverts[0]).toMatchObject({ field: MAXCONN, live_value: "500", git_value: "200", author: W.PLATFORM_SERVICE_ACCOUNT });
  });

  it("self-heal off: the drift stays and is reported in the status", async () => {
    const e = await setup({ selfHeal: false });
    editJson(join(e.live, DR), (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 1));
    for (let i = 0; i < 4; i++) {
      e.t.now += 10_000;
      await e.ctl.tick();
    }
    expect(maxConnOf(join(e.live, DR))).toBe(1);
    e.t.now += 31_000;
    await e.ctl.reconcileNow();
    expect(maxConnOf(join(e.live, DR))).toBe(1);
    expect(reportsOf(e.sent, "self_heal")).toEqual([]);
    const status = e.sent[e.sent.length - 1];
    expect(status.self_heal).toBe(false);
    expect(status.drift).toEqual([{ object: "DestinationRule/ledger-service", field: MAXCONN, live_value: "1", git_value: "200" }]);
    expect(e.logs.some((l) => /drift: DestinationRule\/ledger-service .*self-heal is off/.test(l))).toBe(true);
  });

  it("formatting-only differences are not drift", async () => {
    const e = await setup({ selfHeal: true });
    const abs = join(e.live, DR);
    writeFileSync(abs, JSON.stringify(JSON.parse(readFileSync(abs, "utf-8"))));
    e.t.now += 31_000;
    await e.ctl.reconcileNow();
    expect(e.ctl.state().drift).toEqual([]);
    expect(reportsOf(e.sent, "self_heal")).toEqual([]);
  });
});

gd("GitOpsController: sync window, pause, flux", { timeout: 60_000 }, () => {
  it("a closed sync window defers both sync and self-heal; it opens on time and syncs", async () => {
    const e = await setup({ selfHeal: true });
    const before = git(e.work, ["rev-parse", "HEAD"]);
    e.ctl.setWindow({ open: false, opensAtMs: T0 + 120_000, reason: "change freeze" });
    const c1 = e.commit(ALICE, "pool 50", (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 50));
    e.push();
    editJson(join(e.live, "configmaps/ledger-service-config.json"), (o) => (o.data.DB_POOL_SIZE = "1"));
    e.t.now += 31_000;
    const r = await e.ctl.reconcileNow();
    expect(r).toMatchObject({ applied: false, deferred: "window_closed", head: c1, revision: before });
    e.t.now += 10_000;
    await e.ctl.tick();
    expect(maxConnOf(join(e.live, DR))).toBe(200);
    expect(JSON.parse(readFileSync(join(e.live, "configmaps/ledger-service-config.json"), "utf-8")).data.DB_POOL_SIZE).toBe("1");
    const status = e.sent[e.sent.length - 1];
    expect(status.sync_window).toEqual({ open: false, reason: "change freeze", opens_at: new Date(T0 + 120_000).toISOString() });
    expect(status.revision).toBe(before);
    expect(status.drift).toContainEqual({ object: "ConfigMap/ledger-service-config", field: "data.DB_POOL_SIZE", live_value: "1", git_value: "50" });

    e.t.now = T0 + 121_000;
    await e.ctl.tick(); // window opens → reconcile now
    expect(maxConnOf(join(e.live, DR))).toBe(50);
    expect(JSON.parse(readFileSync(join(e.live, "configmaps/ledger-service-config.json"), "utf-8")).data.DB_POOL_SIZE).toBe("50");
    const rep = reportsOf(e.sent, "new_revision").pop();
    expect(rep.revision).toBe(c1);
    expect(rep.sync_window.open).toBe(true);
    // The sync overwrote the live ConfigMap edit too and says so.
    expect(rep.report.changed).toContainEqual({ object: "ConfigMap/ledger-service-config", path: "configmaps/ledger-service-config.json", field: "data.DB_POOL_SIZE", from: "1", to: "50", commit: c1 });
  });

  it("paused: nothing is fetched or applied; the heartbeat says degraded; resume syncs", async () => {
    const e = await setup();
    e.ctl.pause(true);
    const c1 = e.commit(ALICE, "pool 70", (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 70));
    e.push();
    e.t.now += 31_000;
    expect(await e.ctl.reconcileNow()).toMatchObject({ deferred: "paused", applied: false });
    expect(maxConnOf(join(e.live, DR))).toBe(200);
    expect(e.sent[e.sent.length - 1].health).toBe("degraded");
    expect(Col.gitopsContextOf(e.ctl.state()).auto_sync).toBe(false);
    e.ctl.pause(false);
    await e.ctl.tick();
    expect(maxConnOf(join(e.live, DR))).toBe(70);
    expect(e.ctl.state().revision).toBe(c1);
  });

  it("flux: a new commit waits for the interval (10 min); a live patch is silently re-applied at the next interval", async () => {
    const e = await setup({ style: "flux", intervalS: 600 });
    expect(e.ctl.state().reconcileIntervalSeconds).toBe(600);
    const c1 = e.commit(ALICE, "pool 80", (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 80));
    e.push();
    e.t.now += 5_000;
    await e.ctl.tick();
    expect(maxConnOf(join(e.live, DR))).toBe(200);
    e.t.now = T0 + 601_000;
    await e.ctl.tick();
    expect(maxConnOf(join(e.live, DR))).toBe(80);
    expect(e.ctl.state().revision).toBe(c1);

    // A live patch (what the platform's remediator would write) …
    editJson(join(e.live, DR), (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 400));
    for (let i = 0; i < 5; i++) {
      e.t.now += 60_000;
      await e.ctl.tick();
    }
    expect(maxConnOf(join(e.live, DR))).toBe(400); // Flux does not watch the cluster between intervals
    e.t.now = T0 + 1_202_000;
    await e.ctl.tick();
    expect(maxConnOf(join(e.live, DR))).toBe(80); // … regressed at the next interval, whatever the self-heal flag
    const rep = reportsOf(e.sent, "interval").pop();
    expect(rep.self_heal).toBe(false);
    expect(rep.report.self_heal_reverts).toEqual([]); // silent: not a self-heal revert
    expect(rep.report.changed).toEqual([{ object: "DestinationRule/ledger-service", path: DR, field: MAXCONN, from: "400", to: "80", commit: c1 }]);
    expect(gitopsRevs(e.changes).pop()).toMatchObject({ gitopsTrigger: "gitops_reapply", previousValue: "400", currentValue: "80", authorKind: "bot" });
  });
});

gd("GitOpsController: reporting", { timeout: 60_000 }, () => {
  it("a platform without the route (404) is retried with backoff; reports arrive later, in order, with unique ids", async () => {
    const delivered: Any[] = [];
    let accept = false;
    let calls = 0;
    const e = await setup({
      selfHeal: true,
      report: async (p: Any) => {
        calls++;
        if (!accept) throw Object.assign(new Error("HTTP 404"), { status: 404 });
        delivered.push(p);
      },
    });
    expect(e.ctl.state().pendingReports).toBe(1);
    const callsAfterFirst = calls;
    e.t.now += 5_000;
    await e.ctl.tick(); // inside the 30 s backoff: no call
    expect(calls).toBe(callsAfterFirst);
    const c1 = e.commit(ALICE, "pool 90", (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 90));
    e.push();
    e.t.now += 31_000;
    await e.ctl.reconcileNow();
    expect(e.ctl.state().pendingReports).toBe(2);
    expect(e.logs.filter((l) => /no \/api\/gitops\/controllers\/status yet \(404\)/.test(l))).toHaveLength(1);
    accept = true;
    e.t.now += 120_000;
    await e.ctl.tick();
    const reports = delivered.filter((p) => p.report);
    expect(reports.map((p) => p.revision)).toEqual([git(e.work, ["rev-parse", "HEAD~1"]), c1]);
    expect(new Set(reports.map((p) => p.report.report_id)).size).toBe(2);
    expect(e.ctl.state().pendingReports).toBe(0);
  });

  it("platformReporter posts the wire JSON with the bearer token and throws with the HTTP status", async () => {
    const seen: { auth?: string; body: Any; url?: string }[] = [];
    let status = 404;
    const server: Server = createServer(async (req: IncomingMessage, res) => {
      let s = "";
      for await (const d of req) s += d;
      seen.push({ auth: req.headers.authorization, body: JSON.parse(s), url: req.url });
      res.statusCode = status;
      res.end(JSON.stringify({ accepted: status === 200, duplicate: false, matchedConnection: null }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const platform = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    try {
      const report = C.platformReporter({ platform, token: "test-token-not-a-secret" });
      await expect(report({ controller: "demo-mesh-sync" })).rejects.toMatchObject({ status: 404 });
      status = 200;
      await report({ controller: "demo-mesh-sync", revision: "a".repeat(40) });
      expect(seen[1]).toMatchObject({ url: "/api/gitops/controllers/status", auth: "Bearer test-token-not-a-secret", body: { controller: "demo-mesh-sync", revision: "a".repeat(40) } });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("never prints URL credentials", () => {
    expect(C.redactSource("https://user:s3cr3t@github.com/o/r.git")).toBe("https://***@github.com/o/r.git");
    expect(C.redactSource("/path/to/mesh.git")).toBe("/path/to/mesh.git");
  });
});

gd("remediator in GitOps mode", { timeout: 60_000 }, () => {
  it("ownerOf: managed live files only", async () => {
    const e = await setup({ selfHeal: true });
    expect(e.ctl.ownerOf(join(e.live, DR))).toMatchObject({ controller: "demo-mesh-sync", repository: REPO_ID, path: DR, selfHeal: true, style: "argocd" });
    expect(e.ctl.ownerOf(join(e.root, "services", "payments-api.mjs"))).toBeNull();
    expect(e.ctl.ownerOf(join(e.live, "..", "elsewhere.json"))).toBeNull();
  });

  it("refuses a live write to a GitOps-owned object (self-heal: always; otherwise unless allowLivePatch); Deployments unaffected", async () => {
    const e = await setup({ selfHeal: true });
    const order = { objectKind: "DestinationRule", objectName: "ledger-service" };
    const abs = join(e.live, DR);
    expect(R.gitopsRefusal({ ownerOf: (p: string) => e.ctl.ownerOf(p), allowLivePatch: true }, abs, order)).toMatch(/managed by demo-mesh-sync with self-heal .*change Git instead \(a pull request\); nothing was touched/);
    const noHeal = { ownerOf: (p: string) => ({ ...e.ctl.ownerOf(p), selfHeal: false }) };
    expect(R.gitopsRefusal(noHeal, abs, order)).toMatch(/GitOps-owned by demo-mesh-sync .*pull request, not a live write/);
    expect(R.gitopsRefusal({ ...noHeal, allowLivePatch: true }, abs, order)).toBeNull();
    expect(R.gitopsRefusal(undefined, abs, order)).toBeNull(); // working-tree mode
  });

  it("the remediator loop reports the refusal and leaves the live file alone", async () => {
    const e = await setup({ selfHeal: true });
    const abs = join(e.live, DR);
    editJson(abs, (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 1));
    await e.changes.scanNow();
    const before = readFileSync(abs, "utf-8");
    const reports: { id: string; body: Any }[] = [];
    const order = { id: "LRM-G1", feed: "LIVE", status: "pending", incidentId: "INC-1", actionId: "ACT-1", approvedBy: "owner", actor: "owner", revisionId: null, objectKind: "DestinationRule", objectName: "ledger-service", field: MAXCONN, fromValue: "1", toValue: "200" };
    const server: Server = createServer(async (req, res) => {
      if (req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ remediations: reports.length ? [] : [order] }));
        return;
      }
      let s = "";
      for await (const d of req) s += d;
      reports.push({ id: decodeURIComponent(String(req.url).split("/").pop() ?? ""), body: JSON.parse(s) });
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const rem = R.startRemediator({ platform: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`, changes: e.changes, log: () => {}, gitops: { ownerOf: (p: string) => e.ctl.ownerOf(p), allowLivePatch: false } });
    try {
      const until = Date.now() + 10_000;
      while (!reports.length && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    } finally {
      rem.stop();
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(reports[0]).toMatchObject({ id: "LRM-G1", body: { status: "failed", revertRevisionId: null } });
    expect(String(reports[0].body.detail)).toMatch(/managed by demo-mesh-sync with self-heal/);
    expect(readFileSync(abs, "utf-8")).toBe(before);
  }, 20_000);
});

describe("default (working-tree) mode is unchanged", () => {
  it("collector without a controller publishes the same context.gitops and change_sources as before", () => {
    const snap = new Col.Collector().snapshot({ startMs: T0 - 60_000, endMs: T0, pods: {}, revisions: [], rps: 20, windowSeconds: 60 });
    expect(snap.context.gitops).toEqual({
      controller: "demo-mesh-sync",
      repository: "demo-mesh/mesh",
      self_heal: false,
      managed_paths: ["destinationrules", "virtualservices", "envoyfilters", "configmaps"],
      sync_window: null,
    });
    expect(snap.context.change_sources).toEqual([
      { source: "git", repository: "demo-mesh/mesh", reachable: true },
      { source: "git", repository: "demo-mesh/services", reachable: true },
      { source: "k8s_audit", cluster: "demo-mesh-local", reachable: true },
    ]);
    expect(Object.keys(snap.context)).toEqual(["pods", "gitops", "change_records", "change_sources", "live"]);
  });

  (gitAvailable ? it : it.skip)("the change watcher records an edit as k8s_audit and a commit as git on demo-mesh/mesh, ids CFG-L…", async () => {
    const root = mkdtempSync(join(tmpdir(), "wt-mode-"));
    try {
      const mesh = join(root, "mesh");
      cpSync(repo("demo-mesh/mesh"), mesh, { recursive: true });
      mkdirSync(join(root, "services"), { recursive: true });
      git(root, ["init", "-q", "--initial-branch=main"]);
      git(root, ["add", "--all"]);
      git(root, ["commit", "-q", "-m", "seed"], ALICE);
      let now = T0;
      const w = new W.ChangeWatcher({ meshDir: mesh, servicesDir: join(root, "services"), repoRoot: root, now: () => now, log: () => {} });
      await w.init();
      expect(w.gitopsMode).toBe(false);
      editJson(join(mesh, DR), (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 3));
      now += 1_000;
      await w.tick();
      expect(w.revisions[0]).toMatchObject({ id: "CFG-L0001", source: "k8s_audit", repository: "k8s-audit/payments", field: MAXCONN, previousValue: "200", currentValue: "3" });
      git(root, ["commit", "-q", "-am", "pool 3"], ALICE);
      await w.checkHead();
      expect(w.revisions[0]).toMatchObject({ id: "CFG-L0001", source: "git", repository: "demo-mesh/mesh", path: DR, author: ALICE.email });
      expect(w.revisions[0].commitSha).toMatch(/^[0-9a-f]{7,}$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
