// Security and input-handling checks for the incident API against a running server (default http://localhost:3000).
// Run: env -u NODE_ENV pnpm exec tsx scripts/check-api-security.ts   [BASE_URL=http://localhost:8088 to go through nginx]
// Each check reproduces a review finding (C1, C2, I1-I6, M1-M7). Every incident it touches is a fresh scenario A replay,
// so nothing depends on older DB state; operator corrections it records are removed, and the settings are restored
// to L2 / kill switch off at the end.

import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { loadScenarioFile } from "../packages/adapters/src/fixtures/loadScenario";
import { createDb } from "../packages/adapters/src/db/client";
import { sessionClient, type As } from "./lib/session";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const root = resolve(import.meta.dirname, "..");
const A = loadScenarioFile(resolve(root, "fixtures/scenario-A.compact.json"));
if (!process.env.DATABASE_URL && existsSync(resolve(root, ".env"))) process.loadEnvFile(resolve(root, ".env"));
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://ops:ops@localhost:5433/chabagan";
const cause = A.revisions.find((r) => r.field.endsWith("maxConnections"))!;

let failures = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
  if (!cond) failures++;
};
const section = (t: string) => console.log(`\n== ${t} ==`);

/* eslint-disable @typescript-eslint/no-explicit-any */
// Signed in: the engineer by default, the admin for approvals and settings (scripts/lib/session.ts translates the
// legacy actors); `opts.as` forces a session, "anon" sends none.
const client = sessionClient(BASE);
const call = (method: string, path: string, body?: unknown, raw?: string, opts: { as?: As } = {}) => client.call(method, path, body, { ...opts, raw });
const ADMIN_ID = process.env.DEMO_ADMIN_USER ?? "admin";
const brief = (r: { status: number; json: any; text: string }) => `${r.status} ${r.json?.error ?? ""} ${(r.json?.message ?? r.text).toString().slice(0, 220)}`;
const history = async (id: string) => ((await call("GET", `/api/incidents/${id}`)).json?.history ?? []) as any[];

/** A fresh scenario A replay → its own incident (PLANNING at L2). */
async function fresh(label: string): Promise<{ id: string; planId: string; git: any; live: any; esc: any }> {
  const r = await call("POST", "/api/incidents", { scenario_id: "A", actor: "sre-demo" });
  const id: string = r.json?.incident?.id;
  check(`[${label}] POST /api/incidents {scenario_id: A} → new incident in PLANNING`, r.status === 201 && r.json?.incident?.status === "PLANNING", `${brief(r)} ${id}`);
  const plan = (await call("GET", `/api/incidents/${id}`)).json?.plan;
  return {
    id,
    planId: plan?.id,
    git: plan?.actions?.find((a: any) => a.channel === "git_pr"),
    live: plan?.actions?.find((a: any) => a.channel === "live_cluster"),
    esc: plan?.actions?.find((a: any) => a.level === "escalate"),
  };
}

async function main() {
  const sql = createDb(DATABASE_URL);
  const created: string[] = [];
  try {
    section(`Baseline (${BASE})`);
    const base = await call("PUT", "/api/settings", { autonomy: "L2", kill_switch: false, actor: "sre-demo", reason: "check-api-security baseline" });
    check("sre-demo (sre-on-call) sets L2, kill switch off", base.status === 200 && base.json?.effectiveAutonomy === "L2", brief(base));

    await c1Concurrency(created);
    await c2RoleSpoofing(created);
    await i1Slo();
    await i2Verification(created);
    await i3Attribution(created);
    await i4PlanEdits(created);
    await i5Nul(created);
    await i6History(created);
    await m1RefusalsRecorded(created);
    await mMisc(created);
  } finally {
    const removed = created.length ? await sql`DELETE FROM operator_corrections WHERE incident_id IN ${sql(created)} RETURNING id` : [];
    console.log(`\n      (cleanup: removed ${removed.length} operator correction(s) recorded by ${created.length} incident(s))`);
    await sql.end({ timeout: 5 });
    const restore = await call("PUT", "/api/settings", { autonomy: "L2", kill_switch: false, actor: "sre-demo", reason: "check-api-security: restore settings" });
    check("Settings restored: L2, kill switch off", restore.status === 200 && restore.json?.autonomy === "L2" && restore.json?.killSwitch === false, brief(restore));
  }
}

