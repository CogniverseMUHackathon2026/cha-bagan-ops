// End-to-end check of the real GitOps remediation loop (ADR 0006, reports/gitops-design.md §10 WP4):
// break demo-mesh through a real commit on its Git repository, let the controller sync it and the platform detect and
// attribute it, approve the plan, watch the platform open a real remediation PR (branch + commit in the bare repo) and
// run CI, approve the merge as a human bound to the head SHA, see the merge synced by the controller, verify recovery
// from fresh telemetry, close. Then the ownership case: an out-of-band live edit is re-applied by the controller
// (self-heal) and the platform refuses a direct live fix of a GitOps-owned object.
//
// Needs a running stack: pnpm db:up, pnpm dev (platform), pnpm worker (GitOps driver), pnpm mesh:gitops-init once, and
// pnpm mesh --gitops --self-heal (demo-mesh synced from demo-mesh/.gitops/mesh.git by demo-mesh-sync, argocd style).
// Run: pnpm check:gitops            (or: pnpm exec tsx scripts/check-gitops-loop.ts --help)
// Takes about 8–12 minutes. Git main is always restored to the healthy pool at the end (also on Ctrl+C).

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HELP = `check-gitops-loop — drive the real GitOps remediation loop against a running stack

Usage: pnpm check:gitops
       pnpm exec tsx scripts/check-gitops-loop.ts [--help] [--skip-self-heal]

Needs:  pnpm db:up; pnpm dev; pnpm worker; pnpm mesh:gitops-init; pnpm mesh --gitops --self-heal
Env:    BASE_URL           platform URL (default http://localhost:3000)
        LIVE_INGEST_TOKEN  sent as Bearer when set (must match the platform's)
        GITOPS_BARE_REPO   the mesh repository (default demo-mesh/.gitops/mesh.git)
        GITOPS_REPO_ID     its repository id (default local/demo-mesh-mesh)

Steps:
  1. Preconditions: fresh LIVE snapshot; controller demo-mesh-sync reporting for the repo; main healthy.
  2. Connect the bare repo (POST /api/gitops/connections as platform-demo, auth none) unless an enabled one exists;
     readyz reports the GitOps driver ticking.
  3. Break: a real commit on main (maxConnections 200 → 1) pushed to the bare repo; the controller syncs it.
  4. Detect: a new LIVE incident attributed to DestinationRule/ledger-service; the plan has a git_pr roll-back;
     a live fix of the same object is refused (dry run → GITOPS_OWNED).
  5. Approve the plan action, execute: 202 route gitops, incident stays EXECUTING; replaying the key opens no 2nd PR.
  6. Real PR: branch + head commit exist in the bare repo, the diff touches only the attributed file, CI ran and passed.
  7. Merge approval: stale head → 409, agent → 403, a human with the approver role + head SHA → merged.
  8. Sync: the controller reports the merge SHA; the remediation is synced; the incident moves to VERIFYING;
     the live file is healthy.
  9. Verify from fresh telemetry (observation measured, recovered); the remediation is verified. Close → RESOLVED.
 10. Ownership: an out-of-band live edit is re-applied by the controller (self-heal).
 11. Always: main restored to the healthy pool by a commit if it is not.

Exit code 0 = all checks passed, 1 = a check failed.`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(HELP);
  process.exit(0);
}
const SKIP_SELF_HEAL = process.argv.includes("--skip-self-heal");

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const root = resolve(import.meta.dirname, "..");
if (!process.env.LIVE_INGEST_TOKEN && existsSync(resolve(root, ".env"))) process.loadEnvFile(resolve(root, ".env"));
const TOKEN = process.env.LIVE_INGEST_TOKEN?.trim() || "";
const BARE = resolve(process.env.GITOPS_BARE_REPO ?? join(root, "demo-mesh/.gitops/mesh.git"));
const REPO_ID = process.env.GITOPS_REPO_ID ?? "local/demo-mesh-mesh";
const CONTROLLER = "demo-mesh-sync";
const FILE = "destinationrules/ledger-service.json";
const LIVE_FILE = resolve(root, "demo-mesh/.state/cluster/mesh", FILE);
const CAUSE = { objectKind: "DestinationRule", objectName: "ledger-service" };
const HEALTHY = { maxConnections: 200, http1MaxPendingRequests: 1024 };
const APPROVER_FOR_ROLE: Record<string, string> = {
  "platform-engineer": "platform-demo",
  "service-owner": "owner-demo",
  "sre-on-call": "sre-demo",
  "engineering-manager": "manager-demo",
  "incident-manager": "manager-demo",
};

