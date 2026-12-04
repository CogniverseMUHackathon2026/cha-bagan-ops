// Checks the Section 18 variants (fixtures/advanced/variants/):
//   R10 — HTTP/2 pool limits, ambient waypoint, full vs partial outlier ejection: the right mechanism AND the right field.
//   R11 — revert conflict resolved as a field-level forward-fix (approval required), Flux-style silent regression predicted.
// Run: pnpm exec tsx scripts/check-variants.ts [fixturesRoot]
// Every expectation is recomputed from the fixture's own raw records (metrics, rows, revisions, context), never from
// hard-coded ids or outcomes, so a fixture set regenerated with another seed must pass too.

import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { ConfigRevision, PlatformConfig } from "../packages/core/src/index";
import { attribute, factsFromRawContext, normaliseServiceId, type AttributionResult } from "../packages/core/src/attribution/index";
import {
  actionDigest,
  analyseRevert,
  conflictAwareGitSaga,
  guardsWithRegressionPrediction,
  predictSilentRegression,
  revertResolutionAction,
  runSaga,
  type ConflictAwareGitPorts,
  type ProposedAction,
} from "../packages/core/src/remediation/index";
import { DEFAULT_GUARDS, runSafetyChain, safetyPolicyFrom, type GitOpsOwnership } from "../packages/core/src/safety/index";
import { loadScenarioFile, type ScenarioData } from "../packages/adapters/src/fixtures/loadScenario";

const root = resolve(import.meta.dirname, "..");
const fixturesRoot = resolve(process.argv[2] ?? resolve(root, "fixtures"));
const indexPath = resolve(fixturesRoot, "advanced/variants/index.json");
if (!existsSync(indexPath)) {
  console.error(`missing ${indexPath}: run \`pnpm fixtures:variants\` (or pnpm fixtures:advanced) first`);
  process.exit(1);
}
const config = JSON.parse(readFileSync(resolve(root, "config/platform.json"), "utf-8")) as PlatformConfig;
const index = JSON.parse(readFileSync(indexPath, "utf-8"));
const policy = safetyPolicyFrom(config);

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`    ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};

const loaded = new Map<string, ScenarioData>();
const raw = new Map<string, any>(); // eslint-disable-line @typescript-eslint/no-explicit-any
for (const sc of index.scenarios) {
  const p = resolve(fixturesRoot, sc.file);
  loaded.set(sc.id, loadScenarioFile(p));
  raw.set(sc.id, JSON.parse(readFileSync(p, "utf-8")));
}
const get = (id: string) => {
  const s = loaded.get(id);
  if (!s) throw new Error(`variant ${id} missing from ${indexPath}`);
  return s;
};
const attributeOn = (s: ScenarioData): AttributionResult =>
  attribute({
    requests: s.requests,
    metrics: s.metrics,
    logs: s.logs,
    spans: s.spans,
    revisions: s.revisions,
    facts: factsFromRawContext(s.context),
    services: config.services,
    dependencies: config.dependencies,
    safety: config.safety,
    evaluationMs: s.evaluationMs,
  });
const evIdsExist = (s: ScenarioData, a: AttributionResult) =>
  a.evidence.metrics.every((e) => s.metrics.some((m) => m.id === e.id)) &&
  a.evidence.logs.every((e) => s.logs.some((l) => l.id === e.id)) &&
  a.evidence.spans.every((e) => s.spans.some((x) => x.id === e.id)) &&
  a.discriminators.every((d) => d.evidenceIds.every((id) => s.metrics.some((m) => m.id === id) || s.revisions.some((r) => r.id === id) || s.spans.some((x) => x.id === id)));
const causeId = (a: AttributionResult) => (a.cause?.changeEvent.kind === "revision" ? a.cause.changeEvent.revisionId : null);
const fitOf = (a: AttributionResult, id: string) => a.candidates.find((c) => c.revision.id === id);
const last = (f: string) => f.split(".").pop()!;
const effective = (r: ConfigRevision) => r.syncedAtMs ?? r.mergedAtMs ?? r.committedAtMs;
const firstFailure = (s: ScenarioData) => Math.min(...s.requests.filter((r) => r.outcome === "error").map((r) => r.tsMs));
const header = (s: ScenarioData, a: AttributionResult) => {
  console.log(`\n=== ${s.id}: ${s.title}`);
  console.log(`  ${a.kind.toUpperCase()} · ${a.status} · mode ${a.mechanism?.mode ?? "-"} · variant [${a.variant?.labels.join(", ") ?? ""}]`);
  console.log(`  ${a.summary}`);
  for (const c of a.candidates) console.log(`  #${c.rank} [${c.fit}] ${c.revision.objectKind}/${c.revision.objectName} ${c.revision.field}: ${c.fitReason}`);
  for (const d of a.discriminators) console.log(`  discriminator: ${d.name}: ${d.observed}`);
  for (const n of a.mechanismNotes) console.log(`  note: ${n}`);
};
/** Envoy breaker gauge → Istio field (the mapping is the Envoy/Istio contract, not a fixture outcome). */
const BREAKER_FIELD: Record<string, string> = { rq: "http2MaxRequests", rq_pending: "http1MaxPendingRequests", cx: "maxConnections", rq_retry: "maxRetries" };
const openBreaker = (s: ScenarioData) => {
  const open = s.metrics
    .map((m) => ({ m, t: /circuit_breakers_default_(rq_pending|rq_retry|rq|cx)_open$/.exec(m.name)?.[1] }))
    .filter((x) => x.t && x.m.value > 0);
  return open.find((x) => x.t === "rq") ?? open.find((x) => x.t === "rq_pending") ?? open[0];
};