/** C1: concurrent writes used to retry the handler after the body had been read → 500 "Body is unusable". */
async function c1Concurrency(created: string[]) {
  section("C1 concurrent writes → 200 or 409 CONCURRENT_UPDATE, never 500");
  const X = await fresh("c1");
  created.push(X.id);
  const sevs = await Promise.all(
    Array.from({ length: 6 }, (_, i) => call("PATCH", `/api/incidents/${X.id}`, { severity: i % 2 ? "SEV-2" : "SEV-3", actor: "sre-demo", reason: `parallel ${i}` })),
  );
  const codes = sevs.map((r) => `${r.status}${r.json?.error ? `:${r.json.error}` : ""}`).join(", ");
  check("6 parallel PATCH severity → no 500, at least one 200, every refusal 409 CONCURRENT_UPDATE",
    sevs.every((r) => r.status === 200 || (r.status === 409 && r.json?.error === "CONCURRENT_UPDATE")) && sevs.some((r) => r.status === 200), codes);
  check("…no response mentions an unusable body", !sevs.some((r) => /Body is unusable|already been read/i.test(r.text)), codes);
  const plans = await Promise.all(Array.from({ length: 4 }, (_, i) => call("POST", `/api/incidents/${X.id}/plans`, { actor: "sre-demo", reason: `parallel re-plan ${i}` })));
  check("4 parallel re-plans → no 500 (201 or 409)", plans.every((r) => r.status === 201 || r.status === 409), plans.map((r) => `${r.status}${r.json?.error ? `:${r.json.error}` : ""}`).join(", "));
}

/** C2: a caller could claim any identity or role in the body; now the session decides who acts and with which role. */
async function c2RoleSpoofing(created: string[]) {
  section("C2 identity and role come from the session, never from the request body");
  const X = await fresh("c2");
  created.push(X.id);
  const path = `/api/incidents/${X.id}/approvals`;
  const approve = (body: Record<string, unknown>, as: As = "engineer") => call("POST", path, { decision: "approve", action_id: X.git.id, reason: "check-api-security", ...body }, undefined, { as });

  const anon = await approve({ actor: "platform-demo" }, "anon");
  check("Signed out, naming an approver → 401 UNAUTHENTICATED", anon.status === 401 && anon.json?.error === "UNAUTHENTICATED", brief(anon));
  const engineer = await approve({});
  check("Signed-in engineer → 403 ADMIN_REQUIRED", engineer.status === 403 && engineer.json?.error === "ADMIN_REQUIRED", brief(engineer));
  const spoofAdmin = await approve({ actor: ADMIN_ID });
  check("Engineer naming the admin in actor → 403 ACTOR_MISMATCH", spoofAdmin.status === 403 && spoofAdmin.json?.error === "ACTOR_MISMATCH", brief(spoofAdmin));
  const spoofRole = await approve({ role: "platform-engineer" });
  check("Engineer claiming platform-engineer → 403 ROLE_MISMATCH", spoofRole.status === 403 && spoofRole.json?.error === "ROLE_MISMATCH", brief(spoofRole));
  const spoofAdminRole = await approve({ role: "admin" });
  check("Engineer claiming admin → 403 ROLE_MISMATCH", spoofAdminRole.status === 403 && spoofAdminRole.json?.error === "ROLE_MISMATCH", brief(spoofAdminRole));
  const outsider = await approve({ actor: "mallory@evil.example", role: "platform-engineer" });
  check("Unknown id in actor → 403 ACTOR_MISMATCH", outsider.status === 403 && outsider.json?.error === "ACTOR_MISMATCH", brief(outsider));
  const autoagentRole = await approve({ actor: "autoagent", role: "platform-engineer" });
  check('"autoagent" claiming platform-engineer → 403 ROLE_MISMATCH (an agent never holds a human role)', autoagentRole.status === 403 && autoagentRole.json?.error === "ROLE_MISMATCH", brief(autoagentRole));
  const autoagent = await approve({ actor: "autoagent" }, "admin");
  check('"autoagent" (even in an admin\'s request) is an agent → 403 HUMAN_REQUIRED', autoagent.status === 403 && autoagent.json?.error === "HUMAN_REQUIRED", brief(autoagent));
  const bot = await approve({ actor: "release-Bot" }, "admin");
  check('"release-Bot" is detected as an agent (case-insensitive) → 403 HUMAN_REQUIRED', bot.status === 403 && bot.json?.error === "HUMAN_REQUIRED", brief(bot));
  const declared = await approve({ actor_kind: "agent" }, "admin");
  check('actor_kind "agent" for the signed-in person → 403 ACTOR_MISMATCH', declared.status === 403 && declared.json?.error === "ACTOR_MISMATCH", brief(declared));
  const sys = await approve({ actor: "platform", actor_kind: "system" }, "admin");
  check('Acting as a platform component → 403 ACTOR_MISMATCH', sys.status === 403 && sys.json?.error === "ACTOR_MISMATCH", brief(sys));
  const d = await call("GET", `/api/incidents/${X.id}`);
  check("…incident still PLANNING, no approval recorded", d.json?.incident?.status === "PLANNING" && !(d.json?.history ?? []).some((h: any) => h.type === "approval_decided"), d.json?.incident?.status);

  const closeOutsider = await call("POST", `/api/incidents/${X.id}/closure`, { actor: "mallory@evil.example", recovery: "x" });
  check("Closing as someone else → 403 ACTOR_MISMATCH", closeOutsider.status === 403 && closeOutsider.json?.error === "ACTOR_MISMATCH", brief(closeOutsider));
  const closeBot = await call("POST", `/api/incidents/${X.id}/closure`, { actor: "ci-bot", recovery: "x" });
  check('"ci-bot" cannot close (403 HUMAN_REQUIRED)', closeBot.status === 403 && closeBot.json?.error === "HUMAN_REQUIRED", brief(closeBot));

  const s0 = await call("PUT", "/api/settings", { kill_switch: true, reason: "x" }, undefined, { as: "anon" });
  check("Signed out cannot touch the kill switch (401)", s0.status === 401, brief(s0));
  const s1 = await call("PUT", "/api/settings", { kill_switch: true, actor: "mallory@evil.example", reason: "x" }, undefined, { as: "engineer" });
  check("Naming someone else on the controls → 403 ACTOR_MISMATCH", s1.status === 403 && s1.json?.error === "ACTOR_MISMATCH", brief(s1));
  const s2 = await call("PUT", "/api/settings", { autonomy: "L3", actor: "autoagent", reason: "raise myself" }, undefined, { as: "admin" });
  check('"autoagent" cannot raise autonomy (403 HUMAN_REQUIRED)', s2.status === 403 && s2.json?.error === "HUMAN_REQUIRED", brief(s2));
  const s3 = await call("PUT", "/api/settings", { autonomy: "L3", reason: "raise" }, undefined, { as: "engineer" });
  check("An engineer cannot raise autonomy → 403 ADMIN_REQUIRED", s3.status === 403 && s3.json?.error === "ADMIN_REQUIRED", brief(s3));
  const s4 = await call("PUT", "/api/settings", { autonomy: "L3", role: "admin", reason: "raise" }, undefined, { as: "engineer" });
  check("An engineer claiming admin → 403 ROLE_MISMATCH", s4.status === 403 && s4.json?.error === "ROLE_MISMATCH", brief(s4));
  // Safety first: any signed-in person may engage the kill switch; releasing it needs an admin.
  const engage = await call("PUT", "/api/settings", { kill_switch: true, reason: "check-api-security: engage" }, undefined, { as: "engineer" });
  const releaseByEng = await call("PUT", "/api/settings", { kill_switch: false, reason: "check-api-security: release" }, undefined, { as: "engineer" });
  const release = await call("PUT", "/api/settings", { kill_switch: false, reason: "check-api-security: release" }, undefined, { as: "admin" });
  check("An engineer may ENGAGE the kill switch (200)", engage.status === 200 && engage.json?.killSwitch === true, brief(engage));
  check("…but not release it (403 ADMIN_REQUIRED)", releaseByEng.status === 403 && releaseByEng.json?.error === "ADMIN_REQUIRED", brief(releaseByEng));
  check("…the admin releases it (200), recorded under the admin's account", release.status === 200 && release.json?.killSwitch === false && release.json?.updatedBy === ADMIN_ID, brief(release));
}

