// End-to-end check of the real live loop: break demo-mesh for real, let the platform detect and attribute it,
// approve + execute the revert, watch demo-mesh restore the real file, verify the measured recovery, close.
// Needs a running stack: `pnpm dev` (platform) and `pnpm mesh` (demo-mesh publishing + remediating).
// Run: pnpm check:live            (or: pnpm exec tsx scripts/check-live-loop.ts --help)
// Takes about 6–9 minutes. The ledger DestinationRule is always restored at the end (also on Ctrl+C).

import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HELP = `check-live-loop — drive the real remediation loop against a running stack

Usage: pnpm check:live
       pnpm exec tsx scripts/check-live-loop.ts [--help]

Needs:  pnpm db:up, pnpm dev (platform on BASE_URL) and pnpm mesh (demo-mesh publishing every 30 s, remediation on).
Env:    BASE_URL           platform URL (default http://localhost:3000)
        LIVE_INGEST_TOKEN  sent as Bearer when set (must match the platform's)

Steps:
  1. Preconditions: a LIVE snapshot newer than 90 s; ledger-service.json healthy (maxConnections 200);
     an open incident from an earlier break does not matter: a new break is a new change, so it opens its own incident.
  2. Break: back up demo-mesh/mesh/destinationrules/ledger-service.json, set maxConnections 1, http1MaxPendingRequests 0.
  3. Detect: poll GET /api/incidents?scenario=LIVE every 5 s (150 s) for a new incident caused by DestinationRule/ledger-service.
  4. Fix: approve the roll-back as the gate's approver role, execute with an idempotency key (201 + liveRemediation),
     replay the key (200 replayed), exactly one order for the incident.
  5. Real revert: wait (60 s) for the order to be applied and maxConnections back to 200 in the file.
  6. Verify: wait 150 s, then POST verification every 30 s (6 min) until recovered: observation measured,
     causeRemoved and symptomResolved true.
  7. Close as sre-demo → RESOLVED.
  8. Always: restore the file from the backup if it is not healthy.

Exit code 0 = all checks passed (or SKIP), 1 = a check failed.`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(HELP);
  process.exit(0);
}

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const root = resolve(import.meta.dirname, "..");
if (!process.env.LIVE_INGEST_TOKEN && existsSync(resolve(root, ".env"))) process.loadEnvFile(resolve(root, ".env"));
const TOKEN = process.env.LIVE_INGEST_TOKEN?.trim() || "";