// ---------------- H2: HTTP/2 pool limit ----------------
{
  const s = get("H2");
  const a = attributeOn(s);
  header(s, a);
  const ob = openBreaker(s);
  const field = ob ? BREAKER_FIELD[ob.t!] : "";
  const expected = s.revisions.find((r) => r.objectKind === "DestinationRule" && last(r.field) === field);
  const rqActive = s.metrics.find((m) => m.name === "upstream_rq_active");
  const h2 = s.metrics.some((m) => /upstream_cx_http2_total$/.test(m.name) && m.value > 0) && !s.metrics.some((m) => /upstream_cx_http1_total$/.test(m.name) && m.value > 0);
  check(`raw telemetry: HTTP/2 upstream and the open breaker is ${ob?.m.name} → ${field}`, h2 && !!expected && field === "http2MaxRequests");
  check(`upstream_rq_active (${rqActive?.value}) is pinned at the new ${field} (${expected?.currentValue})`, !!rqActive && String(rqActive.value) === expected?.currentValue);
  check("mechanism pool overflow (UO), protocol recognised as HTTP/2", a.mechanism?.mode === "pool_overflow" && a.variant?.protocol?.value === "HTTP/2");
  check(`attributed to ${expected?.field} (${expected?.id})`, a.kind === "attributed" && causeId(a) === expected?.id && a.variant?.bindingLimit?.field === field);
  const decoys = s.revisions.filter((r) => r !== expected && /connectionPool/.test(r.field));
  check(
    "the look-alike connectionPool change(s) ranked below, ruled out by the breaker reading — not by recency",
    decoys.length > 0 && decoys.every((d) => { const c = fitOf(a, d.id)!; return c.rank > 1 && c.fit === "none" && /HTTP\/2|did not bind|breaker/.test(c.fitReason); }),
  );
  check("the decoy is MORE recent than the cause (a recency ranking would be fooled)", decoys.some((d) => effective(d) > effective(expected!)));
  check("every evidence id exists", evIdsExist(s, a));
}

