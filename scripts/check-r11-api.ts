// R11 through the real API (default http://localhost:3000):
//   1. Revert conflict: a fresh RC run (later commit in the same YAML block). The plan proposes the plain Git revert;
//      approved and executed, the conflict-aware saga's revert_conflict_check finds the conflict → 409 REVERT_CONFLICT,
//      nothing opened, evidence recorded, incident ESCALATED with the forward-fix proposed. Resume → re-plan: the plan
//      carries the forward-fix (approval required); approved and executed → forward-fix PR (only the causing field) →
//      CI → sync, the later change kept.
//   2. Silent-regression prediction: the incident gate includes the silent_regression guard. Scenario A's live patch
//      (Argo CD, self-heal off, auto-sync) and SR's (Flux, 10 min) are held with the prediction in the guard trace,
//      also at L3 (settings restored to what they were).
// The variant fixtures (RC, SR) are not in the replay catalogue, so their runs are inserted with the same store call
// POST /api/scenarios/{id}/play makes; everything after that goes through the HTTP API.
// Run: env -u NODE_ENV pnpm exec tsx scripts/check-r11-api.ts

import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { loadScenarioFile, type ScenarioData } from "../packages/adapters/src/fixtures/loadScenario";
import { createDb } from "../packages/adapters/src/db/client";
import { PgScenarioStore } from "../packages/adapters/src/db/stores";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const root = resolve(import.meta.dirname, "..");
if (!process.env.DATABASE_URL && existsSync(resolve(root, ".env"))) process.loadEnvFile(resolve(root, ".env"));
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://ops:ops@localhost:5433/chabagan";
const variant = (id: string) => resolve(root, `fixtures/advanced/variants/scenario-${id}.compact.json`);

let failures = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
  if (!cond) failures++;
};
const section = (t: string) => console.log(`\n== ${t} ==`);

/* eslint-disable @typescript-eslint/no-explicit-any */
async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${BASE}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text };
}
const brief = (r: { status: number; json: any; text: string }) => `${r.status} ${r.json?.error ?? ""} ${(r.json?.message ?? r.text).toString().slice(0, 300)}`;

/** The same store call playScenario makes; returns the incident the API ensures for the run. */
async function replayVariant(sql: ReturnType<typeof createDb>, data: ScenarioData) {
  const run = await new PgScenarioStore(sql).createRun({
    scenarioId: data.id,
    title: data.title,
    description: data.description,
    seed: null,
    windowStartMs: data.windowStartMs,
    windowEndMs: data.windowEndMs,
    evaluationMs: data.evaluationMs,
    context: data.context,
    requests: data.requests,
    metrics: data.metrics,
    logs: data.logs,
    spans: data.spans,
    revisions: data.revisions,
  });
  const r = await call("POST", "/api/incidents", { run_id: run.id });
  return { runId: run.id, r, id: r.json?.incident?.id as string };
}

