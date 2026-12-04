// HTTP checks for the incident API against a running server (default http://localhost:3000).
// Run: env -u NODE_ENV pnpm exec tsx scripts/check-api.ts   [BASE_URL=http://localhost:8088 to go through nginx]
// Expected values come from the scenario A fixture, not from hard-coded ids.

import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { loadScenarioFile } from "../packages/adapters/src/fixtures/loadScenario";
import { createDb } from "../packages/adapters/src/db/client";
import { digestOf } from "../packages/core/src/remediation/types";
import { sessionClient } from "./lib/session";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const root = resolve(import.meta.dirname, "..");
const A = loadScenarioFile(resolve(root, "fixtures/scenario-A.compact.json"));
if (!process.env.DATABASE_URL && existsSync(resolve(root, ".env"))) process.loadEnvFile(resolve(root, ".env"));
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://ops:ops@localhost:5433/chabagan";

// The change the platform should blame: the maxConnections revision in the fixture.
const cause = A.revisions.find((r) => r.field.endsWith("maxConnections"))!;
const related = A.revisions.filter((r) => r.commitSha === cause.commitSha && r.id !== cause.id);
const authorLocal = cause.author.split("@")[0].split(".")[0]; // "farhana"

let failures = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
  if (!cond) failures++;
};
const section = (t: string) => console.log(`\n== ${t} ==`);