// ---------------- AMB: ambient waypoint ----------------
{
  const s = get("AMB");
  const a = attributeOn(s);
  header(s, a);
  const failing = s.requests.filter((r) => r.outcome === "error").length;
  const wp = s.metrics.filter((m) => m.labels.reporter === "waypoint" && /^5/.test(m.labels.response_code ?? ""));
  const wpName = wp[0]?.labels.waypoint;
  const sourceReported = s.metrics.filter((m) => m.labels.reporter === "source").length;
  const own5xx = s.metrics.filter((m) => m.name === "http_server_requests_total" && /^5/.test(m.labels.status_class ?? "")).reduce((x, m) => x + m.value, 0);
  check(`raw telemetry: ${wp.reduce((x, m) => x + m.value, 0)} × 503 at reporter=waypoint (${wpName}) = ${failing} failing rows; no reporter=source series; upstream's own 5xx = ${own5xx}`, wp.reduce((x, m) => x + m.value, 0) === failing && sourceReported === 0 && own5xx === 0);
  const ob = openBreaker(s);
  const expected = s.revisions.find((r) => r.objectKind === "DestinationRule" && last(r.field) === BREAKER_FIELD[ob?.t ?? ""]);
  check(`attributed to ${expected?.field} via the open breaker ${ob?.m.name}`, a.kind === "attributed" && causeId(a) === expected?.id);
  check(`data plane recognised as ambient, enforced at ${wpName}`, a.variant?.dataPlane?.mode === "ambient" && !!wpName && a.variant.dataPlane.enforcedAt.includes(wpName) && a.variant.dataPlane.perCallerPod === false);
  const appDeploy = s.revisions.find((r) => r.objectKind === "Deployment" && /image/.test(r.field) && normaliseServiceId(r.objectName) === a.mechanism?.upstream);
  check(`the ${appDeploy?.objectName} release is ruled out (no 503 from its pods)`, !!appDeploy && fitOf(a, appDeploy.id)?.fit === "none" && /waypoint/.test(fitOf(a, appDeploy.id)!.fitReason));
  // Scaling effect derived from the rows: failure rate per second before vs after the replicas change.
  const scale = s.revisions.find((r) => r.objectKind === "Deployment" && /replicas/.test(r.field));
  if (scale) {
    const at = effective(scale);
    const rate = (from: number, to: number) => s.requests.filter((r) => r.outcome === "error" && r.tsMs >= from && r.tsMs < to).length / ((to - from) / 1000);
    const before = rate(s.windowStartMs, scale.committedAtMs);
    const after = rate(scale.committedAtMs, s.windowEndMs);
    check(`scaling ${scale.objectName} ${scale.previousValue}→${scale.currentValue} did not reduce errors (${before.toFixed(1)}/s → ${after.toFixed(1)}/s) and the platform says why`, after > 0.8 * before && at >= s.windowStartMs && fitOf(a, scale.id)?.fit === "none" && a.discriminators.some((d) => /scaling/i.test(d.name)) && a.mechanismNotes.some((n) => /not a remediation/.test(n)));
  } else check("a caller scale-up event exists", false);
  check("summary names the waypoint", !!wpName && a.summary.includes(wpName));
  check("every evidence id exists", evIdsExist(s, a));
}

// ---------------- EJF: full ejection ----------------
{
  const s = get("EJF");
  const a = attributeOn(s);
  header(s, a);
  const failing = s.requests.filter((r) => r.outcome === "error");
  const uh = failing.filter((r) => r.responseFlags === "UH").length;
  const ejected = Math.max(...s.metrics.filter((m) => m.name === "outlier_detection_ejections_active").map((m) => m.value));
  const hosts = s.metrics.find((m) => /membership_total$/.test(m.name))!.value;
  const pct = (100 * ejected) / hosts;
  const expected = s.revisions.find((r) => last(r.field) === "maxEjectionPercent" && Number(r.previousValue) < pct && Number(r.currentValue) >= pct);
  check(`raw telemetry: ${ejected}/${hosts} hosts ejected (${pct}%), UH on ${uh}/${failing.length} failing attempts`, ejected === hosts && uh / failing.length > 0.5);
  check("mechanism host ejection (UH), scope full", a.mechanism?.mode === "host_ejection" && a.variant?.ejection?.scope === "full" && a.variant.ejection.percent === pct);
  check(`attributed to the change that allows ${pct}% ejection: ${expected?.field} ${expected?.previousValue}→${expected?.currentValue}`, !!expected && a.kind === "attributed" && causeId(a) === expected.id);
  const others = s.revisions.filter((r) => r !== expected && /outlierDetection/.test(r.field));
  check("other outlierDetection change(s) ranked below and not direct (how long, not how many)", others.length > 0 && others.every((o) => { const c = fitOf(a, o.id)!; return c.rank > 1 && c.fit !== "direct"; }));
  check("the other outlierDetection change is more recent than the cause", others.some((o) => effective(o) > effective(expected!)));
  check("every evidence id exists", evIdsExist(s, a));
}