/** I1: PUT /api/slo had no authorisation and defaulted the actor to sre-demo. */
async function i1Slo() {
  section("I1 PUT /api/slo needs a signed-in admin");
  const cur = (await call("GET", "/api/slo")).json;
  const objective = cur?.defaults?.objective ?? cur?.objective ?? 0.999;
  const agent = await call("PUT", "/api/slo", { objective, actor: "auto-agent" }, undefined, { as: "admin" });
  check("Agent → 403 HUMAN_REQUIRED (policy unchanged)", agent.status === 403 && agent.json?.error === "HUMAN_REQUIRED", brief(agent));
  const anon = await call("PUT", "/api/slo", { objective }, undefined, { as: "anon" });
  check("Signed out → 401 UNAUTHENTICATED", anon.status === 401 && anon.json?.error === "UNAUTHENTICATED", brief(anon));
  const eng = await call("PUT", "/api/slo", { objective }, undefined, { as: "engineer" });
  check("Engineer → 403 ADMIN_REQUIRED", eng.status === 403 && eng.json?.error === "ADMIN_REQUIRED", brief(eng));
  const outsider = await call("PUT", "/api/slo", { objective, actor: "mallory@evil.example" }, undefined, { as: "admin" });
  check("Naming someone else → 403 ACTOR_MISMATCH", outsider.status === 403 && outsider.json?.error === "ACTOR_MISMATCH", brief(outsider));
  const after = (await call("GET", "/api/slo")).json;
  check("…the SLO config version did not move", after?.version === cur?.version, `${cur?.version} → ${after?.version}`);
}

