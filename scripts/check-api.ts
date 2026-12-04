// HTTP checks for the incident API against a running server (default http://localhost:3000).
// Run: env -u NODE_ENV pnpm exec tsx scripts/check-api.ts   [BASE_URL=http://localhost:8088 to go through nginx]
// Expected values come from the scenario A fixture, not from hard-coded ids.

import { resolve } from "node:path";
import { loadScenarioFile } from "../packages/adapters/src/fixtures/loadScenario";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const root = resolve(import.meta.dirname, "..");
const A = loadScenarioFile(resolve(root, "fixtures/scenario-A.compact.json"));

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
async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* text body (metrics) */
  }
  return { status: res.status, json, text };
}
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
  check("Gate trace per action at L2: Git revert held for a platform-engineer",
    gitGate?.decision?.outcome === "requires_approval" && gitGate.approverRole === "platform-engineer" && gitGate.decision.trace.length === 8,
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
  check("Human confirms the attribution (decision state, separate from processing)", confirm.status === 200 && confirm.json?.incident?.attributionConfirmedBy?.id === "sre-demo", brief(confirm));
  const badObj = await call("POST", `/api/incidents/${id}/attribution`, { object_kind: "DestinationRule", object_name: "ledger-svc", field: cause.field, previous_value: "200", current_value: "20", actor: "sre-demo" });
  check("Unknown mesh object → 404, not substituted", badObj.status === 404 && badObj.json?.error === "MESH_OBJECT_NOT_FOUND", brief(badObj));

  const agentApprove = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: gitAction.id, actor: "auto-agent" });
  check("Agent cannot approve (403)", agentApprove.status === 403, brief(agentApprove));
  const wrongRole = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: gitAction.id, actor: "sre-demo" });
  check("Approver with the wrong role → 403 naming platform-engineer", wrongRole.status === 403 && /platform-engineer/.test(wrongRole.json?.message ?? ""), brief(wrongRole));
  const approve = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: gitAction.id, actor: "rakib.hasan@kolapata.example", role: "platform-engineer", note: "revert the hotfix through Git" });
  check("platform-engineer approves the exact action → EXECUTING, approval bound to the args digest",
    approve.status === 200 && approve.json?.incident?.status === "EXECUTING" && approve.json?.approval?.argsDigest === gitGate.argsDigest && approve.json?.gate?.outcome === "execute",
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

  // Restore the operator's settings.
  if (before.json?.autonomy) {
    await call("PUT", "/api/settings", { autonomy: before.json.autonomy, kill_switch: before.json.killSwitch, actor: "sre-demo", reason: "check-api: restore settings" });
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