// ---------------- EJP: partial ejection ----------------
{
  const s = get("EJP");
  const rawDoc = raw.get("EJP");
  const a = attributeOn(s);
  header(s, a);
  const failing = s.requests.filter((r) => r.outcome === "error");
  const uh = failing.filter((r) => r.responseFlags === "UH").length;
  const ejected = Math.max(...s.metrics.filter((m) => m.name === "outlier_detection_ejections_active").map((m) => m.value));
  const hosts = s.metrics.find((m) => /membership_total$/.test(m.name))!.value;
  const cap = Number(Object.values(rawDoc.context.live_state ?? {}).flatMap((o) => Object.entries(o as object)).find(([k]) => /maxEjectionPercent$/.test(k))?.[1]);
  const badHosts = new Set(s.metrics.filter((m) => m.labels.reporter === "destination" && m.labels.destination_pod && m.value > 0).map((m) => m.labels.destination_pod));
  check(`raw telemetry: ${ejected}/${hosts} hosts ejected, cap ${cap}%, ${badHosts.size} hosts answering 503, ${uh} UH`, ejected > 0 && ejected < hosts && uh === 0 && badHosts.size > ejected);
  check("not attributed to outlier detection: partial ejection recognised", a.variant?.ejection?.scope === "partial" && a.mechanism?.mode !== "host_ejection" && a.cause === null);
  check("kind external: the upstream itself answers 503 (both reporters), named", a.kind === "external" && a.externalUpstream === a.mechanism?.upstream && !!a.externalUpstream);
  check("the failing hosts are named", !!a.variant?.ejection && [...badHosts].every((h) => a.variant!.ejection!.failingHosts.includes(h!)) && a.unknowns.some((u) => [...badHosts].every((h) => u.includes(h!))));
  const od = s.revisions.filter((r) => /outlierDetection/.test(r.field));
  check("the outlierDetection commit is ruled out with the partial-ejection reason", od.length > 0 && od.every((r) => fitOf(a, r.id)?.fit === "none" && /partial ejection/.test(fitOf(a, r.id)!.fitReason)));
  const need = Math.ceil((badHosts.size / hosts) * 100);
  check(`maxEjectionPercent cap named as a mitigation (≥ ${need}%), not a cause`, a.variant?.ejection?.maxEjectionPercent === cap && a.variant.ejection.capReached && a.mechanismNotes.some((n) => n.includes(`≥ ${need}%`) && /mitigation/.test(n)));
  check("every evidence id exists", evIdsExist(s, a));
}