/** I2: verification trusted any caller's snapshots and any now_ms. */
async function i2Verification(created: string[]) {
  section("I2 verification snapshots: humans only, inside [last execution, now]");
  const X = await fresh("i2");
  created.push(X.id);
  const ap = await call("POST", `/api/incidents/${X.id}/approvals`, { decision: "approve", action_id: X.git.id, actor: "platform-demo", reason: "check-api-security: verify path" });
  const ex = await call("POST", `/api/incidents/${X.id}/actions`, { plan_id: X.planId, action_id: X.git.id, actor: "auto-agent", idempotency_key: `sec-${X.id}` });
  check("Approve + execute → VERIFYING", ap.status === 200 && ex.status === 201 && ex.json?.incident?.status === "VERIFYING", `${brief(ap)} / ${brief(ex)}`);
  const snap = (atMs: number) => ({ at_ms: atMs, error_rate: 0, total: 5000 });
  const agent = await call("POST", `/api/incidents/${X.id}/verification`, { actor: "auto-agent", snapshots: [snap(Date.now())] });
  check("Agent reporting snapshots → 403 HUMAN_REQUIRED", agent.status === 403 && agent.json?.error === "HUMAN_REQUIRED", brief(agent));
  const early = await call("POST", `/api/incidents/${X.id}/verification`, { actor: "sre-demo", snapshots: [snap(0), snap(1)] });
  check("Snapshots before the last execution → 422 INVALID_FIELD naming snapshots[0].at_ms", early.status === 422 && early.json?.field === "snapshots[0].at_ms" && /before the last execution/.test(early.json?.message), brief(early));
  const future = await call("POST", `/api/incidents/${X.id}/verification`, { actor: "sre-demo", snapshots: [snap(9_000_000_000_000)] });
  check("Snapshots in the future → 422 INVALID_FIELD", future.status === 422 && future.json?.error === "INVALID_FIELD" && /future/.test(future.json?.message), brief(future));
  const badNow = await call("POST", `/api/incidents/${X.id}/verification`, { actor: "sre-demo", snapshots: [snap(Date.now())], now_ms: "soon" });
  check("now_ms not a finite number → 422 INVALID_FIELD", badNow.status === 422 && badNow.json?.field === "now_ms", brief(badNow));
  const still = await call("GET", `/api/incidents/${X.id}`);
  check("…incident still VERIFYING, no verification recorded", still.json?.incident?.status === "VERIFYING" && !(still.json?.history ?? []).some((h: any) => h.type === "recovery_verified"), still.json?.incident?.status);
  const measured = await call("POST", `/api/incidents/${X.id}/verification`, { actor: "auto-agent" });
  check("Agent may still request a platform-measured verification (no snapshots) → 200", measured.status === 200 && measured.json?.verification?.observation === "simulated", brief(measured));
}

/** I3: attribution checked only kind + name, not the field or the values. */
async function i3Attribution(created: string[]) {
  section("I3 attribution claim must match a recorded change: object, field and values");
  const X = await fresh("i3");
  created.push(X.id);
  const claim = (over: Record<string, unknown>) =>
    call("POST", `/api/incidents/${X.id}/attribution`, {
      object_kind: cause.objectKind,
      object_name: cause.objectName,
      field: cause.field,
      previous_value: cause.previousValue,
      current_value: cause.currentValue,
      change_event: cause.commitSha,
      actor: "sre-demo",
      reason: "check-api-security",
      ...over,
    });
  const wrongField = await claim({ field: "trafficPolicy.connectionPool.tcp.connectTimeout" });
  check("Known object, field it never changed → 404 FIELD_NOT_FOUND listing the changed fields",
    wrongField.status === 404 && wrongField.json?.error === "FIELD_NOT_FOUND" && (wrongField.json?.knownFields ?? []).includes(cause.field), brief(wrongField));
  const wrongValues = await claim({ previous_value: "999", current_value: "1" });
  check(`Right field, wrong values → 422 VALUE_MISMATCH naming the recorded ${cause.previousValue} → ${cause.currentValue}`,
    wrongValues.status === 422 && wrongValues.json?.error === "VALUE_MISMATCH" && new RegExp(`${cause.previousValue} → ${cause.currentValue}`).test(wrongValues.json?.detail ?? ""), brief(wrongValues));
  const d = await call("GET", `/api/incidents/${X.id}`);
  check("…nothing confirmed", d.json?.incident?.attributionConfirmedBy === null, JSON.stringify(d.json?.incident?.attributionConfirmedBy));
  const numeric = await claim({ previous_value: Number(cause.previousValue), current_value: Number(cause.currentValue) });
  check("Values sent as numbers are normalised and match → 200 confirmed", numeric.status === 200 && numeric.json?.incident?.attributionConfirmedBy?.id === "sre-demo", brief(numeric));
}