async function revertConflict(sql: ReturnType<typeof createDb>) {
  section("Revert conflict (RC) → not forced, forward-fix proposed for approval");
  const RC = loadScenarioFile(variant("RC"));
  const cause = RC.revisions.find((r) => /connectionPool/.test(r.field) && Number(r.currentValue) < Number(r.previousValue))!;
  const later = RC.revisions.find((r) => r.path === cause.path && r.commitSha !== cause.commitSha && r.committedAtMs > cause.committedAtMs)!;
  const sibling = RC.revisions.find((r) => r.commitSha === cause.commitSha && r.id !== cause.id)!;
  const { r, id } = await replayVariant(sql, RC);
  check(`POST /api/incidents {run_id} for a fresh RC run → ${id}`, (r.status === 201 || r.status === 200) && !!id, brief(r));
  const d0 = (await call("GET", `/api/incidents/${id}`)).json;
  check(`attributed to ${cause.commitSha} ${cause.field.split(".").pop()}`, d0?.incident?.attributedCause?.field === cause.field && d0?.incident?.attributedCause?.changeEvent === cause.commitSha, JSON.stringify(d0?.incident?.attributedCause));
  const revert = d0?.plan?.actions?.find((a: any) => a.channel === "git_pr");
  check("plan proposes the plain Git revert first", !!revert && revert.args?.revert_of === cause.commitSha && revert.args?.forward_fix_of === undefined, `${revert?.id} ${revert?.title}`);
  if (!revert) return;

  const dry = await call("POST", `/api/incidents/${id}/actions`, { action_id: revert.id, actor: "platform-demo", idempotency_key: `r11-dry-${id}`, dry_run: true });
  check("dry_run of the revert: 'Would NOT open the revert PR', with the conflict evidence", dry.status === 200 && /Would NOT open the revert PR/.test(dry.json?.preview?.note ?? "") && dry.json?.revertConflict?.conflicts?.length > 0, dry.json?.preview?.note);

  const ap = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: revert.id, actor: "platform-demo", reason: "check-r11-api: revert the pool hotfix through Git" });
  check("platform-engineer approves the revert → EXECUTING", ap.status === 200 && ap.json?.incident?.status === "EXECUTING", brief(ap));

  const ex = await call("POST", `/api/incidents/${id}/actions`, { action_id: revert.id, actor: "platform-demo", idempotency_key: `r11-revert-${id}` });
  const ev = ex.json?.revertConflict;
  const c0 = ev?.conflicts?.find((c: any) => c.laterCommitSha === later.commitSha);
  check("execute → 409 REVERT_CONFLICT, revert not forced", ex.status === 409 && ex.json?.error === "REVERT_CONFLICT", brief(ex));
  check(`evidence names the conflicting commit ${later.commitSha}, its field and values`, !!c0 && c0.laterField === later.field && c0.laterFrom === later.previousValue && c0.laterTo === later.currentValue && /CONFLICT \(content\)/.test(ev?.gitDryRun ?? ""), JSON.stringify(c0));
  check("forward-fix proposed: only the causing field, keeps the later change, needs a platform-engineer", ex.json?.forwardFix?.requiresApproval === true && ex.json?.forwardFix?.approverRole === "platform-engineer" && ex.json?.forwardFix?.patch?.changes?.length === 1 && ex.json.forwardFix.patch.changes[0].field === cause.field && ex.json.forwardFix.patch.preserved.some((p: any) => p.field === later.field), ex.json?.forwardFix?.title);
  check("saga ran safety_check → revert_conflict_check only", ex.json?.saga?.log?.map((l: any) => l.step).join(",") === "safety_check,revert_conflict_check", ex.json?.saga?.log?.map((l: any) => `${l.step}:${l.ok}`).join(" → "));
  check("incident EXECUTING → ESCALATED (cannot proceed as approved)", ex.json?.currentStatus === "ESCALATED" && ex.json?.escalated === true, `${ex.json?.previousStatus} → ${ex.json?.currentStatus}`);

  const d1 = (await call("GET", `/api/incidents/${id}`)).json;
  const refused = d1?.history?.find((h: any) => h.type === "action_refused" && h.payload?.code === "REVERT_CONFLICT");
  check("history: action_refused REVERT_CONFLICT with revertConflict + forwardFix + saga", !!refused?.payload?.revertConflict && !!refused?.payload?.forwardFix && Array.isArray(refused?.payload?.saga), refused?.payload?.reason);
  check("history: incident_escalated carrying the code", d1?.history?.some((h: any) => h.type === "incident_escalated" && h.payload?.code === "REVERT_CONFLICT"));
  check("no pull request was opened", (d1?.remediation?.pullRequests ?? []).length === 0);

  const res = await call("PATCH", `/api/incidents/${id}`, { status: "PLANNING", actor: "sre-demo", reason: "check-r11-api: take the forward-fix" });
  check("sre resumes → PLANNING", res.status === 200 && res.json?.incident?.status === "PLANNING", brief(res));
  const rp = await call("POST", `/api/incidents/${id}/plans`, { actor: "sre-demo", reason: "re-plan after the revert conflict" });
  const ff = rp.json?.plan?.actions?.find((a: any) => a.channel === "git_pr");
  check("re-plan: the forward-fix replaces the revert (forward_fix_of, base = later commit)", rp.status === 201 && ff?.args?.forward_fix_of === cause.commitSha && ff?.args?.base === later.commitSha && !rp.json.plan.actions.some((a: any) => a.args?.revert_of === cause.commitSha && a.channel === "git_pr"), `${ff?.id} ${ff?.title}`);
  if (!ff) return;
  const d2 = (await call("GET", `/api/incidents/${id}`)).json;
  const g = d2?.plan?.gates?.find((x: any) => x.actionId === ff.id);
  check("forward-fix gate: requires approval by a platform-engineer (never autonomous)", g?.decision?.outcome === "requires_approval" && g?.approverRole === "platform-engineer", g?.decision?.summary?.slice(0, 200));

  const ap2 = await call("POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: ff.id, actor: "platform-demo", reason: "check-r11-api: forward-fix of only the causing field" });
  check("platform-engineer approves the forward-fix → EXECUTING", ap2.status === 200 && ap2.json?.incident?.status === "EXECUTING", brief(ap2));
  const ex2 = await call("POST", `/api/incidents/${id}/actions`, { action_id: ff.id, actor: "platform-demo", idempotency_key: `r11-ff-${id}` });
  const pr = ex2.json?.pullRequest;
  check("execute → 201, forward-fix PR on HEAD with only the causing field", ex2.status === 201 && pr?.kind === "forward_fix" && pr?.diff?.length === 1 && pr.diff[0].field === cause.field && pr.diff[0].to === cause.previousValue, `${brief(ex2)} PR #${pr?.number} ${pr?.branch} ${JSON.stringify(pr?.diff)}`);
  check("conflict-aware saga ran to the end", ex2.json?.saga?.log?.map((l: any) => l.step).join(",") === (ex2.json?.queued ? "safety_check,revert_conflict_check,open_pr" : "safety_check,revert_conflict_check,open_pr,human_approval_and_ci,sync_confirmed,verify"), ex2.json?.saga?.log?.map((l: any) => `${l.step}:${l.ok}`).join(" → "));
  if (!ex2.json?.queued) {
    const d3 = (await call("GET", `/api/incidents/${id}`)).json;
    const val = (f: string) => d3?.remediation?.cluster?.find((o: any) => o.field === f)?.value;
    check(`cluster: ${cause.field.split(".").pop()} restored to ${cause.previousValue}; ${later.field.split(".").pop()} kept at ${later.currentValue}; ${sibling.field.split(".").pop()} left ${sibling.currentValue}`,
      val(cause.field) === cause.previousValue && val(later.field) === later.currentValue && val(sibling.field) === sibling.currentValue,
      `${val(cause.field)} / ${val(later.field)} / ${val(sibling.field)} · status ${d3?.incident?.status}`);
  }
}