// ---------------- RC: revert conflict → field-level forward-fix ----------------
const NOW_RC = get("RC").evaluationMs;
const runRc = async () => {
  const s = get("RC");
  const a = attributeOn(s);
  header(s, a);
  const onset = firstFailure(s);
  const expectedCause = s.revisions.find((r) => /connectionPool/.test(r.field) && Number(r.currentValue) < Number(r.previousValue) && effective(r) <= onset);
  check(`attributed to the pool commit ${expectedCause?.commitSha}`, a.kind === "attributed" && causeId(a) === expectedCause?.id);
  const cause = s.revisions.find((r) => r.id === causeId(a))!;
  const related = a.relatedChanges.map((c) => (c.changeEvent.kind === "revision" ? c.changeEvent.revisionId : "")).filter(Boolean);
  const an = analyseRevert({ cause, relatedCauseIds: related, revisions: s.revisions });
  for (const e of an.explanation) console.log(`  revert: ${e}`);
  for (const c of an.conflicts) console.log(`  conflict [${c.kind}]: ${c.reason}`);
  for (const c of an.patch.changes) console.log(`  forward-fix: ${c.field} ${c.from} → ${c.to}`);
  for (const d of an.decisions) console.log(`  decision: ${d}`);
  // Expected conflicts from raw history: later same-file commits on a field the causing commit changed, or its YAML block.
  const parent = (f: string) => f.split(".").slice(0, -1).join(".");
  const causeFields = s.revisions.filter((r) => r.commitSha === cause.commitSha).map((r) => r.field);
  const later = s.revisions.filter((r) => r.path === cause.path && r.commitSha !== cause.commitSha && (r.mergedAtMs ?? r.committedAtMs) > (cause.mergedAtMs ?? cause.committedAtMs));
  const expConflicts = later.filter((r) => causeFields.some((f) => f === r.field || parent(f) === parent(r.field)));
  const sameField = later.filter((r) => r.field === cause.field);
  check(`revert conflict detected (${expConflicts.length} later change(s) in the reverted lines)`, expConflicts.length > 0 && !an.revertApplies && an.strategy === "field_forward_fix" && an.conflicts.length >= expConflicts.length);
  check(`conflict kinds: ${[...new Set(an.conflicts.map((c) => c.kind))].join(", ")}${sameField.length ? " (includes same field)" : ""}`, an.conflicts.some((c) => c.kind === "same_block") && (sameField.length > 0) === an.conflicts.some((c) => c.kind === "same_field"));
  const headOf = (f: string) => [...s.revisions].filter((r) => r.path === cause.path && r.field === f && r.source === "git").sort((x, y) => (y.mergedAtMs ?? y.committedAtMs) - (x.mergedAtMs ?? x.committedAtMs))[0]?.currentValue;
  check(
    `forward-fix changes ONLY the causing field ${cause.field}: ${headOf(cause.field)} (HEAD) → ${cause.previousValue}`,
    an.patch.changes.length === 1 + related.length && an.patch.changes.every((c) => c.field === cause.field || related.some((id) => s.revisions.find((r) => r.id === id)?.field === c.field)) &&
      an.patch.changes.find((c) => c.field === cause.field)?.from === headOf(cause.field) && an.patch.changes.find((c) => c.field === cause.field)?.to === cause.previousValue,
  );
  const laterOther = later.filter((r) => r.field !== cause.field);
  check(`later change(s) kept: ${laterOther.map((r) => last(r.field)).join(", ")}`, laterOther.every((r) => an.patch.preserved.some((p) => p.field === r.field && p.value === r.currentValue)));
  const nonCausing = s.revisions.filter((r) => r.commitSha === cause.commitSha && r.id !== cause.id && !related.includes(r.id));
  check(`non-causing field(s) of the same commit left alone: ${nonCausing.map((r) => r.field).join(", ")}`, nonCausing.length > 0 && nonCausing.every((r) => an.patch.untouched.some((u) => u.field === r.field) && !an.patch.changes.some((c) => c.field === r.field)));
  check("a later change to the causing field itself is raised as a human decision", (sameField.length > 0) === (an.decisions.length > 0));
  // Approval: the forward-fix is a Git PR and is never executed without a named human, even at L3.
  let n = 0;
  const action: ProposedAction = revertResolutionAction(an, () => `ACT-RC-${++n}`, a.mechanism?.upstream ?? undefined);
  const gitops: GitOpsOwnership = { controller: "argocd-mesh", repository: "infra/mesh", selfHeal: false, managedPaths: ["destinationrules/"] };
  const base = { action, argsDigest: actionDigest(action), targetRevision: cause, gitops, killSwitch: false, executedActionsLastHour: 0, nowMs: NOW_RC + 45 * 60_000, policy };
  const l3 = runSafetyChain({ ...base, autonomy: "L3" });
  console.log(`  gate @L3: ${l3.outcome} — ${l3.summary}`);
  check("forward-fix PR at L3 without approval: requires approval (never autonomous)", action.channel === "git_pr" && !action.allowlisted && l3.outcome === "requires_approval");
  const approved = runSafetyChain({ ...base, autonomy: "L3", approval: { actionId: action.id, argsDigest: actionDigest(action), approvedBy: "rakib.hasan@kolapata.example", role: l3.approverRole ?? "platform-engineer", approverKind: "human", atMs: base.nowMs } });
  check(`approved by a named human (${l3.approverRole}) for these exact arguments: executes`, approved.outcome === "execute" && approved.mode === "approved");
  // Saga: the dry-run reports a conflict → forward-fix PR, never the blind revert; CI failure → compensated.
  const sagaRun = async (ciOk: boolean) => {
    const calls: string[] = [];
    const ok = (step: string) => async () => { calls.push(step); return { ok: true, detail: step }; };
    const ports: ConflictAwareGitPorts = {
      safetyCheck: ok("safety"),
      dryRunRevert: async () => { calls.push("dry_run"); return { clean: false, detail: `CONFLICT (content): Merge conflict in ${cause.path}` }; },
      openRevertPr: ok("open_revert"),
      openForwardFixPr: async (p) => { calls.push(`open_forward_fix:${p.changes.map((c) => last(c.field)).join(",")}`); return { ok: true, detail: p.title }; },
      closePr: ok("close_pr"),
      awaitApprovalAndCi: async () => { calls.push("approval_ci"); return { ok: ciOk, detail: ciOk ? "approved, CI green" : "CI failed" }; },
      confirmSync: ok("sync"),
      reapplyPreviousRevision: ok("reapply"),
      verify: ok("verify"),
    };
    let t = NOW_RC;
    const res = await runSaga(conflictAwareGitSaga(ports), { analysis: an }, () => (t += 5));
    return { res, calls };
  };
  const good = await sagaRun(true);
  console.log(`  saga: ${good.res.status} — ${good.calls.join(" → ")}`);
  check("saga opens the forward-fix PR (only the causing field), never the conflicting revert", good.res.status === "completed" && good.calls.includes(`open_forward_fix:${last(cause.field)}`) && !good.calls.includes("open_revert"));
  const bad = await sagaRun(false);
  console.log(`  saga (CI fails): ${bad.res.status} — ${bad.calls.join(" → ")}`);
  check("CI failure compensates (PR closed) and escalates", bad.res.status === "compensated" && bad.calls.includes("close_pr") && bad.res.escalate);
  check("every evidence id exists", evIdsExist(s, a));
};