/** I4: plan edits accepted any key and any value (e.g. "-1; rm -rf /"). */
async function i4PlanEdits(created: string[]) {
  section("I4 plan edits: allow-listed keys, validated values");
  const X = await fresh("i4");
  created.push(X.id);
  const ids = { git: X.git.id as string, esc: X.esc?.id as string };
  const edit = (args: Record<string, unknown>, actionId = ids.git) => call("POST", `/api/incidents/${X.id}/plans`, { actor: "sre-demo", reason: "check-api-security edit", edits: [{ action_id: actionId, args }] });
  // The valid edit first (while the fresh incident is surely PLANNING); the refused ones below never reach the state check.
  const notRestore = await edit({ to: 150 });
  check("A revert edited to a value it would not restore (to: 150) → 422 INVALID_ARGUMENT", notRestore.status === 422 && notRestore.json?.error === "INVALID_ARGUMENT", brief(notRestore));
  const good = await edit({ to: 200 });
  const act = good.json?.plan?.actions?.find((a: any) => a.channel === "git_pr");
  check("A valid edit (to: 200, the restore value) → 201, stored as the plan's own type (\"200\")", good.status === 201 && act?.args?.to === "200", `${brief(good)} to=${JSON.stringify(act?.args?.to)}`);
  // Edits address the current plan version (actions are renumbered per version).
  if (act) ids.git = act.id;
  ids.esc = good.json?.plan?.actions?.find((a: any) => a.level === "escalate")?.id ?? ids.esc;
  const shell = await edit({ to: "-1; rm -rf /" });
  check("args.to = \"-1; rm -rf /\" → 422 INVALID_ARGUMENT naming edits[0].args.to and the range",
    shell.status === 422 && shell.json?.error === "INVALID_ARGUMENT" && shell.json?.field === "edits[0].args.to" && /1\.\.1000000/.test(shell.json?.message), brief(shell));
  const unknown = await edit({ unknown_arg: true });
  check("Unknown arg → 422 INVALID_ARGUMENT listing the editable ones", unknown.status === 422 && unknown.json?.error === "INVALID_ARGUMENT" && (unknown.json?.allowed ?? []).includes("to"), brief(unknown));
  const fixed = await edit({ field: "spec.replicas" });
  check("A fixed arg (field) → 422 INVALID_ARGUMENT", fixed.status === 422 && fixed.json?.error === "INVALID_ARGUMENT", brief(fixed));
  const zero = await edit({ to: 0 });
  check("maxConnections to 0 → 422 (must be ≥ 1)", zero.status === 422 && zero.json?.error === "INVALID_ARGUMENT", brief(zero));
  const escTo = await edit({ to: "root" }, ids.esc);
  check("Escalate target outside the platform roles → 422", escTo.status === 422 && escTo.json?.error === "INVALID_ARGUMENT", brief(escTo));
  const outsider = await call("POST", `/api/incidents/${X.id}/plans`, { actor: "mallory@evil.example", edits: [{ action_id: ids.git, args: { to: "200" } }] });
  check("Unknown id cannot edit a plan (403)", outsider.status === 403, brief(outsider));
}

/** I5: NUL bytes reached Postgres → 500 leaking the driver's error. */
async function i5Nul(created: string[]) {
  section("I5 NUL bytes → 422 INVALID_FIELD, never a 500");
  const X = await fresh("i5");
  created.push(X.id);
  const bodyNul = await call("PATCH", `/api/incidents/${X.id}`, { severity: "SEV-2", actor: "sre-demo", reason: "bad\u0000reason" });
  check("NUL in a body string → 422 INVALID_FIELD naming the field", bodyNul.status === 422 && bodyNul.json?.error === "INVALID_FIELD" && bodyNul.json?.field === "reason", brief(bodyNul));
  const actorNul = await call("POST", `/api/incidents/${X.id}/attribution`, { actor: "sre\u0000demo" });
  check("NUL in actor → 422 INVALID_FIELD", actorNul.status === 422 && actorNul.json?.error === "INVALID_FIELD", brief(actorNul));
  const paramNul = await call("GET", "/api/incidents/INC-%00");
  check("NUL in a route parameter → 422", paramNul.status === 422 && paramNul.json?.error === "INVALID_FIELD", brief(paramNul));
  const queryNul = await call("GET", "/api/history?entity=INC%00");
  check("NUL in a query value (history) → 422", queryNul.status === 422 && queryNul.json?.error === "INVALID_FIELD", brief(queryNul));
  const svcNul = await call("GET", "/api/incidents?service=pay%00ments");
  check("NUL in a query value (incidents) → 422", svcNul.status === 422, brief(svcNul));
  const all = [bodyNul, actorNul, paramNul, queryNul, svcNul];
  check("…no response leaks a database error", !all.some((r) => r.status >= 500 || /byte sequence|invalid byte|postgres|0x00/i.test(r.text)), all.map((r) => r.status).join(","));
}