async function silentRegression(sql: ReturnType<typeof createDb>) {
  section("Silent-regression prediction in the incident gate");
  const settings0 = (await call("GET", "/api/settings")).json;
  const a = await call("POST", "/api/incidents", { scenario_id: "A", actor: "sre-demo" });
  const aId = a.json?.incident?.id;
  const holdOf = (d: any) => {
    const live = d?.plan?.actions?.find((x: any) => x.channel === "live_cluster");
    const g = d?.plan?.gates?.find((x: any) => x.actionId === live?.id);
    return { live, g, sr: g?.decision?.trace?.find((t: any) => t.guardId === "silent_regression") };
  };
  const dA = (await call("GET", `/api/incidents/${aId}`)).json;
  const A = holdOf(dA);
  check(`[A ${aId}] gate trace has 9 guards, silent_regression right after sync_window`, A.g?.decision?.trace?.map((t: any) => t.guardId).join(",") === "human_recency,emergency,self_heal,sync_window,silent_regression,idempotency,blast_radius,autonomy,approval", A.g?.decision?.trace?.map((t: any) => `${t.guardId}:${t.outcome}`).join(" → "));
  check("[A] live patch held: Argo CD self-heal off, the next auto-sync re-applies Git's value (may_regress)", A.sr?.outcome === "hold" && A.sr?.facts?.risk === "may_regress" && /Silent regression predicted/.test(A.sr?.reason ?? ""), A.sr?.reason?.slice(0, 260));
  const gitGate = dA?.plan?.gates?.find((x: any) => dA.plan.actions.find((y: any) => y.id === x.actionId)?.channel === "git_pr");
  check("[A] the Git revert passes silent_regression (the fix goes through Git)", gitGate?.decision?.trace?.find((t: any) => t.guardId === "silent_regression")?.outcome === "pass");

  let sr: { id: string } | null = null;
  if (existsSync(variant("SR"))) {
    const SR = loadScenarioFile(variant("SR"));
    const { id } = await replayVariant(sql, SR);
    sr = { id };
    const S = holdOf((await call("GET", `/api/incidents/${id}`)).json);
    if (S.live) {
      check(`[SR ${id}] Flux live patch held: will_regress at the next reconcile, time in the facts`, S.sr?.outcome === "hold" && S.sr?.facts?.risk === "will_regress" && !!S.sr?.facts?.predictedAt && /Flux/.test(S.sr?.reason ?? ""), `${S.sr?.reason?.slice(0, 260)} · ${JSON.stringify(S.sr?.facts)}`);
    } else {
      console.log(`      [SR ${id}] plan has no live patch (the live fix already holds the previous value); nothing to gate`);
    }
  }

  // At L3 an allowlisted live patch would otherwise run on its own: the prediction holds it.
  const raise = await call("PUT", "/api/settings", { autonomy: "L3", actor: "manager-demo", reason: "check-r11-api: L3 to show the prediction holds a live patch" });
  check("manager raises autonomy to L3", raise.status === 200, brief(raise));
  try {
    const A3 = holdOf((await call("GET", `/api/incidents/${aId}`)).json);
    check("[A @L3] live patch still requires approval, held by silent_regression", A3.g?.decision?.outcome === "requires_approval" && (A3.g?.decision?.heldBy ?? []).includes("silent_regression"), `${A3.g?.decision?.outcome} heldBy=${(A3.g?.decision?.heldBy ?? []).join(",")}`);
  } finally {
    const back = await call("PUT", "/api/settings", { autonomy: settings0?.autonomy ?? "L2", kill_switch: settings0?.killSwitch ?? false, actor: "manager-demo", reason: "check-r11-api: restore settings" });
    check(`settings restored (${settings0?.autonomy ?? "L2"}, kill switch ${settings0?.killSwitch ?? false})`, back.status === 200, brief(back));
  }
  return sr;
}

async function main() {
  if (!existsSync(variant("RC"))) {
    console.error(`missing ${variant("RC")}: run \`pnpm fixtures:variants\` first`);
    process.exit(1);
  }
  const live = await call("GET", "/api/livez");
  check(`GET /api/livez (${BASE})`, live.status === 200, brief(live));
  const sql = createDb(DATABASE_URL);
  try {
    await revertConflict(sql);
    await silentRegression(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
  console.log(`\n${failures === 0 ? "ALL R11 API CHECKS PASSED" : `${failures} R11 API CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