/* eslint-disable @typescript-eslint/no-explicit-any */
// Signed in: the engineer by default, the admin for approvals (scripts/lib/session.ts translates the legacy actors).
const client = sessionClient(BASE);
const call = client.call;
const ENGINEER_ID = process.env.DEMO_ENGINEER_USER ?? "engineer";
const ADMIN_ID = process.env.DEMO_ADMIN_USER ?? "admin";
const stable = (v: unknown): string =>
  v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(stable).join(",")}]` : `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(",")}}`;
const brief = (r: { status: number; json: any; text: string }) =>
  `${r.status} ${r.json?.error ?? ""} ${(r.json?.message ?? r.text).toString().slice(0, 260)}`;

async function main() {
  section(`Health (${BASE})`);
  const live = await call("GET", "/api/livez");
  check("GET /api/livez → 200", live.status === 200, brief(live));
  const ready = await call("GET", "/api/readyz");
  check("GET /api/readyz → 200 with the DB reachable", ready.status === 200 && ready.json?.checks?.database?.ok === true, `${ready.json?.status}; degraded: ${(ready.json?.degraded ?? []).join("; ")}`);

  section("Sign-in: every API route needs a session");
  for (const [m, pth] of [["GET", "/api/incidents"], ["GET", "/api/settings"], ["POST", "/api/scenarios/A/play"], ["GET", "/api/health"]] as const) {
    const anon = await call(m, pth, m === "POST" ? {} : undefined, { as: "anon" });
    check(`${m} ${pth} signed out → 401 UNAUTHENTICATED`, anon.status === 401 && anon.json?.error === "UNAUTHENTICATED", brief(anon));
  }
  const me = await call("GET", "/api/auth/me");
  check("GET /api/auth/me → the signed-in engineer", me.status === 200 && me.json?.user?.id === ENGINEER_ID && me.json?.user?.role === "engineer", brief(me));

  // Known starting point: L2, kill switch off (restored at the end).
  const before = await call("GET", "/api/settings");
  const agentSettings = await call("PUT", "/api/settings", { autonomy: "L3", actor: "auto-agent", reason: "raise myself" });
  check("Agent cannot change autonomy (403)", agentSettings.status === 403, brief(agentSettings));
  const set = await call("PUT", "/api/settings", { autonomy: "L2", kill_switch: false, actor: "sre-demo", reason: "check-api baseline" });
  check("Human sets autonomy L2, kill switch off", set.status === 200 && set.json.effectiveAutonomy === "L2", brief(set));

  section("Scenario A → incident");
  const play = await call("POST", "/api/scenarios/A/play", { actor: "sre-demo" });
  check("POST /api/scenarios/A/play → 201", play.status === 201, brief(play));
  const runId: string = play.json?.run?.id;
  const listed = await call("GET", `/api/incidents?run=${encodeURIComponent(runId)}`);
  const inc = listed.json?.incidents?.[0];
  check("GET /api/incidents?run= ensures exactly one incident for the run", listed.status === 200 && listed.json.count === 1 && !!inc, brief(listed));
  const again = await call("POST", "/api/incidents", { run_id: runId });
  check("Ensuring again is idempotent (same incident, created=false)", again.status === 200 && again.json.created === false && again.json.incident?.id === inc?.id, brief(again));
  const id: string = inc.id;
  check("Incident id looks like INC-nnn", /^INC-\d{3,}$/.test(id), id);
  const c = inc.attributedCause;
  check(
    `Attributed to ${cause.objectKind}/${cause.objectName} ${cause.field.split(".").pop()} ${cause.previousValue}→${cause.currentValue} @ ${cause.commitSha}`,
    !!c && c.objectKind === cause.objectKind && c.objectName === cause.objectName && c.field === cause.field &&
      c.previousValue === cause.previousValue && c.currentValue === cause.currentValue && c.changeEvent === cause.commitSha,
    JSON.stringify(c),
  );
  check("Severity SEV-1 with a reason from the burn rate", inc.severity === "SEV-1" && /burn/i.test(inc.severityReason ?? ""), inc.severityReason);
  check("Drove detect → attributing → attributed → planning", inc.status === "PLANNING", inc.status);

  const d0 = await call("GET", `/api/incidents/${id}`);
  const plan = d0.json?.plan;
  const gitAction = plan?.actions?.find((a: any) => a.channel === "git_pr");
  const liveAction = plan?.actions?.find((a: any) => a.channel === "live_cluster");
  check("GET /api/incidents/{id}: plan with a Git revert first, never a restart of payments-api", !!gitAction && plan.actions[0].id === gitAction.id && !plan.actions.some((a: any) => /restart/i.test(a.title)), plan?.actions?.map((a: any) => `${a.id}:${a.level}/${a.channel}`).join(", "));
  const gitGate = plan?.gates?.find((g: any) => g.actionId === gitAction?.id);
  check("Gate trace per action at L2: Git revert held for a platform-engineer (8 guards + per-hour action budget + silent-regression prediction)",
    gitGate?.decision?.outcome === "requires_approval" && gitGate.approverRole === "platform-engineer" && gitGate.decision.trace.length === 10 && gitGate.decision.trace.some((t: any) => t.guardId === "silent_regression"),
    gitGate?.decision?.trace?.map((t: any) => `${t.guardId}:${t.outcome}`).join(" → "));
  check("Evidence: at least one metric series and one trace span",
    d0.json?.evidence?.metrics?.length > 0 && d0.json?.evidence?.spans?.length > 0,
    `${d0.json?.evidence?.metrics?.length} metrics, ${d0.json?.evidence?.logs?.length} logs, ${d0.json?.evidence?.spans?.length} spans`);
  const relatedInDiff = related.every((r) => (d0.json?.attribution?.analysis?.relatedChanges ?? []).some((x: any) => x.field === r.field));
  check("Same-commit related change kept (http1MaxPendingRequests)", relatedInDiff, related.map((r) => r.field).join(", "));

  section("Validation order and the three different 409s");
  const missing = await call("POST", `/api/incidents/${id}/actions`, { action_id: gitAction.id, actor: "auto-agent" });
  check("Missing idempotency_key → 422 naming the field", missing.status === 422 && /idempotency_key/.test(missing.json?.message), brief(missing));
  const unknown = await call("GET", "/api/incidents/INC-999999");
  check("Unknown incident → 404 (no substitution)", unknown.status === 404 && unknown.json?.error === "INCIDENT_NOT_FOUND", brief(unknown));
  const unknownAct = await call("POST", "/api/incidents/INC-999999/actions", { action_id: "ACT-1-1", idempotency_key: "x-1", actor: "auto-agent" });
  check("Action on unknown incident → 404", unknownAct.status === 404, brief(unknownAct));
  const unknownAction = await call("POST", `/api/incidents/${id}/actions`, { action_id: "ACT-9-9", idempotency_key: "x-2", actor: "auto-agent" });
  check("Unknown action id → 404 listing the real ones", unknownAction.status === 404 && unknownAction.json?.error === "ACTION_NOT_FOUND", brief(unknownAction));

  const v0 = d0.json.incident.version;
  const key = `check-api-${runId}`;
  const refused = await call("POST", `/api/incidents/${id}/actions`, {
    plan_id: plan.id,
    action_id: gitAction.id,
    action: "roll_back",
    target: `${cause.objectKind}/${cause.objectName}`,
    actor: "auto-agent",
    idempotency_key: key,
  });
  check(
    `Agent executes without approval → 409 naming the missing approval and the recent human (${authorLocal}…)`,
    refused.status === 409 && ["RECENT_HUMAN_CHANGE", "APPROVAL_REQUIRED"].includes(refused.json?.error) &&
      /approval/i.test(refused.json?.message) && new RegExp(authorLocal, "i").test(refused.json?.message) && refused.json?.approverRole === "platform-engineer",
    brief(refused),
  );
  const d1 = await call("GET", `/api/incidents/${id}`);
  check("…state kept (still PLANNING) and the refusal recorded as action_refused",
    d1.json.incident.status === "PLANNING" && d1.json.history.some((h: any) => h.type === "action_refused" && h.version > v0), `status=${d1.json.incident.status}`);

  const wrong = await call("POST", `/api/incidents/${id}/verification`, { actor: "sre-demo" });
  check("Wrong-status transition (verify while PLANNING) → 409 INVALID_TRANSITION naming PLANNING",
    wrong.status === 409 && wrong.json?.error === "INVALID_TRANSITION" && /PLANNING/.test(`${wrong.json?.message} ${wrong.json?.detail}`), brief(wrong));
  const earlyClose = await call("POST", `/api/incidents/${id}/closure`, { actor: "sre-demo", recovery: "n/a" });
  check("Close while PLANNING → 409 naming the status", earlyClose.status === 409 && /PLANNING/.test(earlyClose.json?.message ?? ""), brief(earlyClose));

  // Kill switch: even an otherwise valid path is refused at L0.
  await call("PUT", "/api/settings", { kill_switch: true, actor: "sre-demo", reason: "check-api kill switch" });
  const killed = await call("POST", `/api/incidents/${id}/actions`, { action_id: liveAction.id, actor: "auto-agent", idempotency_key: `${key}-killed` });
  check("Kill switch on → action refused (L0), state kept", killed.status === 409 && ["KILL_SWITCH", "RECENT_HUMAN_CHANGE", "GUARD_REFUSED"].includes(killed.json?.error) && killed.json?.currentStatus === "PLANNING", brief(killed));
  await call("PUT", "/api/settings", { kill_switch: false, actor: "sre-demo", reason: "check-api kill switch off" });

  section("Human decisions");
  const sev = await call("PATCH", `/api/incidents/${id}`, { severity: "SEV-2", actor: "sre-demo" });
  check("PATCH severity without a reason → 422", sev.status === 422 && sev.json?.error === "REASON_REQUIRED", brief(sev));
  const confirmByAgent = await call("POST", `/api/incidents/${id}/attribution`, { actor: "auto-agent" });
  check("Agent cannot confirm an attribution (403)", confirmByAgent.status === 403, brief(confirmByAgent));
  const confirm = await call("POST", `/api/incidents/${id}/attribution`, {
    object_kind: cause.objectKind,
    object_name: cause.objectName,
    field: cause.field,
    previous_value: cause.previousValue,
    current_value: cause.currentValue,
    change_event: cause.commitSha,
    actor: "sre-demo",
    ruled_out: ["ledger-service pod failure: all replicas Ready, no restarts in window"],
  });
  check("Human confirms the attribution (decision state, separate from processing)", confirm.status === 200 && confirm.json?.incident?.attributionConfirmedBy?.id === ENGINEER_ID, brief(confirm));
  const badObj = await call("POST", `/api/incidents/${id}/attribution`, { object_kind: "DestinationRule", object_name: "ledger-svc", field: cause.field, previous_value: "200", current_value: "20", actor: "sre-demo" });
  check("Unknown mesh object → 404, not substituted", badObj.status === 404 && badObj.json?.error === "MESH_OBJECT_NOT_FOUND", brief(badObj));

  const agentApprove = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: gitAction.id, actor: "auto-agent" });
  check("Agent cannot approve (403)", agentApprove.status === 403, brief(agentApprove));
  const wrongRole = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: gitAction.id, actor: "sre-demo" });
  check("An engineer cannot approve → 403 ADMIN_REQUIRED", wrongRole.status === 403 && wrongRole.json?.error === "ADMIN_REQUIRED", brief(wrongRole));
  const approve = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: gitAction.id, actor: "rakib.hasan@kolapata.example", role: "platform-engineer", note: "revert the hotfix through Git" });
  check("The admin approves the exact action (in the platform-engineer role) → EXECUTING, recorded under the admin's account, bound to the args digest",
    approve.status === 200 && approve.json?.incident?.status === "EXECUTING" && approve.json?.approval?.argsDigest === gitGate.argsDigest && approve.json?.gate?.outcome === "execute" &&
      approve.json?.approval?.approvedBy === ADMIN_ID && approve.json?.approval?.role === "platform-engineer",
    brief(approve) + ` gate=${approve.json?.gate?.outcome}/${approve.json?.gate?.mode}`);

  section("Execute once, replay, close");
  const exec = await call("POST", `/api/incidents/${id}/actions`, { plan_id: plan.id, action_id: gitAction.id, actor: "auto-agent", idempotency_key: key });
  check("Execute the approved action → 201 applied, incident VERIFYING",
    exec.status === 201 && exec.json?.outcome?.status === "applied" && exec.json?.incident?.status === "VERIFYING",
    `${brief(exec)} · ${exec.json?.outcome?.detail?.slice(0, 160)}`);
  check("Git saga ran in order (safety → PR → CI → sync → verify)", exec.json?.saga?.log?.map((l: any) => l.step).join(",") === "safety_check,open_revert_pr,human_approval_and_ci,sync_confirmed,verify", exec.json?.saga?.log?.map((l: any) => `${l.step}:${l.ok}`).join(" → "));
  const replay = await call("POST", `/api/incidents/${id}/actions`, { plan_id: plan.id, action_id: gitAction.id, actor: "auto-agent", idempotency_key: key });
  check("Replay with the same key → 200 with the original outcome",
    replay.status === 200 && replay.json?.replayed === true && stable(replay.json?.outcome) === stable(exec.json?.outcome), brief(replay));
  const reuse = await call("POST", `/api/incidents/${id}/actions`, { action_id: liveAction.id, actor: "auto-agent", idempotency_key: key });
  check("Same key, different action → 409 IDEMPOTENCY_KEY_REUSED", reuse.status === 409 && reuse.json?.error === "IDEMPOTENCY_KEY_REUSED", brief(reuse));

  const d2 = await call("GET", `/api/incidents/${id}`);
  const r2 = d2.json.remediation;
  const changes = r2.clusterChanges.filter((ch: any) => ch.idempotencyKey === `${id}:${key}`);
  const live2 = r2.cluster.find((o: any) => o.objectRef === `${cause.objectKind}/${cause.objectName}` && o.field === cause.field);
  check(`Side effect applied once: one PR, one change per reverted field, ${cause.field.split(".").pop()} back to ${cause.previousValue}`,
    r2.pullRequests.length === 1 && r2.pullRequests[0].status === "synced" && changes.length === 1 + related.length && live2?.value === cause.previousValue,
    `PRs=${r2.pullRequests.length} (${r2.pullRequests[0]?.status}), changes=${changes.length}, live=${live2?.value}`);
  const exe = r2.executions.find((e: any) => e.idempotencyKey === `${id}:${key}`);
  check("Idempotency record DONE with the replay recorded", exe?.state === "done" && exe.replays.length >= 1, `state=${exe?.state} replays=${exe?.replays?.length}`);
  check("History: action_executed once, action_replayed recorded",
    d2.json.history.filter((h: any) => h.type === "action_executed").length === 1 && d2.json.history.some((h: any) => h.type === "action_replayed"));

  const closeEarly = await call("POST", `/api/incidents/${id}/closure`, { actor: "sre-demo", recovery: "reverted" });
  const d3 = await call("GET", `/api/incidents/${id}`);
  check("Closure before verification → 409 VERIFICATION_REQUIRED, refusal recorded, still VERIFYING",
    closeEarly.status === 409 && closeEarly.json?.error === "VERIFICATION_REQUIRED" && d3.json.incident.status === "VERIFYING" && d3.json.history.some((h: any) => h.type === "transition_refused"),
    brief(closeEarly));
  const agentClose = await call("POST", `/api/incidents/${id}/closure`, { actor: "auto-agent" });
  check("Agent cannot close (403)", agentClose.status === 403, brief(agentClose));

  const verify = await call("POST", `/api/incidents/${id}/verification`, { actor: "auto-agent" });
  const v = verify.json?.verification;
  check("Verification: cause removed and symptom resolved recorded separately, recovered",
    verify.status === 200 && v?.causeRemoved === true && v?.symptomResolved === true && v?.recovered === true && verify.json?.incident?.status === "VERIFYING",
    `${brief(verify)} · ${v?.reason}`);
  const close = await call("POST", `/api/incidents/${id}/closure`, { actor: "sre-demo", recovery: `${cause.field.split(".").pop()} restored to ${cause.previousValue} via PR; edge error rate back under objective` });
  const d4 = await call("GET", `/api/incidents/${id}`);
  const resolved = d4.json.history.find((h: any) => h.type === "incident_resolved");
  check("Closure → RESOLVED with recovery and budget consumed recorded",
    close.status === 200 && d4.json.incident.status === "RESOLVED" && typeof resolved?.payload?.budgetConsumedFraction === "number" && resolved.payload.budgetConsumedFraction > 0,
    `${brief(close)} · budget ${resolved?.payload?.budgetConsumedFraction}`);
  const lateReplay = await call("POST", `/api/incidents/${id}/actions`, { plan_id: plan.id, action_id: gitAction.id, actor: "auto-agent", idempotency_key: key });
  check("Replay after RESOLVED → still 200 with the original outcome (idempotency before state)",
    lateReplay.status === 200 && lateReplay.json?.replayed === true && lateReplay.json?.outcome?.status === "applied", brief(lateReplay));

  section("Agent, revisions, metrics");
  const agentRun = await call("POST", `/api/incidents/${id}/agent/run`, { actor: "sre-demo" });
  check("Agent run records a trajectory and never changes incident state",
    agentRun.status === 200 && agentRun.json?.steps > 0 && agentRun.json?.incidentStatusUnchanged === true,
    `${brief(agentRun)} · ${agentRun.json?.status} via ${agentRun.json?.adapter}, ${agentRun.json?.steps} steps`);
  const traj = await call("GET", `/api/incidents/${id}/trajectory?run=${agentRun.json?.agentRunId}`);
  check("Trajectory rebuilt from events, step by step", traj.status === 200 && traj.json?.runs?.[0]?.steps?.length === agentRun.json?.steps && !!traj.json?.runs?.[0]?.finished, `${traj.json?.runs?.[0]?.steps?.length} steps`);

  const revs = await call("GET", `/api/revisions?run=${encodeURIComponent(runId)}&repository=${encodeURIComponent(cause.repository)}&path=${encodeURIComponent(cause.path)}`);
  check("GET /api/revisions for the path → author and message", revs.status === 200 && revs.json.revisions.some((r: any) => r.commitSha === cause.commitSha && r.author === cause.author), brief(revs));
  const noRev = await call("GET", `/api/revisions?run=${encodeURIComponent(runId)}&path=destinationrules/no-such.yaml`);
  check("Unknown revision path → 404", noRev.status === 404, brief(noRev));

  const metrics = await call("GET", "/api/metrics");
  const val = (name: string, labels = "") => Number(new RegExp(`^${name}${labels.replace(/[{}]/g, "\\$&")} (\\S+)$`, "m").exec(metrics.text)?.[1] ?? NaN);
  check("GET /api/metrics: Prometheus text with incidents, actions, agent steps, outbox lag",
    metrics.status === 200 && val("chabagan_incidents", '{status="RESOLVED"}') >= 1 && val("chabagan_actions_total", '{result="replayed"}') >= 1 &&
      val("chabagan_agent_steps_total") >= 1 && Number.isFinite(val("chabagan_outbox_lag_seconds")),
    `resolved=${val("chabagan_incidents", '{status="RESOLVED"}')} executed=${val("chabagan_actions_total", '{result="executed"}')} replayed=${val("chabagan_actions_total", '{result="replayed"}')} agent_steps=${val("chabagan_agent_steps_total")} outbox_lag=${val("chabagan_outbox_lag_seconds")}`);

  const hb = (await call("GET", "/api/readyz")).json?.checks?.worker;
  if (hb?.ok) {
    const n = (await call("GET", `/api/incidents/${id}`)).json?.notifications?.length ?? 0;
    check("Worker running: notifications delivered from the outbox", n > 0, `${n} notifications for ${id}`);
  } else {
    console.log("SKIP  outbox delivery: no live worker heartbeat (start it with: pnpm worker)");
  }

  await lifecycleReturnPaths();
  await correctionsAndLeaseRecovery();
  await selfHealRevertCounted();
  await replanAfterRevertLanded();

  // Restore the operator's settings.
  if (before.json?.autonomy) {
    await call("PUT", "/api/settings", { autonomy: before.json.autonomy, kill_switch: before.json.killSwitch, actor: "sre-demo", reason: "check-api: restore settings" });
  }
}

/** A fresh scenario A replay → its own incident (PLANNING at L2), so these checks never depend on older DB state. */
async function fresh(label: string): Promise<{ id: string; planId: string; gitActionId: string }> {
  const r = await call("POST", "/api/incidents", { scenario_id: "A", actor: "sre-demo" });
  const id: string = r.json?.incident?.id;
  check(`[${label}] POST /api/incidents {scenario_id: A} → new incident in PLANNING`, r.status === 201 && r.json?.created === true && r.json?.incident?.status === "PLANNING", `${brief(r)} ${id}`);
  const d = await call("GET", `/api/incidents/${id}`);
  const plan = d.json?.plan;
  return { id, planId: plan?.id, gitActionId: plan?.actions?.find((a: any) => a.channel === "git_pr")?.id };
}

/** Section 9 return paths: decline after attribution, escalate (incl. from AWAITING_APPROVAL), re-plan, core role check. */
async function lifecycleReturnPaths() {
  section("Decline / request review after attribution → NEEDS_REVIEW");
  {
    const { id } = await fresh("decline");
    const byAgent = await call("POST", `/api/incidents/${id}/attribution`, { decision: "decline", actor: "auto-agent", reason: "not sure" });
    check("Agent cannot decline a claimed cause (403), state kept", byAgent.status === 403 && byAgent.json?.currentStatus !== "NEEDS_REVIEW", brief(byAgent));
    const noReason = await call("POST", `/api/incidents/${id}/attribution`, { decision: "decline", actor: "sre-demo" });
    check("Decline without a reason → 422 REASON_REQUIRED", noReason.status === 422 && noReason.json?.error === "REASON_REQUIRED", brief(noReason));
    const declined = await call("POST", `/api/incidents/${id}/attribution`, { decision: "decline", actor: "sre-demo", reason: "the pool change does not explain the canary errors" });
    check("Human declines the attribution while PLANNING → 200, NEEDS_REVIEW",
      declined.status === 200 && declined.json?.incident?.status === "NEEDS_REVIEW" && declined.json?.recorded?.map((e: any) => e.type).join(",") === "approval_decided,status_changed",
      `${brief(declined)} recorded=${declined.json?.recorded?.map((e: any) => e.type).join(",")}`);
    const d = await call("GET", `/api/incidents/${id}`);
    const rr = d.json?.decisions?.reviewRequests?.[0];
    check("…recorded as a human decision (declined, from PLANNING, reason) and the platform's claim kept as processing",
      rr?.decision === "declined" && rr?.from === "PLANNING" && rr?.by?.id === "sre-demo" && !!d.json?.attribution?.processing?.cause, JSON.stringify(rr));

    // Supply the cause again (NEEDS_REVIEW → ATTRIBUTING → ATTRIBUTED), then ask for review from ATTRIBUTED.
    const reconfirm = await call("POST", `/api/incidents/${id}/attribution`, {
      object_kind: cause.objectKind,
      object_name: cause.objectName,
      field: cause.field,
      previous_value: cause.previousValue,
      current_value: cause.currentValue,
      change_event: cause.commitSha,
      actor: "sre-demo",
      reason: "re-checked: it is the pool",
      ruled_out: ["ledger-service pod failure: all replicas Ready, no restarts in window"],
    });
    check("Reviewer supplies the cause → ATTRIBUTED", reconfirm.status === 200 && reconfirm.json?.incident?.status === "ATTRIBUTED", brief(reconfirm));
    const review = await call("POST", `/api/incidents/${id}/attribution`, { decision: "request_review", actor: "sre-demo", reason: "second opinion before planning" });
    check("request_review from ATTRIBUTED → 200, NEEDS_REVIEW (was 409 before)", review.status === 200 && review.json?.incident?.status === "NEEDS_REVIEW", brief(review));
    const again = await call("POST", `/api/incidents/${id}/attribution`, { decision: "decline", actor: "sre-demo", reason: "again" });
    check("Decline while already NEEDS_REVIEW → 409 INVALID_TRANSITION", again.status === 409 && again.json?.error === "INVALID_TRANSITION", brief(again));
  }

  section("Escalate from PLANNING (UI body and PATCH) → ESCALATED");
  {
    const { id, gitActionId } = await fresh("escalate-planning");
    const esc = await call("POST", `/api/incidents/${id}/approvals`, { decision: "escalate", action_id: gitActionId, actor: "sre-demo", reason: "escalated from the console" });
    check("UI Escalate body {decision: escalate, action_id, actor, reason} from PLANNING → 200 ESCALATED",
      esc.status === 200 && esc.json?.incident?.status === "ESCALATED" && esc.json?.recorded?.some((e: any) => e.type === "incident_escalated"), brief(esc));
    const resume = await call("PATCH", `/api/incidents/${id}`, { status: "PLANNING", actor: "sre-demo", reason: "taking it back" });
    check("PATCH status PLANNING (resume) → PLANNING", resume.status === 200 && resume.json?.incident?.status === "PLANNING", brief(resume));
    const patchAgent = await call("PATCH", `/api/incidents/${id}`, { status: "ESCALATED", actor: "auto-agent", reason: "x" });
    check("PATCH status ESCALATED by the agent → 403", patchAgent.status === 403, brief(patchAgent));
    const patchEsc = await call("PATCH", `/api/incidents/${id}`, { status: "ESCALATED", actor: "sre-demo", reason: "needs the ledger team" });
    check("PATCH status ESCALATED by a human → 200 ESCALATED", patchEsc.status === 200 && patchEsc.json?.incident?.status === "ESCALATED", brief(patchEsc));
    const d = await call("GET", `/api/incidents/${id}`);
    check("Both escalations kept, each with its origin and reason", d.json?.escalations?.length === 2 && d.json.escalations.every((e: any) => e.from === "PLANNING"),
      JSON.stringify(d.json?.escalations?.map((e: any) => `${e.from}:${e.reason}`)));
  }

  section("AWAITING_APPROVAL: core role check, then escalate");
  {
    const { id, gitActionId } = await fresh("awaiting-approval");
    const req = await call("POST", `/api/incidents/${id}/approvals`, { decision: "request", action_id: gitActionId, actor: "auto-agent" });
    check("decision=request raises the approval → AWAITING_APPROVAL naming platform-engineer",
      req.status === 200 && req.json?.incident?.status === "AWAITING_APPROVAL" && req.json?.approverRole === "platform-engineer" && req.json?.incident?.pendingApproval?.actionId === gitActionId, brief(req));
    const wrongRole = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: gitActionId, actor: "sre-demo" });
    check("An engineer's approval is refused → 403 ADMIN_REQUIRED, still AWAITING_APPROVAL",
      wrongRole.status === 403 && wrongRole.json?.error === "ADMIN_REQUIRED" && wrongRole.json?.requiredRole === "admin", brief(wrongRole));
    const agentEsc = await call("POST", `/api/incidents/${id}/approvals`, { decision: "escalate", action_id: gitActionId, actor: "auto-agent", reason: "give up" });
    check("Agent cannot escalate a pending approval → 403 HUMAN_REQUIRED, still AWAITING_APPROVAL",
      agentEsc.status === 403 && agentEsc.json?.error === "HUMAN_REQUIRED" && agentEsc.json?.currentStatus === "AWAITING_APPROVAL", brief(agentEsc));
    const esc = await call("POST", `/api/incidents/${id}/approvals`, { decision: "escalate", action_id: gitActionId, actor: "sre-demo", reason: "escalated from the console" });
    check("UI Escalate body from AWAITING_APPROVAL → 200 ESCALATED (was 409 before)", esc.status === 200 && esc.json?.incident?.status === "ESCALATED" && esc.json?.incident?.pendingApproval === null, brief(esc));
    const d = await call("GET", `/api/incidents/${id}`);
    const ev = d.json?.history?.find((h: any) => h.type === "incident_escalated");
    check("…escalation recorded from AWAITING_APPROVAL with the pending action", d.json?.escalations?.[0]?.from === "AWAITING_APPROVAL" && ev?.payload?.pendingActionId === gitActionId, JSON.stringify(ev?.payload));
  }

  section("Re-plan from PLANNING is the lifecycle plan command");
  {
    const { id, planId } = await fresh("replan");
    const before = await call("GET", `/api/incidents/${id}`);
    const v0 = before.json?.incident?.version;
    const replan = await call("POST", `/api/incidents/${id}/plans`, { actor: "sre-demo", reason: "re-plan against the current state" });
    const newPlanId = replan.json?.plan?.id;
    check("POST /plans while PLANNING → 201 with a new plan version, still PLANNING",
      replan.status === 201 && replan.json?.incident?.status === "PLANNING" && !!newPlanId && newPlanId !== planId, `${brief(replan)} ${planId} → ${newPlanId}`);
    const d = await call("GET", `/api/incidents/${id}`);
    const ev = d.json?.history?.filter((h: any) => h.version > v0 && h.type === "plan_proposed");
    check("…recorded by the plan command: plan_proposed {command: plan, replan: true, replaces}, no status change",
      ev?.length === 1 && ev[0].payload.command === "plan" && ev[0].payload.replan === true && ev[0].payload.replaces === planId &&
        !d.json.history.some((h: any) => h.version > v0 && h.type === "status_changed") && d.json?.plan?.id === newPlanId,
      JSON.stringify(ev?.[0]?.payload && { command: ev[0].payload.command, replan: ev[0].payload.replan, replaces: ev[0].payload.replaces, planId: ev[0].payload.planId }));
  }
}

/** R14 corrections recorded on one incident and reused on the next replay; idempotency lease recovery. */
async function correctionsAndLeaseRecovery() {
  const sql = createDb(DATABASE_URL);
  try {
    section("Operator corrections: recorded with a rationale, reused on a later replay");
    const other = related.find((r) => r.field.endsWith("http1MaxPendingRequests")) ?? related[0];
    const X = await fresh("correction-source");
    try {
      const body = {
        object_kind: other.objectKind,
        object_name: other.objectName,
        field: other.field,
        previous_value: other.previousValue,
        current_value: other.currentValue,
        change_event: other.commitSha,
        actor: "rakib.hasan@kolapata.example",
        role: "platform-engineer",
      };
      const noReason = await call("POST", `/api/incidents/${X.id}/attribution`, body);
      check("Confirming a different cause without a reason → 422 FIELD_REQUIRED (a correction needs a rationale)",
        noReason.status === 422 && noReason.json?.error === "FIELD_REQUIRED" && /reason/.test(noReason.json?.message ?? ""), brief(noReason));
      const corrected = await call("POST", `/api/incidents/${X.id}/attribution`, { ...body, reason: "pending-request overflow is what returns the 503s here" });
      const kinds = (corrected.json?.corrections ?? []).map((c: any) => c.kind).sort().join(",");
      const ac = corrected.json?.corrections?.find((c: any) => c.kind === "attribution_corrected");
      const rj = corrected.json?.corrections?.find((c: any) => c.kind === "candidate_rejected");
      check(`Human confirms ${other.field.split(".").pop()} instead → 200, attribution_corrected + candidate_rejected recorded with person, role and rationale`,
        corrected.status === 200 && kinds === "attribution_corrected,candidate_rejected" && ac?.correctCause?.field === other.field && rj?.rejected?.field === cause.field &&
          ac?.actor?.role === "platform-engineer" && !!ac?.rationale && ac?.match?.mode,
        `${brief(corrected)} corrections=${kinds} mode=${ac?.match?.mode}`);

      const Y = await fresh("correction-reuse");
      const d = await call("GET", `/api/incidents/${Y.id}`);
      const fromX = (d.json?.attribution?.correctionsApplied ?? []).filter((c: any) => c.fromIncident === X.id);
      const ev = d.json?.history?.find((h: any) => h.type === "cause_attributed");
      check(`Later replay ${Y.id} reuses ${X.id}'s corrections: correctionsApplied on cause_attributed, each explained`,
        fromX.length === 2 && fromX.every((c: any) => !!c.explanation) && (ev?.payload?.correctionsApplied ?? []).some((c: any) => c.fromIncident === X.id),
        fromX.map((c: any) => `${c.kind}:${c.effect}`).join(", "));
      check(`…the claimed cause follows the correction (${other.field.split(".").pop()}), and the incident still needs a human to confirm`,
        d.json?.incident?.attributedCause?.field === other.field && d.json?.incident?.attributionConfirmedBy === null, JSON.stringify(d.json?.incident?.attributedCause));
    } finally {
      // Keep later scenario A replays (and the main checks above on the next run) on the rules' own answer.
      const removed = await sql`DELETE FROM operator_corrections WHERE incident_id = ${X.id} RETURNING id`;
      console.log(`      (cleanup: removed ${removed.length} correction(s) recorded by ${X.id})`);
    }

    await failedPreconditionNeverStrands(sql);

    section("Idempotency lease recovery: an expired in_progress reservation is taken over once");
    const Z = await fresh("lease");
    const d0 = await call("GET", `/api/incidents/${Z.id}`);
    const gate = d0.json?.plan?.gates?.find((g: any) => g.actionId === Z.gitActionId);
    const approve = await call("POST", `/api/incidents/${Z.id}/approvals`, { decision: "approve", action_id: Z.gitActionId, actor: "rakib.hasan@kolapata.example", role: "platform-engineer", note: "lease check" });
    check("The admin approves → EXECUTING", approve.status === 200 && approve.json?.incident?.status === "EXECUTING", brief(approve));
    const key = `lease-${Z.id}`;
    const scoped = `${Z.id}:${key}`;
    const argsDigest = digestOf({ incidentId: Z.id, actionId: Z.gitActionId, args: gate?.argsDigest });
    // A reservation left by an executor that died mid-action (same arguments, lease still live for now).
    await sql`
      INSERT INTO idempotency_keys (key, incident_id, action_id, args_digest, status, actor, first_at_ms, lease_until)
      VALUES (${scoped}, ${Z.id}, ${Z.gitActionId}, ${argsDigest}, 'IN_PROGRESS', ${sql.json({ id: "worker-dead", role: "agent", kind: "agent" })}, ${Date.now()}, now() + interval '5 minutes')`;
    const live = await call("POST", `/api/incidents/${Z.id}/actions`, { action_id: Z.gitActionId, actor: "auto-agent", idempotency_key: key });
    check("Live in_progress reservation → 409 IN_PROGRESS (not run twice)", live.status === 409 && live.json?.error === "IN_PROGRESS", brief(live));
    await sql`UPDATE idempotency_keys SET lease_until = now() - interval '1 minute' WHERE key = ${scoped}`;
    const recovered = await call("POST", `/api/incidents/${Z.id}/actions`, { action_id: Z.gitActionId, actor: "auto-agent", idempotency_key: key });
    check("Expired lease → 201, the key taken over and the action run once (leaseRecovered: true), incident VERIFYING",
      recovered.status === 201 && recovered.json?.leaseRecovered === true && recovered.json?.outcome?.status === "applied" && recovered.json?.incident?.status === "VERIFYING",
      `${brief(recovered)} leaseRecovered=${recovered.json?.leaseRecovered}`);
    const again = await call("POST", `/api/incidents/${Z.id}/actions`, { action_id: Z.gitActionId, actor: "auto-agent", idempotency_key: key });
    check("…then the same key replays the recovered outcome (200)", again.status === 200 && again.json?.replayed === true && stable(again.json?.outcome) === stable(recovered.json?.outcome), brief(again));
    const d1 = await call("GET", `/api/incidents/${Z.id}`);
    const exe = d1.json?.remediation?.executions?.find((e: any) => e.idempotencyKey === scoped);
    const executed = d1.json?.history?.filter((h: any) => h.type === "action_executed");
    check("History: one action_executed carrying the lease recovery; the store logs lease_recovered",
      executed?.length === 1 && !!executed[0].payload?.leaseRecovered && exe?.state === "done" && (exe?.replays ?? []).some((r: any) => r.kind === "lease_recovered"),
      `executed=${executed?.length} state=${exe?.state} replays=${(exe?.replays ?? []).map((r: any) => r.kind ?? "replay").join(",")}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** 14B-3: scenario G's live patch is reverted by the self-healing controller → refused, escalated, and counted. */
async function selfHealRevertCounted() {
  section("Self-heal revert (scenario G) → refused, escalated, counted for the SelfHealReverted alert");
  const metricVal = async (name: string) => Number(new RegExp(`^${name} (\\S+)$`, "m").exec((await call("GET", "/api/metrics")).text)?.[1] ?? NaN);
  const before = await metricVal("chabagan_selfheal_reverts_total");
  check("GET /api/metrics exposes chabagan_selfheal_reverts_total", Number.isFinite(before), `before=${before}`);
  const r = await call("POST", "/api/incidents", { scenario_id: "G", actor: "sre-demo" });
  const id: string = r.json?.incident?.id;
  const d = await call("GET", `/api/incidents/${id}`);
  const liveAct = d.json?.plan?.actions?.find((a: any) => a.channel === "live_cluster");
  check(`[self-heal] fresh G incident ${id} with a live-cluster patch in its plan`, r.status === 201 && !!liveAct, `${brief(r)} ${liveAct?.id}`);
  if (!liveAct) return;
  const ex = await call("POST", `/api/incidents/${id}/actions`, { action_id: liveAct.id, actor: "auto-agent", idempotency_key: `selfheal-${id}` });
  check("Live patch on a self-healed object → 409 GUARD_REFUSED by self_heal, naming the controller, escalated",
    ex.status === 409 && ex.json?.blockedBy === "self_heal" && ex.json?.currentStatus === "ESCALATED" && !!ex.json?.selfHealRevert?.controller,
    `${brief(ex)} · ${ex.json?.selfHealRevert?.note}`);
  const h = (await call("GET", `/api/incidents/${id}`)).json?.history?.find((x: any) => x.type === "action_refused" && x.payload?.selfHealRevert);
  check("…action_refused records the revert with the controller's own log evidence", (h?.payload?.selfHealRevert?.revertEvidence ?? []).length > 0, JSON.stringify(h?.payload?.selfHealRevert));
  const after = await metricVal("chabagan_selfheal_reverts_total");
  check("…chabagan_selfheal_reverts_total went up (the SelfHealReverted rule fires on its 10-minute increase)", after >= before + 1, `${before} → ${after}`);
}

/**
 * Section 9: a failed precondition after approval must not strand the incident in EXECUTING. A fresh scenario H
 * replay, its Git revert approved (→ EXECUTING), then someone changes the live object so the plan's `from` value no
 * longer holds. Also: a human can always take an EXECUTING incident over (PATCH ESCALATED, then resume).
 */
async function failedPreconditionNeverStrands(sql: ReturnType<typeof createDb>) {
  section("Failed precondition after approval → ESCALATED, never stuck in EXECUTING (scenario H)");
  const freshH = async (label: string) => {
    const r = await call("POST", "/api/incidents", { scenario_id: "H", actor: "sre-demo" });
    const inc = r.json?.incident;
    check(`[${label}] POST /api/incidents {scenario_id: H} → new incident`, r.status === 201 && r.json?.created === true && ["PLANNING", "AWAITING_APPROVAL"].includes(inc?.status), `${brief(r)} ${inc?.id} ${inc?.status}`);
    const d = await call("GET", `/api/incidents/${inc?.id}`);
    const act = d.json?.plan?.actions?.find((a: any) => a.channel === "git_pr" && a.args?.from !== undefined);
    return { id: inc?.id as string, runId: inc?.runId as string, planId: d.json?.plan?.id as string, act };
  };
  const approveIt = async (id: string, actionId: string) => {
    const ap = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: actionId, actor: "rakib.hasan@kolapata.example", role: "platform-engineer", note: "check-api: precondition" });
    check(`platform-engineer approves ${actionId} → EXECUTING`, ap.status === 200 && ap.json?.incident?.status === "EXECUTING", brief(ap));
  };

  {
    const H = await freshH("precondition");
    check("H plan has a Git revert with a precondition value (args.from)", !!H.act, JSON.stringify(H.act?.args));
    if (H.act) {
      const target = `${H.act.target.kind}/${H.act.target.name}`;
      const field = H.act.target.field;
      // A dry run seeds the simulated cluster for this run; then the world changes under the plan.
      await call("POST", `/api/incidents/${H.id}/actions`, { action_id: H.act.id, actor: "auto-agent", idempotency_key: `dry-${H.id}`, dry_run: true });
      await approveIt(H.id, H.act.id);
      const drift = String(Number(H.act.args.from) + 7);
      const updated = await sql`
        UPDATE sim_cluster_objects SET value = ${drift}, version = version + 1, updated_by = 'check-api:out-of-band', updated_at = now()
        WHERE run_id = ${H.runId} AND object_ref = ${target} AND field = ${field} RETURNING value`;
      check(`Someone changes ${target} ${field.split(".").pop()} to ${drift} on the live cluster`, updated.length === 1, `${updated.length} row(s)`);

      const ex = await call("POST", `/api/incidents/${H.id}/actions`, { plan_id: H.planId, action_id: H.act.id, actor: "auto-agent", idempotency_key: `pre-${H.id}` });
      check("Execute → 409 PRECONDITION_FAILED that says what happened: EXECUTING → ESCALATED, with next steps",
        ex.status === 409 && ex.json?.error === "PRECONDITION_FAILED" && ex.json?.previousStatus === "EXECUTING" && ex.json?.currentStatus === "ESCALATED" &&
          ex.json?.escalated === true && /ESCALATED/.test(ex.json?.detail ?? "") && Array.isArray(ex.json?.nextSteps),
        `${brief(ex)} · ${ex.json?.previousStatus} → ${ex.json?.currentStatus} · ${ex.json?.detail}`);
      const d = await call("GET", `/api/incidents/${H.id}`);
      const refused = d.json?.history?.find((h: any) => h.type === "action_refused" && h.payload?.code === "PRECONDITION_FAILED");
      const esc = d.json?.history?.find((h: any) => h.type === "incident_escalated" && h.payload?.code === "PRECONDITION_FAILED");
      check("…incident is ESCALATED (not EXECUTING); action_refused + incident_escalated from EXECUTING recorded with the reason",
        d.json?.incident?.status === "ESCALATED" && !!refused && !!esc && esc.payload.from === "EXECUTING" && new RegExp(drift).test(esc.payload.reason ?? ""),
        `status=${d.json?.incident?.status} · ${esc?.payload?.reason?.slice(0, 160)}`);
      const again = await call("POST", `/api/incidents/${H.id}/actions`, { plan_id: H.planId, action_id: H.act.id, actor: "auto-agent", idempotency_key: `pre-${H.id}` });
      check("…retrying the same request does not run it (409, incident stays ESCALATED)", again.status === 409 && again.json?.currentStatus === "ESCALATED", brief(again));
      const resume = await call("PATCH", `/api/incidents/${H.id}`, { status: "PLANNING", actor: "sre-demo", reason: "re-plan against the live value" });
      check("Human resumes → PLANNING (escalating reason preserved)", resume.status === 200 && resume.json?.incident?.status === "PLANNING", brief(resume));
    }
  }

  {
    const H = await freshH("stuck-executing");
    if (H.act) {
      await approveIt(H.id, H.act.id);
      const agent = await call("PATCH", `/api/incidents/${H.id}`, { status: "ESCALATED", actor: "auto-agent", reason: "x" });
      check("An incident in EXECUTING: the agent cannot take it over (403)", agent.status === 403, brief(agent));
      const esc = await call("PATCH", `/api/incidents/${H.id}`, { status: "ESCALATED", actor: "sre-demo", reason: "execution stalled; taking it over" });
      check("…a human PATCH status=ESCALATED from EXECUTING → 200 ESCALATED (the way out for an incident left in EXECUTING)", esc.status === 200 && esc.json?.incident?.status === "ESCALATED", brief(esc));
      const resume = await call("PATCH", `/api/incidents/${H.id}`, { status: "PLANNING", actor: "sre-demo", reason: "re-plan" });
      const d = await call("GET", `/api/incidents/${H.id}`);
      check("…then resume → PLANNING, the escalation kept with its origin EXECUTING",
        resume.status === 200 && resume.json?.incident?.status === "PLANNING" && d.json?.escalations?.some((e: any) => e.from === "EXECUTING"), brief(resume));
    }
  }
}

/**
 * Scenario H/M re-plan: the Git revert lands (the cluster now holds the previous value) but the symptom persists. The
 * re-plan must read the live value, not the revision history: no second revert with a stale `from`, the next rung
 * (load shedding, circuit_break) instead, and that step goes through the gate (held for approval at L2).
 */
async function replanAfterRevertLanded() {
  section("Re-plan after the revert landed (scenario H): no repeated revert, next rung = load shedding");
  const r = await call("POST", "/api/incidents", { scenario_id: "H", actor: "sre-demo" });
  const id: string = r.json?.incident?.id;
  const d0 = await call("GET", `/api/incidents/${id}`);
  const plan1 = d0.json?.plan;
  const revert = plan1?.actions?.find((a: any) => a.channel === "git_pr" && a.args?.from !== undefined);
  check(`[replan] fresh H incident ${id} with a Git revert (from ${revert?.args?.from} → ${revert?.args?.to})`, r.status === 201 && !!revert, `${brief(r)} ${JSON.stringify(revert?.args)}`);
  if (!revert) return;
  const ap = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: revert.id, actor: "rakib.hasan@kolapata.example", role: "platform-engineer", note: "check-api: replan" });
  check(`platform-engineer approves ${revert.id} → EXECUTING`, ap.status === 200 && ap.json?.incident?.status === "EXECUTING", brief(ap));
  const ex = await call("POST", `/api/incidents/${id}/actions`, { plan_id: plan1.id, action_id: revert.id, actor: "auto-agent", idempotency_key: `replan-${id}` });
  check("Execute the revert → applied through the Git saga, VERIFYING", ex.status === 201 && ex.json?.outcome?.status === "applied" && ex.json?.incident?.status === "VERIFYING", brief(ex));
  const v = await call("POST", `/api/incidents/${id}/verification`, { actor: "auto-agent" });
  const ver = v.json?.verification;
  check("Verify → cause removed (live value = previous value), symptom persists, not recovered",
    v.status === 200 && ver?.causeRemoved === true && ver?.symptomResolved === false && ver?.recovered === false && ver?.liveValue === revert.args.to,
    `${brief(v)} · live ${ver?.liveValue} · ${ver?.reason} → ${v.json?.incident?.status}`);
  if (v.json?.incident?.status === "ESCALATED") {
    const resume = await call("PATCH", `/api/incidents/${id}`, { status: "PLANNING", actor: "sre-demo", reason: "check-api: re-plan after the revert landed" });
    check("…escalated with the evidence; a human resumes → PLANNING", resume.status === 200 && resume.json?.incident?.status === "PLANNING", brief(resume));
  }
  const pl = await call("POST", `/api/incidents/${id}/plans`, { actor: "sre-demo", reason: "check-api: re-plan against the live value" });
  const plan2 = pl.json?.plan;
  const acts: any[] = plan2?.actions ?? [];
  check("Re-plan → 201, a new plan version", pl.status === 201 && !!plan2?.id && plan2.id !== plan1.id, `${brief(pl)} ${plan2?.id}`);
  check("…does NOT propose the same revert again (no roll_back of the reverted revision, no stale args.from)",
    !acts.some((a) => a.level === "roll_back" || a.args?.revert_of === revert.args.revert_of || a.args?.from === revert.args.from),
    JSON.stringify(acts.map((a) => [a.level, a.channel, a.args])));
  check("…says why: the cluster already holds the previous value", (plan2?.notes ?? []).some((n: string) => /Not proposed: reverting .* again/.test(n) && n.includes(String(revert.args.to))), (plan2?.notes ?? [])[0]);
  const shed = acts.find((a) => a.level === "circuit_break");
  check("…climbs to the next rung: load shedding (circuit_break, mesh runtime), then escalation",
    !!shed && shed.channel === "mesh_runtime" && shed.args?.shed === true && acts.at(-1)?.level === "escalate", JSON.stringify(shed?.args));
  if (!shed) return;
  const dry = await call("POST", `/api/incidents/${id}/actions`, { plan_id: plan2.id, action_id: shed.id, actor: "auto-agent", idempotency_key: `replan-dry-${id}`, dry_run: true });
  const outcome = dry.json?.gate?.outcome;
  check(`Load-shedding step goes through the safety gate: ${outcome}`, dry.status === 200 && ["execute", "requires_approval"].includes(outcome), dry.json?.gate?.summary);
  const run = await call("POST", `/api/incidents/${id}/actions`, { plan_id: plan2.id, action_id: shed.id, actor: "auto-agent", idempotency_key: `replan-shed-${id}` });
  if (outcome === "requires_approval") {
    check("…held: the agent cannot run it without a named approver (409 APPROVAL_REQUIRED), no precondition failure",
      run.status === 409 && run.json?.error === "APPROVAL_REQUIRED", brief(run));
    const ap2 = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: shed.id, actor: "rakib.hasan@kolapata.example", role: "platform-engineer", note: "check-api: shed load" });
    check(`…approved → EXECUTING`, ap2.status === 200 && ap2.json?.incident?.status === "EXECUTING", brief(ap2));
    const run2 = await call("POST", `/api/incidents/${id}/actions`, { plan_id: plan2.id, action_id: shed.id, actor: "auto-agent", idempotency_key: `replan-shed2-${id}` });
    check("…then it executes (applied, VERIFYING), with no precondition failure", run2.status === 201 && run2.json?.outcome?.status === "applied" && run2.json?.incident?.status === "VERIFYING", brief(run2));
  } else {
    check("…allowed: it executes (applied, VERIFYING), with no precondition failure", run.status === 201 && run.json?.outcome?.status === "applied", brief(run));
  }
}

main().then(
  () => {
    console.log(`\n${failures === 0 ? "ALL API CHECKS PASSED" : `${failures} API CHECK(S) FAILED`}`);
    process.exit(failures === 0 ? 0 : 1);
  },
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