/** I6: GET /api/history/{entity_id} did not exist; ?entity= returned an empty list for unknown ids. */
async function i6History(created: string[]) {
  section("I6 GET /api/history/{entity}: incident, plan, action, config; unknown → 404");
  const X = await fresh("i6");
  created.push(X.id);
  const inc = await call("GET", `/api/history/${X.id}`);
  check("History of an incident → 200 with its events", inc.status === 200 && inc.json?.kind === "incident" && inc.json?.count > 0, brief(inc));
  const plan = await call("GET", `/api/history/${X.planId}`);
  check("History of a plan → 200, events carry that planId", plan.status === 200 && plan.json?.kind === "plan" && plan.json?.incidentId === X.id && plan.json?.count > 0, brief(plan));
  // An action has history once something names it: request its approval.
  await call("POST", `/api/incidents/${X.id}/approvals`, { decision: "request", action_id: X.git.id, actor: "auto-agent" });
  const act = await call("GET", `/api/history/${X.git.id}?incident=${X.id}`);
  check("History of an action (scoped to the incident) → 200", act.status === 200 && act.json?.kind === "action" && act.json?.incidentId === X.id && act.json?.count > 0, brief(act));
  const cfg = await call("GET", "/api/history/platform-settings");
  check("History of platform-settings → 200", cfg.status === 200 && cfg.json?.kind === "config", brief(cfg));
  const noInc = await call("GET", "/api/history/INC-999999");
  check("Unknown incident → 404 INCIDENT_NOT_FOUND", noInc.status === 404 && noInc.json?.error === "INCIDENT_NOT_FOUND", brief(noInc));
  const noPlan = await call("GET", "/api/history/PLAN-999999-9");
  check("Unknown plan → 404 PLAN_NOT_FOUND", noPlan.status === 404 && noPlan.json?.error === "PLAN_NOT_FOUND", brief(noPlan));
  const noAct = await call("GET", `/api/history/ACT-99-99?incident=${X.id}`);
  check("Unknown action → 404 ACTION_NOT_FOUND", noAct.status === 404 && noAct.json?.error === "ACTION_NOT_FOUND", brief(noAct));
  const noEnt = await call("GET", "/api/history/no-such-entity");
  const noQ = await call("GET", "/api/history?entity=no-such-entity");
  check("Unknown entity → 404 on both /api/history/{entity} and ?entity=", noEnt.status === 404 && noQ.status === 404 && noQ.json?.error === noEnt.json?.error, `${brief(noEnt)} / ${brief(noQ)}`);
  const [p2, q] = await Promise.all([call("GET", `/api/history/${X.id}`), call("GET", `/api/history?entity=${X.id}`)]);
  check("?entity= answers like the path form", q.status === 200 && q.json?.kind === "incident" && q.json?.count === p2.json?.count, `${q.json?.count} vs ${p2.json?.count}`);
}

/** M1: wrong-state and superseded-plan 409s were not recorded. */
async function m1RefusalsRecorded(created: string[]) {
  section("M1 refusals are recorded");
  const X = await fresh("m1");
  created.push(X.id);
  const v0 = (await call("GET", `/api/incidents/${X.id}`)).json?.incident?.version;
  const wrong = await call("POST", `/api/incidents/${X.id}/verification`, { actor: "sre-demo" });
  const h1 = await history(X.id);
  check("Verify while PLANNING → 409 INVALID_TRANSITION, transition_refused recorded (command record_verification)",
    wrong.status === 409 && h1.some((h) => h.version > v0 && h.type === "transition_refused" && h.payload?.command === "record_verification" && h.payload?.code === "INVALID_TRANSITION"), brief(wrong));
  const replan = await call("POST", `/api/incidents/${X.id}/plans`, { actor: "sre-demo", reason: "check-api-security: supersede" });
  check("Re-plan → new plan version", replan.status === 201 && replan.json?.plan?.id !== X.planId, brief(replan));
  const stale = await call("POST", `/api/incidents/${X.id}/approvals`, { decision: "approve", plan_id: X.planId, action_id: X.git.id, actor: "platform-demo", reason: "stale" });
  const h2 = await history(X.id);
  check("Approve on the replaced plan → 409 PLAN_SUPERSEDED, transition_refused recorded",
    stale.status === 409 && stale.json?.error === "PLAN_SUPERSEDED" && h2.some((h) => h.type === "transition_refused" && h.payload?.code === "PLAN_SUPERSEDED"), brief(stale));
  const staleAct = await call("POST", `/api/incidents/${X.id}/actions`, { plan_id: X.planId, action_id: X.esc.id, actor: "sre-demo", idempotency_key: `stale-${X.id}` });
  const h3 = await history(X.id);
  check("Execute an action of the replaced plan → 409 PLAN_SUPERSEDED, action_refused recorded, still PLANNING",
    staleAct.status === 409 && staleAct.json?.error === "PLAN_SUPERSEDED" && staleAct.json?.currentStatus === "PLANNING" && h3.some((h) => h.type === "action_refused" && h.payload?.code === "PLAN_SUPERSEDED"), brief(staleAct));
}