// ---------------- SR: Flux-style silent regression ----------------
const runSr = () => {
  const s = get("SR");
  const rawDoc = raw.get("SR");
  const a = attributeOn(s);
  header(s, a);
  const facts = factsFromRawContext(s.context);
  const g = rawDoc.context.gitops;
  const cause = s.revisions.find((r) => r.id === causeId(a));
  const liveEntries = Object.entries(rawDoc.context.live_state ?? {}).flatMap(([obj, f]) => Object.entries(f as Record<string, string>).map(([field, v]) => ({ obj, field, v })));
  const live = liveEntries.find((l) => cause && l.obj === `${cause.objectKind}/${cause.objectName}` && l.field === cause.field);
  // Errors stopped after the live patch: the fix "looks like" recovery.
  const patch = s.revisions.find((r) => r.source === "k8s_audit" && cause && r.field === cause.field && r.currentValue === live?.v);
  const afterPatch = patch ? s.requests.filter((r) => r.outcome === "error" && r.tsMs >= patch.committedAtMs).length : -1;
  check(`attributed to the Git commit ${cause?.commitSha}; the live patch ${patch?.id} stopped the errors (${afterPatch} after it)`, a.kind === "attributed" && !!cause && cause.source === "git" && afterPatch === 0);
  const interval = Number(g.reconcile_interval_seconds) * 1000;
  let next = Date.parse(g.last_reconcile_at) + interval;
  while (next <= s.evaluationMs) next += interval;
  const p = predictSilentRegression({
    gitops: facts.gitops,
    target: { kind: cause!.objectKind, name: cause!.objectName, field: cause!.field, repository: cause!.repository, path: cause!.path },
    fixValue: cause!.previousValue,
    channel: "live_cluster",
    revisions: s.revisions,
    liveState: facts.liveState,
    nowMs: s.evaluationMs,
  });
  for (const r of p.reasons) console.log(`  prediction: ${r}`);
  console.log(`  recommendation: ${p.recommendation}`);
  check(`controller recognised as Flux-style from "${g.controller}" (self_heal=${g.self_heal} is not trusted)`, p.controllerKind === "flux" && g.self_heal === false);
  check(`silent regression predicted at the next reconcile ${new Date(next).toISOString()} (${((next - s.evaluationMs) / 60_000).toFixed(1)} min)`, p.risk === "will_regress" && p.predictedAtMs === next && !p.upperBound && p.warnBeforeActing);
  check(`Git value ${cause?.currentValue} comes back over the live ${live?.v}`, p.gitValue === cause?.currentValue && p.liveValue === live?.v && p.fixValue === live?.v);
  // Through Git instead: no regression predicted.
  const viaGit = predictSilentRegression({ gitops: facts.gitops, target: { kind: cause!.objectKind, name: cause!.objectName, field: cause!.field, repository: cause!.repository, path: cause!.path }, fixValue: cause!.previousValue, channel: "git_pr", revisions: s.revisions, liveState: facts.liveState, nowMs: s.evaluationMs });
  check("the same fix through Git is not predicted to regress", viaGit.risk === "none");
  // Warn before acting: a live patch action through the safety chain.
  const action: ProposedAction = {
    id: "ACT-SR-1", level: "roll_back", ladderIndex: 4, title: `Patch live ${cause!.objectKind}/${cause!.objectName} back to ${cause!.previousValue}`,
    description: "out-of-band patch", target: { kind: cause!.objectKind, name: cause!.objectName, field: cause!.field, repository: cause!.repository, path: cause!.path },
    args: { object: `${cause!.objectKind}/${cause!.objectName}`, field: cause!.field, from: cause!.currentValue, to: cause!.previousValue },
    idempotency: "idempotent", reversible: true, reversibility: "re-apply", channel: "live_cluster", allowlisted: true,
    blastRadius: { scope: "single_object", objects: [`${cause!.objectKind}/${cause!.objectName}`], services: ["ledger-service"], description: "one field" }, rationale: "fast path",
  };
  const ownership = { controller: g.controller, repository: g.repository, selfHeal: g.self_heal === true, managedPaths: g.managed_paths, reconcileIntervalSeconds: g.reconcile_interval_seconds, kind: facts.gitops?.kind, lastReconcileAtMs: facts.gitops?.lastReconcileAtMs };
  const ctx = { action, argsDigest: actionDigest(action), targetRevision: cause, gitops: ownership, autonomy: "L3" as const, killSwitch: false, executedActionsLastHour: 0, nowMs: s.evaluationMs + 60 * 60_000, policy };
  const plain = runSafetyChain(ctx, DEFAULT_GUARDS);
  const withPrediction = runSafetyChain(ctx, guardsWithRegressionPrediction());
  const sh = plain.trace.find((t) => t.guardId === "self_heal");
  const sr = withPrediction.trace.find((t) => t.guardId === "silent_regression");
  console.log(`  self_heal guard: ${sh?.outcome} — ${sh?.reason}`);
  console.log(`  silent_regression guard: ${sr?.outcome} — ${sr?.reason}`);
  check("the self-heal guard alone lets the live patch through (self_heal=false)", sh?.outcome === "pass" && plain.outcome === "execute");
  check("the silent-regression guard holds it before acting (no existing guard changed)", sr?.outcome === "hold" && withPrediction.outcome === "requires_approval" && /Flux|re-applies/.test(sr.reason));
  check("every evidence id exists", evIdsExist(s, a));
};

runRc().then(() => {
  runSr();
  console.log(`\n${failures === 0 ? "ALL VARIANT CHECKS PASSED" : `${failures} VARIANT CHECK(S) FAILED`} (fixtures: ${fixturesRoot}, seed ${index.seed})`);
  process.exit(failures === 0 ? 0 : 1);
});