const RULE = resolve(root, "demo-mesh/mesh/destinationrules/ledger-service.json");
const BACKUP = join(tmpdir(), `check-live-ledger-service.${process.pid}.json`);
const CAUSE = { objectKind: "DestinationRule", objectName: "ledger-service" };
const HEALTHY = { maxConnections: 200, http1MaxPendingRequests: 1024 };
// Demo directory: who holds which approver role.
const APPROVER_FOR_ROLE: Record<string, string> = {
  "platform-engineer": "platform-demo",
  "service-owner": "owner-demo",
  "sre-on-call": "sre-demo",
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

/** Polls fn until it returns a non-null value or the timeout passes (returns null then). */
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

// --- the real file ------------------------------------------------------------------------------------------
const readRule = () => JSON.parse(readFileSync(RULE, "utf8"));
const poolOf = (j: any) => ({
  maxConnections: j?.spec?.trafficPolicy?.connectionPool?.tcp?.maxConnections,
  http1MaxPendingRequests: j?.spec?.trafficPolicy?.connectionPool?.http?.http1MaxPendingRequests,
});
const writeAtomic = (text: string) => {
  const tmp = `${RULE}.check-live.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, RULE);
};
let original: string | null = null;
let restoredNote = "";
function restore(): void {
  if (original === null) return;
  let pool: ReturnType<typeof poolOf> | null = null;
  try {
    pool = poolOf(readRule());
  } catch {
    /* unreadable: restore */
  }
  if (pool && pool.maxConnections === HEALTHY.maxConnections && pool.http1MaxPendingRequests === HEALTHY.http1MaxPendingRequests) return;
  writeAtomic(original);
  restoredNote = pool?.maxConnections === HEALTHY.maxConnections
    ? `restored the rest of the file from the backup (was ${JSON.stringify(pool)}; the platform reverts the attributed field only)`
    : `RESTORED the file from the backup: the platform revert did not land (was ${JSON.stringify(pool)})`;
}
process.on("SIGINT", () => {
  restore();
  process.exit(130);
});

const isOpen = (i: any) => i.status !== "RESOLVED" && i.status !== "CLOSED";
const blamesLedgerRule = (i: any) => i.attributedCause?.objectKind === CAUSE.objectKind && i.attributedCause?.objectName === CAUSE.objectName;

async function main(): Promise<void> {
  console.log(`check-live-loop against ${BASE}${TOKEN ? " (Bearer token set)" : ""}`);

  // 1. Preconditions ----------------------------------------------------------------------------------------
  section("1. Preconditions");
  const runs = await call("GET", "/api/live/runs?feed=LIVE");
  const newest = runs.json?.runs?.[0];
  const ageS = newest ? Math.round((Date.now() - (newest.evaluationMs ?? newest.startedAtMs)) / 1000) : null;
  if (!check("A LIVE snapshot newer than 90 s (pnpm mesh is publishing)", runs.status === 200 && ageS !== null && ageS <= 90,
    ageS === null ? `${brief(runs)} ${runs.json?.hint ?? ""}` : `newest ${newest.id}, ${ageS} s old`)) return;

  const pool0 = poolOf(readRule());
  if (!check("ledger-service.json is healthy (maxConnections 200, http1MaxPendingRequests 1024)",
    pool0.maxConnections === HEALTHY.maxConnections && pool0.http1MaxPendingRequests === HEALTHY.http1MaxPendingRequests, JSON.stringify(pool0))) {
    info("Undo your edit to demo-mesh/mesh/destinationrules/ledger-service.json first.");
    return;
  }

  const before = await call("GET", "/api/incidents?scenario=LIVE");
  if (!check("GET /api/incidents?scenario=LIVE", before.status === 200, brief(before))) return;
  const existing: any[] = before.json.incidents ?? [];
  const otherOpen = existing.filter(isOpen);
  if (otherOpen.length) info(`note: other open LIVE incidents (different causes): ${otherOpen.map((i) => `${i.id}/${i.status}`).join(", ")}`);
  const pending = await call("GET", "/api/live/remediations?feed=LIVE&status=pending");
  check("GET /api/live/remediations?feed=LIVE&status=pending answers", pending.status === 200, brief(pending));
  if (pending.json?.count) info(`note: ${pending.json.count} order(s) still pending — is the mesh running with --no-remediate?`);
  const seen = new Set(existing.map((i) => i.id));

  // 2. Break ----------------------------------------------------------------------------------------------
  section("2. Break the ledger connection pool (real file)");
  original = readFileSync(RULE, "utf8");
  copyFileSync(RULE, BACKUP);
  const broken = readRule();
  broken.spec.trafficPolicy.connectionPool.tcp.maxConnections = 1;
  broken.spec.trafficPolicy.connectionPool.http.http1MaxPendingRequests = 0;
  writeAtomic(JSON.stringify(broken, null, 2) + "\n");
  const brokeAt = Date.now();
  check("maxConnections 200 → 1, http1MaxPendingRequests 1024 → 0", JSON.stringify(poolOf(readRule())) === JSON.stringify({ maxConnections: 1, http1MaxPendingRequests: 0 }),
    `backup at ${BACKUP}`);

  // 3. Detect ---------------------------------------------------------------------------------------------
  section("3. The platform detects and attributes it");
  const inc = await waitFor("waiting for a LIVE incident blaming DestinationRule/ledger-service", async () => {
    const r = await call("GET", "/api/incidents?scenario=LIVE");
    return (r.json?.incidents ?? []).find((i: any) => !seen.has(i.id) && isOpen(i) && blamesLedgerRule(i)) ?? null;
  }, 150_000, 5_000);
  if (!check("New LIVE incident attributed to DestinationRule/ledger-service within 150 s", !!inc,
    inc ? `${inc.id} after ${Math.round((Date.now() - brokeAt) / 1000)} s: ${inc.attributedCause.field} ${inc.attributedCause.previousValue}→${inc.attributedCause.currentValue}` : "")) return;
  const id: string = inc.id;
  check("Cause field is the connection pool", /connectionPool/.test(inc.attributedCause.field ?? ""), inc.attributedCause.field);

  const detail = await waitFor("waiting for a plan", async () => {
    const d = await call("GET", `/api/incidents/${id}`);
    return d.json?.plan?.actions?.length ? d : null;
  }, 30_000, 2_000);
  if (!check(`GET /api/incidents/${id} has a plan`, !!detail, detail ? `status ${detail.json.incident.status}` : "") || !detail) return;
  const plan = detail.json.plan;
  info(`plan ${plan.id}: ${plan.actions.map((a: any) => `${a.id}:${a.level}/${a.channel}`).join(", ")}`);
  const action = plan.actions.find((a: any) => a.level === "roll_back" && a.channel === "git_pr") ?? plan.actions.find((a: any) => a.level === "roll_back");
  if (!check("Plan proposes a roll-back of the change", !!action, action ? `${action.id} "${action.title}"` : "")) return;

  // 4. Approve + execute once ---------------------------------------------------------------------------------
  section("4. Approve and execute the revert");
  const gate = plan.gates?.find((g: any) => g.actionId === action.id);
  const role: string | undefined = gate?.approverRole ?? undefined;
  const approver = (role && APPROVER_FOR_ROLE[role]) || "platform-demo";
  info(`gate ${gate?.decision?.outcome ?? "?"}${role ? `, approver role ${role} → ${approver}` : ""}`);
  if (gate?.decision?.outcome !== "execute") {
    const approve = await call("POST", `/api/incidents/${id}/approvals`, {
      decision: "approve", action_id: action.id, plan_id: plan.id, actor: approver,
      note: "check-live: revert the ledger pool limit (maxConnections 1 → 200)",
    });
    if (!check(`${approver} approves ${action.id} → EXECUTING`, approve.status === 200 && approve.json?.incident?.status === "EXECUTING",
      `${brief(approve)} gate=${approve.json?.gate?.outcome}`)) return;
  }

  const key = `check-live-${Date.now()}`;
  const execBody = { plan_id: plan.id, action_id: action.id, actor: "auto-agent", idempotency_key: key };
  const exec = await call("POST", `/api/incidents/${id}/actions`, execBody);
  const order = exec.json?.liveRemediation;
  if (!check("Execute → 201 applied, VERIFYING, with a live remediation order", exec.status === 201 && exec.json?.outcome?.status === "applied" &&
    exec.json?.incident?.status === "VERIFYING" && typeof order?.id === "string",
    `${brief(exec)} · order ${JSON.stringify(order)} · ${exec.json?.outcome?.detail?.slice(0, 200) ?? ""}`)) return;
  const execAt = Date.now();
  const replay = await call("POST", `/api/incidents/${id}/actions`, execBody);
  check("Replay with the same key → 200 replayed, same order", replay.status === 200 && replay.json?.replayed === true &&
    (replay.json?.liveRemediation === undefined || replay.json.liveRemediation.id === order.id), brief(replay));
  const orders = await call("GET", `/api/live/remediations?feed=LIVE&incident=${encodeURIComponent(id)}`);
  check(`Exactly one order for ${id}`, orders.status === 200 && orders.json?.count === 1 && orders.json.remediations[0].id === order.id,
    `${brief(orders)} · ${JSON.stringify(orders.json?.remediations?.map((o: any) => `${o.id}:${o.status}`))}`);
  const o0 = orders.json?.remediations?.[0];
  if (o0) info(`${o0.id}: ${o0.objectKind}/${o0.objectName} ${o0.field} ${o0.fromValue} → ${o0.toValue} (revision ${o0.revisionId}, approved by ${o0.approvedBy})`);

  // 5. Real revert ----------------------------------------------------------------------------------------------
  section("5. demo-mesh applies the order to the real file");
  const applied = await waitFor("waiting for demo-mesh to apply the order", async () => {
    const r = await call("GET", `/api/live/remediations?feed=LIVE&incident=${encodeURIComponent(id)}`);
    const o = r.json?.remediations?.find((x: any) => x.id === order.id);
    return o && o.status !== "pending" ? o : null;
  }, 60_000, 3_000);
  check("Order reported applied within 60 s", applied?.status === "applied",
    applied ? `${applied.status}: ${applied.detail ?? ""} (revert revision ${applied.revertRevisionId})` : "still pending — is pnpm mesh running without --no-remediate?");
  const pool1 = poolOf(readRule());
  check("The real file is back: maxConnections 200", pool1.maxConnections === HEALTHY.maxConnections, JSON.stringify(pool1));
  if (pool1.http1MaxPendingRequests !== HEALTHY.http1MaxPendingRequests) info(`note: http1MaxPendingRequests is ${pool1.http1MaxPendingRequests} (the order reverts the attributed field only)`);
  if (applied?.status !== "applied") return;

  // 6. Verify --------------------------------------------------------------------------------------------------
  section("6. Verify the measured recovery");
  // An early verification whose newest bucket still shows errors sends the incident back to planning; give the
  // feed time to publish clean post-fix buckets first (hold 120 s + one snapshot).
  const firstAt = execAt + 150_000;
  info(`waiting ${Math.round((firstAt - Date.now()) / 1000)} s for post-fix snapshots…`);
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
  check("Observation is measured from the live feed", v?.observation === "measured", String(v?.observation));
  check("Cause removed (order applied)", v?.causeRemoved === true);
  check("Symptom resolved (error rate under objective for the hold)", v?.symptomResolved === true && v?.recovered === true,
    `${v?.reason ?? brief(last!)}; incident ${last?.json?.incident?.status}`);
  if (!v?.recovered) return;

  // 7. Close ---------------------------------------------------------------------------------------------------
  section("7. Close");
  const close = await call("POST", `/api/incidents/${id}/closure`, {
    actor: "sre-demo",
    recovery: `maxConnections restored to 200 by demo-mesh (${order.id}); edge error rate back under objective`,
  });
  const d = await call("GET", `/api/incidents/${id}`);
  check(`${id} → RESOLVED`, close.status === 200 && d.json?.incident?.status === "RESOLVED", `${brief(close)} · ${d.json?.incident?.status}`);
  info(`total ${Math.round((Date.now() - brokeAt) / 1000)} s from break to close`);
}

main()
  .catch((e) => check("No unexpected error", false, e instanceof Error ? e.stack ?? e.message : String(e)))
  .finally(() => {
    restore();
    section("8. Cleanup");
    console.log(`      ${original === null ? "nothing was changed" : restoredNote || "ledger-service.json is healthy; nothing to restore"}`);
    console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll live-loop checks passed");
    // exitCode, not exit(): exiting while fetch sockets close trips a libuv assertion on Windows.
    process.exitCode = failures ? 1 : 0;
  });