/** M2-M7: payload limits, strict bodies, trajectory runs, observation windows, rationale, error codes. */
async function mMisc(created: string[]) {
  const X = await fresh("misc");
  created.push(X.id);

  section("M2 body size limit");
  const big = await call("POST", `/api/incidents/${X.id}/actions`, undefined, JSON.stringify({ action_id: X.git.id, idempotency_key: "big", actor: "sre-demo", pad: "x".repeat(2_000_000) }));
  check("2 MB body → 413 PAYLOAD_TOO_LARGE", big.status === 413 && big.json?.error === "PAYLOAD_TOO_LARGE", brief(big));
  const deep = await call("PATCH", `/api/incidents/${X.id}`, undefined, `{"reason":"x","actor":"sre-demo","severity":"SEV-2","pad":${"[".repeat(5000)}${"]".repeat(5000)}}`);
  check("Deeply nested body → 422, not a 500", deep.status === 422, brief(deep));

  section("M3 wrong types → INVALID_FIELD, unknown fields → UNKNOWN_FIELD");
  const runId = await call("POST", "/api/incidents", { run_id: 5 });
  check("POST /api/incidents {run_id: 5} → 422 INVALID_FIELD", runId.status === 422 && runId.json?.error === "INVALID_FIELD", brief(runId));
  const extraAp = await call("POST", `/api/incidents/${X.id}/approvals`, { decision: "approve", action_id: X.git.id, actor: "platform-demo", reason: "x", approved: true });
  check("Approval with an unknown field → 422 UNKNOWN_FIELD", extraAp.status === 422 && extraAp.json?.error === "UNKNOWN_FIELD" && (extraAp.json?.fields ?? []).includes("approved"), brief(extraAp));
  const extraAct = await call("POST", `/api/incidents/${X.id}/actions`, { action_id: X.git.id, idempotency_key: "k", actor: "auto-agent", force: true });
  check("Action with an unknown field (force) → 422 UNKNOWN_FIELD", extraAct.status === 422 && extraAct.json?.error === "UNKNOWN_FIELD", brief(extraAct));
  const extraClose = await call("POST", `/api/incidents/${X.id}/closure`, { actor: "sre-demo", recovery: "x", skip_verification: true });
  check("Closure with an unknown field → 422 UNKNOWN_FIELD", extraClose.status === 422 && extraClose.json?.error === "UNKNOWN_FIELD", brief(extraClose));
  const extraSet = await call("PUT", "/api/settings", { kill_switch: false, actor: "sre-demo", reason: "x", autonomy_override: "L3" });
  check("Settings with an unknown field → 422 UNKNOWN_FIELD", extraSet.status === 422 && extraSet.json?.error === "UNKNOWN_FIELD", brief(extraSet));
  const budget = await call("POST", `/api/incidents/${X.id}/closure`, { actor: "sre-demo", recovery: "x", budget_consumed: "lots" });
  check("budget_consumed as a string → 422 INVALID_FIELD", budget.status === 422 && budget.json?.error === "INVALID_FIELD", brief(budget));
  const dry = await call("POST", `/api/incidents/${X.id}/actions`, { action_id: X.git.id, idempotency_key: "k", actor: "auto-agent", dry_run: "yes" });
  check("dry_run as a string → 422 INVALID_FIELD", dry.status === 422 && dry.json?.error === "INVALID_FIELD", brief(dry));

  section("M4 trajectory of an unknown run");
  const traj = await call("GET", `/api/incidents/${X.id}/trajectory?run=AGR-nope`);
  check("?run=AGR-nope → 404 RUN_NOT_FOUND", traj.status === 404 && traj.json?.error === "RUN_NOT_FOUND", brief(traj));

  section("M5 observation windows and unknown services");
  const runOf = (await call("GET", `/api/incidents/${X.id}`)).json?.incident?.runId;
  const all = await call("GET", `/api/observations?kind=requests&run=${runOf}&limit=1000`);
  const ts: number[] = (all.json?.items ?? []).map((r: any) => r.tsMs).sort((a: number, b: number) => a - b);
  const lo = ts[Math.floor(ts.length / 4)], hi = ts[Math.floor(ts.length / 2)];
  const win = await call("GET", `/api/observations?kind=requests&run=${runOf}&from=${lo}&to=${new Date(hi).toISOString()}&limit=1000`);
  const items: any[] = win.json?.items ?? [];
  check("from (ms) / to (ISO) → only requests inside the window",
    win.status === 200 && items.length > 0 && items.every((r) => r.tsMs >= lo && r.tsMs <= hi) && win.json?.total < all.json?.total, `${win.json?.total} of ${all.json?.total} in [${lo}, ${hi}]`);
  const badFrom = await call("GET", `/api/observations?kind=requests&from=yesterday`);
  check("from=yesterday → 422 INVALID_FIELD", badFrom.status === 422 && badFrom.json?.field === "from", brief(badFrom));
  const svc = await call("GET", "/api/incidents?service=no-such-service");
  check("GET /api/incidents?service=no-such-service → 404 SERVICE_NOT_FOUND", svc.status === 404 && svc.json?.error === "SERVICE_NOT_FOUND", brief(svc));
  const okSvc = await call("GET", "/api/incidents?service=payments-api");
  check("…a known service still lists (200)", okSvc.status === 200, brief(okSvc));

  section("M6 human checkpoints need a rationale");
  const noReason = await call("POST", `/api/incidents/${X.id}/approvals`, { decision: "approve", action_id: X.git.id, actor: "platform-demo" });
  check("Approve without a reason → 422 FIELD_REQUIRED (reason), nothing approved", noReason.status === 422 && noReason.json?.error === "FIELD_REQUIRED" && noReason.json?.field === "reason", brief(noReason));
  const rejectNoReason = await call("POST", `/api/incidents/${X.id}/approvals`, { decision: "reject", action_id: X.git.id, actor: "platform-demo" });
  check("Reject without a reason → 422 FIELD_REQUIRED", rejectNoReason.status === 422 && rejectNoReason.json?.error === "FIELD_REQUIRED", brief(rejectNoReason));
  const setNoReason = await call("PUT", "/api/settings", { autonomy: "L2", actor: "sre-demo" });
  check("Settings change without a reason → 422 FIELD_REQUIRED", setNoReason.status === 422 && setNoReason.json?.error === "FIELD_REQUIRED", brief(setNoReason));

  section("Scenario catalog: a catalog entry that cannot be replayed is not \"not found\"");
  const cat = (await call("GET", "/api/scenarios")).json;
  const nr = (cat?.scenarios ?? []).find((x: any) => x.replayable === false);
  if (nr) {
    const play = await call("POST", `/api/scenarios/${encodeURIComponent(nr.id)}/play`, { actor: "sre-demo" });
    check(`POST /api/scenarios/${nr.id}/play → 422 NOT_REPLAYABLE with the catalog reason`,
      play.status === 422 && play.json?.error === "NOT_REPLAYABLE" && play.json?.detail === nr.reason && play.json?.scenarioId === nr.id, brief(play));
    const viaInc = await call("POST", "/api/incidents", { scenario_id: nr.id, actor: "sre-demo" });
    check(`POST /api/incidents {scenario_id: ${nr.id}} → 422 NOT_REPLAYABLE`, viaInc.status === 422 && viaInc.json?.error === "NOT_REPLAYABLE", brief(viaInc));
  } else {
    console.log("SKIP  no non-replayable catalog entry in GET /api/scenarios");
  }
  const unknownSc = await call("POST", "/api/scenarios/NO-SUCH-SCENARIO/play", { actor: "sre-demo" });
  check("Unknown scenario id → still 404 SCENARIO_NOT_FOUND", unknownSc.status === 404 && unknownSc.json?.error === "SCENARIO_NOT_FOUND", brief(unknownSc));
  const unknownInc = await call("POST", "/api/incidents", { scenario_id: "NO-SUCH-SCENARIO", actor: "sre-demo" });
  check("…and via POST /api/incidents → 404 SCENARIO_NOT_FOUND", unknownInc.status === 404 && unknownInc.json?.error === "SCENARIO_NOT_FOUND", brief(unknownInc));

  section("M7 one meaning per error code");
  const mismatch = await call("POST", `/api/incidents/${X.id}/actions`, { action_id: X.git.id, idempotency_key: "m7", actor: "auto-agent", action: "restart" });
  check('"action" not matching the action → 422 ACTION_FIELD_MISMATCH (ACTION_MISMATCH stays the 409 state conflict)',
    mismatch.status === 422 && mismatch.json?.error === "ACTION_FIELD_MISMATCH", brief(mismatch));
}

main().then(
  () => {
    console.log(`\n${failures === 0 ? "ALL API SECURITY CHECKS PASSED" : `${failures} API SECURITY CHECK(S) FAILED`}`);
    process.exit(failures === 0 ? 0 : 1);
  },
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