let failures = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
  if (!cond) failures++;
  return cond;
};
const section = (t: string) => console.log(`\n== ${t} ==`);
const info = (t: string) => console.log(`      ${t}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* eslint-disable @typescript-eslint/no-explicit-any */
type Res = { status: number; json: any; text: string };
async function call(method: string, path: string, body?: unknown): Promise<Res> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text };
}
const brief = (r: Res) => `${r.status} ${r.json?.error ?? ""} ${(r.json?.message ?? r.text).toString().slice(0, 260)}`;

async function waitFor<T>(label: string, fn: () => Promise<T | null | undefined>, timeoutMs: number, everyMs: number): Promise<T | null> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined) return v;
    if (Date.now() + everyMs > until) return null;
    process.stdout.write(`      … ${label} (${Math.round((until - Date.now()) / 1000)} s left)\r`);
    await sleep(everyMs);
  }
}

// --- Git (a scratch clone of the bare repo; never this project's own repository) ------------------------------
const scratch = mkdtempSync(join(tmpdir(), "check-gitops-"));
const WORK = join(scratch, "work");
const NO_HOOKS = join(scratch, "no-hooks");
const AUTHOR = ["-c", "user.name=check-gitops (human)", "-c", "user.email=check-gitops@demo-mesh.local"];
function git(args: string[], cwd = WORK): string {
  return execFileSync("git", ["-c", `core.hooksPath=${NO_HOOKS}`, ...AUTHOR, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
const bare = (args: string[]) => git(["--git-dir", BARE, ...args], scratch);
const poolOf = (j: any) => ({
  maxConnections: j?.spec?.trafficPolicy?.connectionPool?.tcp?.maxConnections,
  http1MaxPendingRequests: j?.spec?.trafficPolicy?.connectionPool?.http?.http1MaxPendingRequests,
});
const isHealthy = (p: ReturnType<typeof poolOf>) => p.maxConnections === HEALTHY.maxConnections && p.http1MaxPendingRequests === HEALTHY.http1MaxPendingRequests;
const mainPool = () => poolOf(JSON.parse(bare(["show", `main:${FILE}`])));
const livePool = () => poolOf(JSON.parse(readFileSync(LIVE_FILE, "utf8")));

/** Commits a pool change on main in the scratch clone and pushes it to the bare repo; returns the commit SHA. */
function commitPool(pool: { maxConnections: number; http1MaxPendingRequests: number }, message: string): string {
  git(["fetch", "--quiet", "origin", "main"]);
  git(["checkout", "--quiet", "-B", "main", "origin/main"]);
  const path = join(WORK, FILE);
  const j = JSON.parse(readFileSync(path, "utf8"));
  j.spec.trafficPolicy.connectionPool.tcp.maxConnections = pool.maxConnections;
  j.spec.trafficPolicy.connectionPool.http.http1MaxPendingRequests = pool.http1MaxPendingRequests;
  writeFileSync(path, JSON.stringify(j, null, 2) + "\n");
  git(["commit", "--quiet", "-am", message]);
  git(["push", "--quiet", "origin", "HEAD:main"]);
  return git(["rev-parse", "HEAD"]);
}

let touchedMain = false;
let restoreNote = "";
function restoreMain(): void {
  if (!touchedMain) return;
  try {
    const p = mainPool();
    if (isHealthy(p)) {
      restoreNote = "main holds the healthy pool; nothing to restore";
      return;
    }
    const sha = commitPool(HEALTHY, "check-gitops: restore the ledger pool (cleanup)");
    restoreNote = `RESTORED main by commit ${sha.slice(0, 10)} (was ${JSON.stringify(p)}); the controller syncs it`;
  } catch (e) {
    restoreNote = `could not restore main: ${e instanceof Error ? e.message : String(e)}`;
  }
}
process.on("SIGINT", () => {
  restoreMain();
  console.log(restoreNote);
  process.exit(130);
});

const isOpen = (i: any) => i.status !== "RESOLVED" && i.status !== "CLOSED";
const blamesLedgerRule = (i: any) => i.attributedCause?.objectKind === CAUSE.objectKind && i.attributedCause?.objectName === CAUSE.objectName;
const controllerOf = async () => {
  const r = await call("GET", "/api/gitops/controllers");
  return (r.json?.controllers ?? []).find((c: any) => c.controller === CONTROLLER && c.repositoryId === REPO_ID && c.branch === "main") ?? null;
};
const remediationsOf = async (id: string) => (await call("GET", `/api/incidents/${encodeURIComponent(id)}/gitops`)).json?.remediations ?? [];

async function main(): Promise<void> {
  console.log(`check-gitops-loop against ${BASE}${TOKEN ? " (Bearer token set)" : ""}; repo ${BARE}`);

  // 1. Preconditions ---------------------------------------------------------------------------------------------
  section("1. Preconditions");
  if (!check("The bare mesh repository exists (pnpm mesh:gitops-init)", existsSync(BARE), BARE)) return;
  git(["clone", "--quiet", BARE, WORK], scratch);
  const runs = await call("GET", "/api/live/runs?feed=LIVE");
  const newest = runs.json?.runs?.[0];
  const ageS = newest ? Math.round((Date.now() - (newest.evaluationMs ?? newest.startedAtMs)) / 1000) : null;
  if (!check("A LIVE snapshot newer than 90 s (pnpm mesh is publishing)", runs.status === 200 && ageS !== null && ageS <= 90, ageS === null ? brief(runs) : `newest ${newest.id}, ${ageS} s old`)) return;
  const ctl0 = await controllerOf();
  if (!check(`Controller ${CONTROLLER} reports for ${REPO_ID}@main and is not stale (pnpm mesh --gitops)`, !!ctl0 && !ctl0.stale && ctl0.health === "healthy",
    ctl0 ? `revision ${ctl0.revision?.slice(0, 10)}, self-heal ${ctl0.selfHeal}, ${ctl0.ageS} s ago, ${ctl0.health}` : "no status row: is demo-mesh running with --gitops?")) return;
  const pool0 = mainPool();
  if (!check("main holds the healthy pool (maxConnections 200, http1MaxPendingRequests 1024)", isHealthy(pool0), JSON.stringify(pool0))) return;

  // 2. Connect ---------------------------------------------------------------------------------------------------
  section("2. Connect the repository");
  const conns = await call("GET", "/api/gitops/connections");
  check("GET /api/gitops/connections", conns.status === 200, brief(conns));
  let conn = (conns.json?.connections ?? []).find((c: any) => c.repositoryId === REPO_ID && c.enabled);
  const connectBody = {
    provider: "local", repository_id: REPO_ID, locator: BARE, target_branch: "main",
    managed_paths: ["destinationrules", "virtualservices", "envoyfilters", "configmaps"], controller: CONTROLLER,
    auth: { kind: "none" }, merge_mode: "platform", allow_platform_merge: true, required_checks: [], enabled: true,
    actor: "platform-demo", role: "platform-engineer", reason: "check-gitops: connect the demo-mesh repository",
  };
  if (!conn) {
    const secret = await call("POST", "/api/gitops/connections", { ...connectBody, auth: { kind: "token_ref", ref: "ghp_0123456789abcdef0123456789abcdef0123" } });
    check("A token in the body is refused (422 SECRET_IN_BODY), nothing stored", secret.status === 422 && secret.json?.error === "SECRET_IN_BODY" && !secret.text.includes("ghp_0123"), brief(secret));
    const agent = await call("POST", "/api/gitops/connections", { ...connectBody, actor: "agent", role: "agent", actor_kind: "agent" });
    check("The agent cannot connect a repository (403)", agent.status === 403, brief(agent));
    const created = await call("POST", "/api/gitops/connections", connectBody);
    if (!check("platform-demo connects the repo → 201, validation ok", created.status === 201 && created.json?.connection?.validation?.ok === true,
      `${brief(created)} ${JSON.stringify(created.json?.validation?.checks?.filter((c: any) => !c.ok) ?? [])}`)) return;
    conn = created.json.connection;
  } else info(`reusing enabled connection ${conn.id}`);
  info(`${conn.id}: ${conn.provider} ${conn.locator} → ${conn.targetBranch}, managed ${conn.managedPaths.join(", ")}, merge ${conn.mergeMode}`);
  check("The connection stores no secret (auth none / env var name only)", ["none", "token_ref", "github_app"].includes(conn.auth?.kind) && !JSON.stringify(conn).match(/ghp_|github_pat_|BEGIN .*PRIVATE KEY/));
  const ready = await waitFor("waiting for the GitOps driver heartbeat", async () => {
    const r = await call("GET", "/api/readyz");
    return r.json?.checks?.gitops?.ok ? r : null;
  }, 30_000, 2_000);
  check("readyz: GitOps driver ticking (pnpm worker)", !!ready, ready ? JSON.stringify(ready.json.checks.gitops.driver) : "no driver heartbeat — is pnpm worker running this version?");

  const before = await call("GET", "/api/incidents?scenario=LIVE");
  const seen = new Set((before.json?.incidents ?? []).map((i: any) => i.id));

  // 3. Break through Git -------------------------------------------------------------------------------------------
  section("3. Break the ledger pool with a real commit on main");
  touchedMain = true;
  const breakSha = commitPool({ maxConnections: 1, http1MaxPendingRequests: 0 }, "tune ledger pool (check-gitops break)");
  const brokeAt = Date.now();
  check("Commit pushed to main", bare(["rev-parse", "main"]) === breakSha, breakSha);
  const synced = await waitFor("waiting for the controller to sync the break", async () => {
    const c = await controllerOf();
    return c?.revision === breakSha ? c : null;
  }, 120_000, 3_000);
  check("The controller synced the break commit", !!synced, synced ? `synced ${synced.revision.slice(0, 10)}` : "");
  if (existsSync(LIVE_FILE)) check("The live file is broken (maxConnections 1)", livePool().maxConnections === 1, JSON.stringify(livePool()));

  // 4. Detect -------------------------------------------------------------------------------------------------------
  section("4. The platform detects and attributes it");
  const inc = await waitFor("waiting for a LIVE incident blaming DestinationRule/ledger-service", async () => {
    const r = await call("GET", "/api/incidents?scenario=LIVE");
    // Only the incident caused by this run's own break commit (a stale window can still blame an earlier change).
    return (r.json?.incidents ?? []).find((i: any) => !seen.has(i.id) && isOpen(i) && blamesLedgerRule(i) && i.attributedCause?.changeEvent === breakSha) ?? null;
  }, 180_000, 5_000);
  if (!check("New LIVE incident attributed to DestinationRule/ledger-service", !!inc, inc ? `${inc.id} after ${Math.round((Date.now() - brokeAt) / 1000)} s` : "")) return;
  const id: string = inc.id;
  const detail = await waitFor("waiting for a plan", async () => {
    const d = await call("GET", `/api/incidents/${id}`);
    return d.json?.plan?.actions?.length ? d : null;
  }, 30_000, 2_000);
  if (!check(`${id} has a plan`, !!detail) || !detail) return;
  const plan = detail.json.plan;
  info(`plan ${plan.id}: ${plan.actions.map((a: any) => `${a.id}:${a.level}/${a.channel}`).join(", ")}`);
  const action = plan.actions.find((a: any) => a.level === "roll_back" && a.channel === "git_pr");
  if (!check("Plan proposes a git_pr roll-back", !!action, action ? `${action.id} → ${action.target?.repository}:${action.target?.path}` : "")) return;
  const liveAction = plan.actions.find((a: any) => a.channel === "live_cluster" || a.channel === "mesh_runtime");
  if (liveAction) {
    const dry = await call("POST", `/api/incidents/${id}/actions`, { plan_id: plan.id, action_id: liveAction.id, actor: "sre-demo", dry_run: true, idempotency_key: `check-gitops-dry-live-${Date.now()}` });
    check(`A direct live fix (${liveAction.id}) of the GitOps-owned object is refused (GITOPS_OWNED)`, dry.json?.preview?.route === "refused" && dry.json?.preview?.code === "GITOPS_OWNED", brief(dry) + " " + JSON.stringify(dry.json?.preview ?? {}).slice(0, 200));
  } else info("no live-write action in the plan (nothing to refuse)");
  const preview = await call("POST", `/api/incidents/${id}/actions`, { plan_id: plan.id, action_id: action.id, actor: "sre-demo", dry_run: true, idempotency_key: `check-gitops-dry-${Date.now()}` });
  check("Dry run of the roll-back previews a PR on the connected repo", preview.json?.preview?.route === "gitops", JSON.stringify(preview.json?.preview ?? brief(preview)).slice(0, 300));

  // 5. Approve the plan + execute -------------------------------------------------------------------------------------
  section("5. Approve the plan action and execute");
  const gate = plan.gates?.find((g: any) => g.actionId === action.id);
  const role: string | undefined = gate?.approverRole ?? undefined;
  const approver = (role && APPROVER_FOR_ROLE[role]) || "platform-demo";
  if (gate?.decision?.outcome !== "execute") {
    const approve = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: action.id, plan_id: plan.id, actor: approver, note: "check-gitops: revert the pool change through a PR" });
    if (!check(`${approver} approves ${action.id} → EXECUTING`, approve.status === 200 && approve.json?.incident?.status === "EXECUTING", brief(approve))) return;
  }
  const key = `check-gitops-${Date.now()}`;
  const execBody = { plan_id: plan.id, action_id: action.id, actor: "auto-agent", idempotency_key: key };
  const exec = await call("POST", `/api/incidents/${id}/actions`, execBody);
  const rem0 = exec.json?.gitopsRemediation;
  if (!check("Execute → 202 accepted, route gitops, incident stays EXECUTING", exec.status === 202 && exec.json?.route === "gitops" && exec.json?.incident?.status === "EXECUTING" && typeof rem0?.id === "string",
    `${brief(exec)} · ${JSON.stringify(rem0 ?? {}).slice(0, 200)}`)) return;
  const replay = await call("POST", `/api/incidents/${id}/actions`, execBody);
  check("Replay with the same key → 200 replayed, same remediation", replay.status === 200 && replay.json?.replayed === true, brief(replay));
  const all = await remediationsOf(id);
  check(`Exactly one remediation for ${id}`, all.length === 1 && all[0].id === rem0.id, all.map((r: any) => `${r.id}:${r.state}`).join(", "));

  // 6. Real PR + CI -----------------------------------------------------------------------------------------------------
  section("6. A real PR: branch, commit and CI");
  const ready1 = await waitFor("waiting for the PR and CI", async () => {
    const r = (await remediationsOf(id)).find((x: any) => x.id === rem0.id);
    if (!r) return null;
    if (r.terminal || ["merge_ready", "merging", "awaiting_sync", "synced"].includes(r.state)) return r;
    return r.pr && (r.ci?.status === "passed" || r.ci?.status === "failed") ? r : null;
  }, 120_000, 3_000);
  if (!check("PR opened and CI decided within 120 s", !!ready1, ready1 ? `${ready1.state}, PR #${ready1.pr?.number} ${ready1.pr?.branch}, CI ${ready1.ci?.status}` : "") || !ready1) return;
  const pr = ready1.pr;
  let branchSha = "";
  try {
    branchSha = bare(["rev-parse", `refs/heads/${pr.branch}`]);
  } catch {
    /* missing */
  }
  check("The PR branch exists in the bare repo at the PR head", branchSha === pr.headSha, `${pr.branch} @ ${branchSha.slice(0, 10)} (PR head ${pr.headSha?.slice(0, 10)})`);
  const files = branchSha ? bare(["diff", "--name-only", `${pr.baseSha}..${pr.headSha}`]).split("\n").filter(Boolean) : [];
  check("The PR changes only the attributed file", files.length === 1 && files[0] === FILE, files.join(", "));
  const headPool = branchSha ? poolOf(JSON.parse(bare(["show", `${pr.headSha}:${FILE}`]))) : null;
  check("The PR head restores maxConnections 200", headPool?.maxConnections === HEALTHY.maxConnections, JSON.stringify(headPool));
  check("main is untouched by the PR (still the break)", bare(["rev-parse", "main"]) === breakSha);
  check("CI ran and passed", ready1.ci?.status === "passed" && (ready1.ci?.checks?.length ?? 0) > 0, JSON.stringify(ready1.ci?.checks?.map((c: any) => `${c.name}:${c.conclusion ?? c.status}`)));
  check("Nothing merged without a human (state awaiting_approval_and_ci)", ready1.state === "awaiting_approval_and_ci", ready1.state);
  const inc5 = await call("GET", `/api/incidents/${id}`);
  check("The incident is still EXECUTING (PR and CI never close it)", inc5.json?.incident?.status === "EXECUTING", inc5.json?.incident?.status);

  // 7. Merge approval ---------------------------------------------------------------------------------------------------
  section("7. Human merge approval bound to the head SHA");
  const mergeRole: string = ready1.approverRole ?? "platform-engineer";
  const mergeApprover = APPROVER_FOR_ROLE[mergeRole] ?? "platform-demo";
  const decide = (body: Record<string, unknown>) => call("POST", `/api/incidents/${id}/gitops/${rem0.id}/decision`, { decision: "approve", head_sha: pr.headSha, diff_digest: ready1.diffDigest, reason: "check-gitops: diff reviewed", actor: mergeApprover, ...body });
  const stale = await decide({ head_sha: "f".repeat(40) });
  check("A stale head SHA is refused (409 STALE_HEAD)", stale.status === 409 && stale.json?.error === "STALE_HEAD", brief(stale));
  const byAgent = await decide({ actor: "agent", role: "agent", actor_kind: "agent" });
  check("The agent cannot approve a merge (403)", byAgent.status === 403, brief(byAgent));
  const wrongRole = Object.entries(APPROVER_FOR_ROLE).find(([r]) => r !== mergeRole && r !== "engineering-manager" && r !== "incident-manager");
  if (wrongRole) {
    const wr = await decide({ actor: wrongRole[1] });
    check(`${wrongRole[1]} (${wrongRole[0]}) cannot approve a merge that needs ${mergeRole} (403)`, wr.status === 403, brief(wr));
  }
  const ok = await decide({});
  if (!check(`${mergeApprover} (${mergeRole}) approves the merge of head ${pr.headSha.slice(0, 10)}`, ok.status === 200, brief(ok))) return;

  // 8. Merge + sync -------------------------------------------------------------------------------------------------------
  section("8. Merge and controller sync");
  const syncedRec = await waitFor("waiting for the merge to be synced", async () => {
    const r = (await remediationsOf(id)).find((x: any) => x.id === rem0.id);
    return r && (r.terminal || ["synced", "regressed", "verified"].includes(r.state)) ? r : null;
  }, 180_000, 3_000);
  if (!check("Remediation synced within 180 s", syncedRec?.state === "synced" || syncedRec?.state === "verified", syncedRec ? `${syncedRec.state}` : "") || !syncedRec) return;
  const mergeSha: string = syncedRec.merge?.sha ?? "";
  check("main is the merge commit", !!mergeSha && bare(["rev-parse", "main"]) === mergeSha, `merge ${mergeSha.slice(0, 10)} by ${syncedRec.merge?.by}`);
  check("The controller reported the merge SHA", syncedRec.sync?.revision === mergeSha, `sync revision ${syncedRec.sync?.revision?.slice(0, 10)}`);
  const ctl1 = await controllerOf();
  check("Controller status shows the merge SHA", ctl1?.revision === mergeSha, ctl1?.revision?.slice(0, 10));
  const times = [syncedRec.pr && "opened", syncedRec.approval?.atMs && "approved", syncedRec.merge?.atMs && "merged", syncedRec.sync?.syncedAtMs && "synced"].filter(Boolean);
  check("Opened, approved, merged and synced are recorded separately", times.length === 4, times.join(" → "));
  if (existsSync(LIVE_FILE)) check("The live file is healthy again (maxConnections 200)", livePool().maxConnections === HEALTHY.maxConnections, JSON.stringify(livePool()));
  const inc8 = await waitFor("waiting for VERIFYING", async () => {
    const d = await call("GET", `/api/incidents/${id}`);
    return d.json?.incident?.status === "VERIFYING" ? d : null;
  }, 30_000, 2_000);
  check("The incident moved to VERIFYING only after the sync", !!inc8);
  if (!inc8) return;
  const syncedAt = Date.now();

  // 9. Verify + close -------------------------------------------------------------------------------------------------------
  section("9. Verify the measured recovery and close");
  const firstAt = syncedAt + 150_000;
  info(`waiting ${Math.round((firstAt - Date.now()) / 1000)} s for post-sync snapshots…`);
  await sleep(Math.max(0, firstAt - Date.now()));
  let v: any = null;
  let last: Res | null = null;
  const verifyUntil = Date.now() + 6 * 60_000;
  for (;;) {
    last = await call("POST", `/api/incidents/${id}/verification`, { actor: "sre-demo" });
    v = last.json?.verification;
    info(`${last.status} observation=${v?.observation} causeRemoved=${v?.causeRemoved} symptomResolved=${v?.symptomResolved} held=${Math.round((v?.heldForMs ?? 0) / 1000)} s next=${v?.next} · ${v?.reason ?? brief(last)}`);
    if (last.status !== 200 || v?.recovered || v?.next !== "keep_watching") break;
    if (Date.now() + 30_000 > verifyUntil) break;
    await sleep(30_000);
  }
  check("Observation is measured from fresh telemetry", v?.observation === "measured", String(v?.observation));
  check("Cause removed (the controller synced the fix)", v?.causeRemoved === true);
  check("Recovered (error rate under objective for the hold)", v?.recovered === true, `${v?.reason ?? ""}; incident ${last?.json?.incident?.status}`);
  const recV = (await remediationsOf(id)).find((x: any) => x.id === rem0.id);
  check("The remediation is verified", recV?.state === "verified", recV?.state);
  if (!v?.recovered) return;
  const close = await call("POST", `/api/incidents/${id}/closure`, { actor: "sre-demo", recovery: `PR #${pr.number} merged (${mergeSha.slice(0, 10)}) and synced by ${CONTROLLER}; edge error rate back under objective` });
  const d = await call("GET", `/api/incidents/${id}`);
  check(`${id} → RESOLVED (closed by a human)`, close.status === 200 && d.json?.incident?.status === "RESOLVED", `${brief(close)} · ${d.json?.incident?.status}`);
  info(`total ${Math.round((Date.now() - brokeAt) / 1000)} s from break to close`);

  // 10. Ownership: self-heal ---------------------------------------------------------------------------------------------------
  section("10. Ownership: an out-of-band live edit is re-applied by the controller");
  const ctl2 = await controllerOf();
  if (SKIP_SELF_HEAL || !ctl2?.selfHeal || !existsSync(LIVE_FILE)) {
    info(SKIP_SELF_HEAL ? "skipped (--skip-self-heal)" : !ctl2?.selfHeal ? "skipped: the controller runs without self-heal (start demo-mesh with --self-heal)" : `skipped: no live file at ${LIVE_FILE}`);
    return;
  }
  const liveText = readFileSync(LIVE_FILE, "utf8");
  const j = JSON.parse(liveText);
  j.spec.trafficPolicy.connectionPool.tcp.maxConnections = 7;
  writeFileSync(LIVE_FILE, JSON.stringify(j, null, 2) + "\n");
  const healed = await waitFor("waiting for the self-heal", async () => (livePool().maxConnections === HEALTHY.maxConnections ? true : null), 90_000, 2_000);
  check("The controller re-applied Git over the out-of-band edit (self-heal)", !!healed, JSON.stringify(livePool()));
  check("Git main is unchanged by the out-of-band edit", bare(["rev-parse", "main"]) === mergeSha);
  const ctl3 = await controllerOf();
  check("No drift left on the controller", (ctl3?.drift ?? []).length === 0, JSON.stringify(ctl3?.drift ?? []).slice(0, 200));
}

main()
  .catch((e) => check("No unexpected error", false, e instanceof Error ? e.stack ?? e.message : String(e)))
  .finally(() => {
    restoreMain();
    section("11. Cleanup");
    console.log(`      ${touchedMain ? restoreNote : "Git was not changed"}`);
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll GitOps-loop checks passed");
    process.exitCode = failures ? 1 : 0;
  });
