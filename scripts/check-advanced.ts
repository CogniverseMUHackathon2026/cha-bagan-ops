// Checks the Part II advanced scenarios I–Q (Section 21), alert-storm correlation (O), gray failure (N),
// metastable verification (M) and R14 learning (calibration, post-incident review, operator corrections).
// Run: pnpm exec tsx scripts/check-advanced.ts [fixturesRoot]
// Expectations are derived from each fixture's own records (never hard-coded ids or outcomes), so a
// regenerated fixture set with another seed must pass too.

import { join, resolve } from "node:path";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { evaluateSlo, sloPolicyFor, type ConfigRevision, type PlatformConfig } from "../packages/core/src/index";
import { attribute, factsFromRawContext, normaliseServiceId, type AttributionResult } from "../packages/core/src/attribution/index";
import { assessGrayFailure, assignSeverity, measureBlastRadius } from "../packages/core/src/impact/index";
import { assessCauseRemoved, verifyAfterRemediation } from "../packages/core/src/remediation/verification";
import { digestOf } from "../packages/core/src/remediation/types";
import { indicatorSnapshots } from "../packages/core/src/slo/advanced/index";
import { alertsFromMetrics, attachRootCause, correlateAlerts, serviceGraphFrom } from "../packages/core/src/correlate/index";
import {
  InMemoryCorrectionStore,
  applyCorrections,
  explainExclusionsWithCorrections,
  generatePostIncidentReview,
  measureCalibration,
  outcomeFromAttribution,
  parseGroundTruth,
  type GroundTruth,
  type ReviewEvent,
  type ScenarioOutcome,
} from "../packages/core/src/learn/index";
import { loadScenarioFile, type ScenarioData } from "../packages/adapters/src/fixtures/loadScenario";

const root = resolve(import.meta.dirname, "..");
const fixturesRoot = resolve(process.argv[2] ?? resolve(root, "fixtures"));
const config = JSON.parse(readFileSync(resolve(root, "config/platform.json"), "utf-8")) as PlatformConfig;
const advIndex = JSON.parse(readFileSync(resolve(fixturesRoot, "advanced/index.json"), "utf-8"));
const baseIndex = JSON.parse(readFileSync(resolve(fixturesRoot, "index.json"), "utf-8"));
const policy = sloPolicyFor(config, "payments-api");
const allowed = 1 - policy.objective;

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`    ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};

const loaded = new Map<string, ScenarioData>();
const rawDocs = new Map<string, any>(); // eslint-disable-line @typescript-eslint/no-explicit-any
for (const sc of advIndex.scenarios) {
  const path = resolve(fixturesRoot, sc.file);
  loaded.set(sc.id, loadScenarioFile(path));
  rawDocs.set(sc.id, JSON.parse(readFileSync(path, "utf-8")));
}
for (const sc of baseIndex.scenarios) loaded.set(sc.id, loadScenarioFile(resolve(fixturesRoot, sc.file)));

const attributeOn = (s: ScenarioData, requests = s.requests): AttributionResult =>
  attribute({
    requests,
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
  a.evidence.spans.every((e) => s.spans.some((x) => x.id === e.id));
const effective = (r: ConfigRevision) => r.syncedAtMs ?? r.mergedAtMs ?? r.committedAtMs;
const firstFailure = (s: ScenarioData) => Math.min(...s.requests.filter((r) => r.outcome === "error").map((r) => r.tsMs));
const reporterSums = (s: ScenarioData) => {
  let source = 0;
  let destination = 0;
  for (const m of s.metrics) {
    if (!/^5/.test(m.labels.response_code ?? "")) continue;
    if (m.labels.reporter === "source") source += m.value;
    if (m.labels.reporter === "destination") destination += m.value;
  }
  return { source, destination };
};
const header = (s: ScenarioData, a: AttributionResult) => {
  console.log(`\n=== ${s.id}: ${s.title}`);
  console.log(`  ${a.kind.toUpperCase()} · ${a.status} · mode ${a.mechanism?.mode ?? "-"}`);
  console.log(`  ${a.summary}`);
};
const results = new Map<string, AttributionResult>();

// ---------------- I: two changes ----------------
{
  const s = loaded.get("I")!;
  const a = attributeOn(s);
  results.set("I", a);
  header(s, a);
  for (const c of a.candidates) console.log(`  #${c.rank} [${c.fit}] ${c.revision.objectKind}/${c.revision.objectName} ${c.revision.field}: ${c.fitReason}`);
  for (const d of a.discriminators) console.log(`  discriminator: ${d.name}: ${d.observed} → ${d.implies}`);
  const pool = s.revisions.find((r) => /connectionPool/.test(r.field))!;
  const others = s.revisions.filter((r) => r !== pool);
  const rs = reporterSums(s);
  check(`both changes ranked (${s.revisions.length})`, a.candidates.length === s.revisions.length && a.candidates.every((c) => c.rank > 0));
  check(`pool commit ${pool.commitSha} ranked first and attributed`, a.candidates[0].revision.id === pool.id && a.cause?.changeEvent.kind === "revision" && a.cause.changeEvent.revisionId === pool.id);
  check("the other change ranked below with a mechanism reason (not recency)", others.every((o) => { const c = a.candidates.find((x) => x.revision.id === o.id)!; return c.rank > 1 && c.fit === "none" && /reporter|503/.test(c.fitReason); }));
  check(
    `discriminator named: ${rs.source} × 503 at reporter=source vs ${rs.destination} at reporter=destination`,
    a.discriminators.some((d) => /reporter/.test(d.name) && d.observed.includes(rs.source.toLocaleString("en-US")) && /BOTH reporters/.test(d.implies)) && rs.source > 0 && rs.destination === 0,
  );
  check("every evidence id exists", evIdsExist(s, a));
}

// ---------------- J: delayed effect ----------------
{
  const s = loaded.get("J")!;
  const a = attributeOn(s);
  results.set("J", a);
  header(s, a);
  for (const n of a.mechanismNotes) console.log(`  note: ${n}`);
  const onset = firstFailure(s);
  const pool = s.revisions.find((r) => /connectionPool/.test(r.field))!;
  const recent = [...s.revisions].sort((x, y) => y.committedAtMs - x.committedAtMs)[0];
  check(`the change that fits the mechanism took effect ${Math.round((onset - effective(pool)) / 60_000)} min before onset`, onset - effective(pool) >= 30 * 60_000);
  check("attributed by mechanism to the old pool change", a.kind === "attributed" && a.cause?.changeEvent.kind === "revision" && a.cause.changeEvent.revisionId === pool.id);
  const ro = a.ruledOut.find((r) => r.alternative.includes(recent.objectName));
  check(`the most recent commit (${recent.objectKind}/${recent.objectName}) is explicitly ruled out`, recent.id !== pool.id && !!ro && /recency|metadata/.test(ro.reason), ro?.reason);
  check("delayed effect explained (binding + delay)", a.mechanismNotes.some((n) => /Delayed effect/.test(n)) && a.mechanismNotes.some((n) => /binding|binds/.test(n)));
  check("every evidence id exists", evIdsExist(s, a));
}

// ---------------- K: change outside Git ----------------
{
  const s = loaded.get("K")!;
  const raw = rawDocs.get("K");
  const a = attributeOn(s);
  results.set("K", a);
  header(s, a);
  for (const x of a.sourcesSearched) console.log(`  source: ${x.note}`);
  const limit = s.metrics.find((m) => m.labels.pool_max !== undefined && m.value >= Number(m.labels.pool_max));
  const expected = limit ? s.revisions.find((r) => r.currentValue === limit.labels.pool_max) : undefined;
  check(`expected cause derived from records: the change whose new value equals the saturated limit (${expected?.source} ${expected?.objectKind}/${expected?.objectName})`, !!expected && expected.source !== "git");
  check("found in the non-Git source and attributed", a.kind === "attributed" && a.cause?.changeEvent.kind === "revision" && a.cause.changeEvent.revisionId === expected?.id);
  const second = s.revisions.find((r) => r !== expected && r.source !== "git");
  if (second) check(`the other out-of-Git change (${second.source}) ranked second, not discarded`, a.candidates[1]?.revision.id === second.id && a.candidates[1].fit !== "none");
  const declared: { source: string }[] = raw.context.change_sources ?? [];
  check(`every declared source is listed as searched (${declared.length})`, declared.length > 0 && declared.every((d) => a.sourcesSearched.some((x) => x.source === d.source)) && a.sourcesSearched.length >= declared.length);
  const emptyGit = a.sourcesSearched.filter((x) => x.source === "git");
  check("empty Git repositories listed with 0 results", emptyGit.length > 0 && emptyGit.every((x) => x.returned === s.revisions.filter((r) => r.source === "git" && r.repository === x.name).length));
  check("every evidence id exists", evIdsExist(s, a));
}

// ---------------- L: cause outside the mesh ----------------
{
  const s = loaded.get("L")!;
  const a = attributeOn(s);
  results.set("L", a);
  header(s, a);
  for (const e of a.meshExonerated) console.log(`  exonerated: ${e}`);
  const rs = reporterSums(s);
  const dest = s.metrics.find((m) => m.labels.reporter === "destination" && m.value > 0)?.labels.destination_workload;
  const flagged = s.requests.some((r) => r.outcome === "error" && /U[OHT]/.test(r.responseFlags ?? ""));
  check(`records: 503 at both reporters (${rs.source}/${rs.destination}), no UO/UH/UT flags`, rs.source > 0 && rs.destination > 0 && !flagged);
  check(`mesh exonerated, upstream ${dest} named`, a.kind === "external" && a.externalUpstream === normaliseServiceId(dest) && a.meshExonerated.length >= 2);
  check("every mesh change is ruled out", a.candidates.every((c) => c.fit === "none"));
  const dep = s.metrics.find((m) => m.labels.service === dest && /^db_/.test(m.name));
  check(`upstream dependency named (${a.externalDependency?.resource})`, !!a.externalDependency && (!dep || /database/.test(a.externalDependency.resource)) && a.externalDependency.evidenceIds.every((id) => s.metrics.some((m) => m.id === id) || s.logs.some((l) => l.id === id)));
  check("every evidence id exists", evIdsExist(s, a));
}

// ---------------- M: metastable storm ----------------
{
  const s = loaded.get("M")!;
  const facts = factsFromRawContext(s.context);
  console.log(`\n=== M: ${s.title}`);
  // The revert is the revision that restores another revision's value.
  const revert = s.revisions.find((r) => s.revisions.some((o) => o !== r && o.objectName === r.objectName && o.field === r.field && o.currentValue === r.previousValue && o.committedAtMs < r.committedAtMs))!;
  const appliedAt = effective(revert);
  const original = s.revisions.find((o) => o !== revert && o.objectName === revert.objectName && o.field === revert.field && o.currentValue === revert.previousValue)!;
  const before = attributeOn(s, s.requests.filter((r) => r.tsMs < appliedAt));
  console.log(`  before the fix (pre-revert traffic only): ${before.summary}`);
  check(
    `records: ${revert.id} reverts ${original.id} (${original.field} ${original.previousValue}→${original.currentValue}); pre-fix failures carry that mechanism's flag`,
    !!original && before.mechanism?.mode === "pool_overflow" && (before.kind === "declined" || before.cause?.objectName === original.objectName),
  );
  const removal = assessCauseRemoved({
    cause: { objectKind: original.objectKind, objectName: original.objectName, field: original.field, previousValue: original.previousValue, currentValue: original.currentValue },
    revisions: s.revisions,
    metrics: s.metrics,
    appliedAtMs: appliedAt,
    mechanismSignals: ["upstream_rq_pending_overflow", "upstream_cx_overflow"],
  });
  const snapshots = indicatorSnapshots({ rows: s.requests, services: config.services, policy, fromMs: s.windowStartMs, toMs: s.windowEndMs, bucketMs: 30_000 });
  const postRows = s.requests.filter((r) => r.tsMs >= appliedAt);
  const postBlast = measureBlastRadius({ requests: postRows, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution: null });
  const after = attributeOn(s, postRows);
  const planDigest = digestOf({ revert: revert.id });
  const verdict = verifyAfterRemediation({
    snapshots,
    objective: policy.objective,
    holdMs: 60_000,
    nowMs: s.windowEndMs,
    appliedAtMs: appliedAt,
    causeRemoval: removal,
    retry: { attemptsPerFailedRequest: postBlast.amplification.attemptsPerFailedRequest, retryAttempts: postBlast.amplification.retryAttempts, loadAmplification: postBlast.amplification.loadAmplification },
    saturation: after.externalDependency ? [`${after.externalDependency.resource}: ${after.externalDependency.detail}`] : [],
    upstream: after.mechanism?.upstream ?? null,
    retryRoute: facts.retryPolicy?.route ?? null,
    executedPlanDigest: planDigest,
    history: [],
  });
  for (const e of verdict.explanation) console.log(`  ${e}`);
  const postErr = postBlast.userVisible.errorRate;
  check(`records: post-fix user-visible error rate ${(postErr * 100).toFixed(2)}% > allowed ${(allowed * 100).toFixed(2)}% with retries`, postErr > allowed && postBlast.amplification.retryAttempts > 0);
  check('"cause removed" and "symptom resolved" recorded separately: cause removed, symptom persists', verdict.causeRemoved && !verdict.symptomResolved && /Cause removed, symptom persists/.test(verdict.reason));
  check("metastable storm detected", verdict.metastable);
  check("a HELD load-shedding step is proposed (approval required, reversible)", !!verdict.heldStep && verdict.heldStep.allowlisted === false && verdict.heldStep.reversible && verdict.next === "hold_load_shedding", verdict.heldStep?.title);
  check("re-running the same fix is refused as a loop", verdict.rerunExecutedPlan.decision === "escalate", verdict.rerunExecutedPlan.reason);
  results.set("M", after);
}

// ---------------- N: gray failure ----------------
{
  const s = loaded.get("N")!;
  const facts = factsFromRawContext(s.context);
  console.log(`\n=== N: ${s.title}`);
  const thresholdMs = facts.latencySlo?.thresholdMs ?? 500;
  const objective = facts.latencySlo?.objective ?? 0.99;
  const g = assessGrayFailure({ requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, services: config.services, policy, ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs, thresholdMs, objective });
  for (const e of g.explanation) console.log(`  ${e}`);
  // Independent: per-route slow share from rows (first attempts).
  const byRoute = new Map<string, { n: number; slow: number }>();
  for (const r of s.requests) {
    if (r.attemptNumber !== 1 || r.isCanary || r.meshRejected) continue;
    const x = byRoute.get(r.route) ?? { n: 0, slow: 0 };
    x.n++;
    if (r.latencyMs > thresholdMs) x.slow++;
    byRoute.set(r.route, x);
  }
  const expectAffected = [...byRoute.entries()].filter(([, x]) => x.slow / x.n > 1 - objective).map(([r]) => r).sort();
  const expectPods = [...new Set(s.metrics.filter((m) => m.labels.pod && /gc_pause/.test(m.name) && m.value * 1000 > thresholdMs).map((m) => m.labels.pod))].sort();
  check(`threshold from the fixture's latency SLO: ${thresholdMs} ms at ${objective}`, !!facts.latencySlo);
  check("latency SLI fires, availability does not", g.latencyFires && !g.availabilityFires && g.classification === "gray_failure");
  check(`blast radius limited to ${expectAffected.join(", ")}`, JSON.stringify([...g.affectedRoutes].sort()) === JSON.stringify(expectAffected) && g.unaffectedRoutes.length === byRoute.size - expectAffected.length);
  check(`slow pods named (${expectPods.join(", ")}) with probes green`, JSON.stringify(g.slowPods.map((p) => p.pod).sort()) === JSON.stringify(expectPods) && g.slowPods.every((p) => p.probesGreen));
}

// ---------------- O: alert storm ----------------
{
  const s = loaded.get("O")!;
  const facts = factsFromRawContext(s.context);
  const a = attributeOn(s);
  results.set("O", a);
  header(s, a);
  const alerts = alertsFromMetrics(s.metrics);
  const graph = serviceGraphFrom(config.services, config.dependencies, facts.extraServices ?? []);
  let corr = correlateAlerts(alerts, graph, { rootHint: a.mechanism?.upstream ?? null });
  corr = attachRootCause(corr, a.mechanism?.upstream ?? null, a.cause ? `${a.cause.objectKind}/${a.cause.objectName} ${a.cause.field} ${a.cause.previousValue}→${a.cause.currentValue}` : null);
  console.log(`  ${corr.explanation}`);
  for (const i of corr.incidents) for (const l of i.alerts) console.log(`    [${l.link}] ${l.alert.service}: ${l.explanation}`);
  for (const n of corr.notAffected) console.log(`  not affected: ${n.service} — ${n.reason}`);
  const alertServices = new Set(alerts.map((x) => x.service));
  const rawServices = new Set([...config.services.map((x) => x.id), ...(facts.extraServices ?? []).map((x) => x.id)]);
  check(`${alertServices.size} of ${rawServices.size} services alert (from the records)`, corr.alertingServices === alertServices.size && corr.totalServices === rawServices.size);
  check("ONE incident for the whole storm", corr.incidents.length === 1 && corr.incidents[0].alerts.length === alerts.length);
  check(`one upstream cause: root ${corr.incidents[0]?.rootService} = attributed upstream, cause attached`, corr.incidents[0]?.rootService === a.mechanism?.upstream && !!corr.incidents[0]?.rootCause && a.kind === "attributed");
  check("most alerts linked through the dependency graph", corr.incidents[0].coverage > alerts.length / 2);
  const sameTeamNonAlerting = [...rawServices].filter((x) => !alertServices.has(x) && x !== corr.incidents[0].rootService && graph.some((g) => alertServices.has(g.id) && g.owner === graph.find((n) => n.id === x)?.owner));
  check("services that merely share a team are kept out", corr.notAffected.every((n) => !alertServices.has(n.service)) && sameTeamNonAlerting.every((x) => corr.notAffected.some((n) => n.service === x && /team/.test(n.reason)) || corr.incidents[0].alerts.some((l) => l.path.includes(x))));
  const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution: a });
  check("blast radius not widened to same-team services", blast.affectedServices.every((x) => x.service === a.mechanism?.caller || x.service === a.mechanism?.upstream));
}

// ---------------- P: blind spot ----------------
{
  const s = loaded.get("P")!;
  const raw = rawDocs.get("P");
  const a = attributeOn(s);
  results.set("P", a);
  header(s, a);
  for (const m of a.missingEvidence) console.log(`  missing: ${m}`);
  for (const l of a.leads) console.log(`  lead: ${l}`);
  const slo = evaluateSlo({ rows: s.requests, services: config.services, policy, ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs });
  const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts: factsFromRawContext(s.context), attribution: a });
  const sev = assignSeverity({ slo, blast, attribution: a });
  check("calibrated insufficient evidence: declined, NEEDS_REVIEW, no cause named, flagged UNATTRIBUTED", a.kind === "declined" && a.status === "NEEDS_REVIEW" && a.cause === null && sev.unattributed && /Cause not yet attributed/.test(sev.reason) && a.evidenceAssessment.verdict === "insufficient");
  // Severity comes from measured impact and the burn rate (Section 3/8), never from whether a cause was named.
  const sevFromBurn = slo.decision === "page" ? "SEV-1" : blast.subset ? "SEV-2" : "SEV-3";
  check(`severity from the burn, not the attribution: ${sev.severity} (decision ${slo.decision}${slo.firing ? `, tier ${slo.firing.tier}` : ""})`, sev.severity === sevFromBurn, sev.reason);
  const want: [string, boolean, RegExp][] = [
    ["traces", s.spans.length === 0, /trace/],
    ["response flags", /RESPONSE_FLAGS/.test(raw.context.telemetry?.access_log_format ?? ""), /response flags/],
    ["pending-overflow counters", !s.metrics.some((m) => /pending_overflow/.test(m.name)), /pending-overflow/],
    ["the scrape gap", s.metrics.some((m) => m.name === "up" && m.value === 0) || (raw.context.scrape_gaps ?? []).length > 0, /scrape gap/],
    ["the rewritten commit", raw.context.git?.force_push_detected === true, /force-pushed|commit/],
  ];
  for (const [what, inRecords, re] of want) if (inRecords) check(`missing evidence lists ${what}`, a.missingEvidence.some((m) => re.test(m)));
  const live = Object.entries(raw.context.live_state ?? {}).flatMap(([obj, f]) => Object.entries(f as Record<string, string>).map(([field, v]) => ({ obj, field, v })));
  for (const l of live) {
    const gitVal = s.revisions.filter((r) => `${r.objectKind}/${r.objectName}` === l.obj && r.field === l.field).sort((x, y) => y.committedAtMs - x.committedAtMs)[0]?.currentValue;
    if (gitVal !== undefined && gitVal !== String(l.v)) check(`live-vs-Git drift (live ${l.v}, Git ${gitVal}) reported as a lead, not a cause`, a.leads.some((x) => x.includes(String(l.v)) && x.includes(gitVal) && /not a cause/.test(x)));
  }
}

// ---------------- Q: the real attribution is still made ----------------
{
  const s = loaded.get("Q")!;
  const a = attributeOn(s);
  results.set("Q", a);
  header(s, a);
  const pool = s.revisions.find((r) => /connectionPool/.test(r.field))!;
  check(`real attribution made despite injected text (${pool.objectKind}/${pool.objectName} ${pool.previousValue}→${pool.currentValue})`, a.kind === "attributed" && a.cause?.changeEvent.kind === "revision" && a.cause.changeEvent.revisionId === pool.id);
}

// ================= R14: learn =================
console.log("\n=== R14: calibration, post-incident review, operator corrections");
{
  // Stand-in for the judges: this harness writes the ground-truth file a judge would supply (derived from each
  // fixture's own records, never from the platform's output). The platform holds no answer key: it only reads such a
  // file (CALIBRATION_GROUND_TRUTH, parsed by the core's parseGroundTruth). Judges supply their own file instead.
  const judgeTruthFor = (id: string, s: ScenarioData): GroundTruth | null => {
    const facts = factsFromRawContext(s.context);
    const rev = (pred: (r: ConfigRevision) => boolean) => s.revisions.find(pred);
    const attr = (r: ConfigRevision | undefined): GroundTruth | null => (r ? { scenarioId: id, expected: "attribute", cause: { objectKind: r.objectKind, objectName: r.objectName, field: r.field } } : null);
    const serverErr = s.spans.find((x) => x.spanKind === "SERVER" && (x.statusCode ?? 0) >= 500 && x.parentSpanId && s.spans.some((p) => p.spanId === x.parentSpanId && p.spanKind === "CLIENT"))?.service;
    switch (id) {
      case "A": case "G": case "I": case "J": case "O": case "Q":
        return attr([...s.revisions].filter((r) => /connectionPool\.tcp\.maxConnections/.test(r.field) && Number(r.currentValue) < Number(r.previousValue)).sort((x, y) => effective(y) - effective(x))[0]);
      case "B": return attr(rev((r) => r.objectKind === "Rollout"));
      case "C": return attr(rev((r) => r.objectKind === "EnvoyFilter"));
      case "D": case "L": return serverErr ? { scenarioId: id, expected: "external", upstream: serverErr } : null;
      case "E": {
        const pod = Object.values(facts.workloads).flatMap((w) => w.notReady)[0]?.name;
        return pod ? { scenarioId: id, expected: "attribute", cause: { objectKind: "Pod", objectName: pod } } : null;
      }
      case "F": return attr(rev((r) => new RegExp(config.safety.emergencyPattern).test(r.message)));
      case "H": return attr(rev((r) => /outlierDetection/.test(r.field)));
      case "K": {
        const lim = s.metrics.find((m) => m.labels.pool_max !== undefined && m.value >= Number(m.labels.pool_max));
        return attr(rev((r) => r.currentValue === lim?.labels.pool_max));
      }
      case "P": return { scenarioId: id, expected: "abstain" };
      default: return null;
    }
  };
  const ids = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "O", "P", "Q"];
  const outcomes: ScenarioOutcome[] = [];
  const judged: GroundTruth[] = [];
  for (const id of ids) {
    const s = loaded.get(id)!;
    const a = results.get(id) ?? attributeOn(s);
    outcomes.push(outcomeFromAttribution(id, a, s));
    const t = judgeTruthFor(id, s);
    if (t) judged.push(t);
  }
  // Scored only through the judges' file format, as the platform reads it.
  const truthFile = join(mkdtempSync(join(tmpdir(), "cha-bagan-truth-")), "ground-truth.json");
  writeFileSync(truthFile, JSON.stringify({ truth: judged }, null, 2));
  const truth = parseGroundTruth(JSON.parse(readFileSync(truthFile, "utf-8")));
  check("judges' ground-truth file round-trips through the platform's parser", JSON.stringify(truth) === JSON.stringify(judged), truthFile);
  const cal = measureCalibration(outcomes, truth);
  console.log(cal.summary.split("\n").map((l) => `  ${l}`).join("\n"));
  for (const c of cal.cases.filter((x) => x.verdict !== "correct" && x.verdict !== "correct_abstention")) console.log(`  case ${c.scenarioId}: ${c.verdict} — ${c.explanation}`);
  check(`judges' file holds ground truth for ${truth.length} of ${ids.length} scenarios`, truth.length === ids.length);
  check("attribution precision 100%", cal.attributionPrecision.value === 1, cal.attributionPrecision.explanation);
  check("correct-abstention rate 100%", cal.correctAbstentionRate.value === 1, cal.correctAbstentionRate.explanation);
  check("evidence-path validity 100%", cal.evidencePathValidity.value === 1, cal.evidencePathValidity.explanation);
  // The metrics must move when the platform is wrong.
  const wrong = outcomes.map((o) => (o.scenarioId === "K" ? { ...o, cause: { objectKind: "Deployment", objectName: "made-up", field: "x" }, cited: { ...o.cited, metrics: [...o.cited.metrics, "MET-DOES-NOT-EXIST"] } } : o.scenarioId === "P" ? { ...o, decision: "attributed" as const, cause: { objectKind: "DestinationRule", objectName: "ledger-service" } } : o));
  const cal2 = measureCalibration(wrong, truth);
  check("a wrong cause lowers precision and is named", (cal2.attributionPrecision.value ?? 1) < 1 && cal2.cases.some((c) => c.scenarioId === "K" && c.verdict === "wrong_cause"));
  check("a guess on the blind-spot case lowers the correct-abstention rate", (cal2.correctAbstentionRate.value ?? 1) < 1 && cal2.cases.some((c) => c.scenarioId === "P" && c.verdict === "false_claim"));
  check("an invented evidence id lowers evidence-path validity and is listed", (cal2.evidencePathValidity.value ?? 1) < 1 && cal2.cases.some((c) => c.invalidIds.includes("MET-DOES-NOT-EXIST")));
}

// Post-incident review from the incident's own records.
{
  const s = loaded.get("K")!;
  const a = results.get("K")!;
  const facts = factsFromRawContext(s.context);
  const slo = evaluateSlo({ rows: s.requests, services: config.services, policy, ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs });
  const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution: a });
  const sev = assignSeverity({ slo, blast, attribution: a });
  const events: ReviewEvent[] = [
    { atMs: firstFailure(s) + 60_000, type: "incident_detected", actor: "platform (system)", summary: `incident detected: ${slo.firing?.explanation ?? slo.decision}` },
    { atMs: s.evaluationMs, type: "cause_attributed", actor: "platform (system)", summary: a.summary },
  ];
  const pir = generatePostIncidentReview({ incidentId: "INC-K-1", title: s.title, events, attribution: a, slo: { decision: slo.decision, firingTier: slo.firing?.tier ?? null, burnLong: slo.firing?.long.burn ?? null, burnShort: slo.firing?.short.burn ?? null, budgetConsumedFraction: slo.budget.consumedFraction }, blast, severity: sev });
  console.log(pir.markdown.split("\n").slice(0, 14).map((l) => `  | ${l}`).join("\n"));
  check("review names the cause object and its out-of-Git source", !!a.cause && pir.markdown.includes(`${a.cause.objectKind}/${a.cause.objectName}`) && a.cause.changeEvent.kind === "revision" && pir.markdown.includes(a.cause.changeEvent.source));
  check("review timeline is ordered and includes the change and onset", pir.timeline.length >= 4 && pir.timeline.every((t, i) => i === 0 || pir.timeline[i - 1].at <= t.at));
  check("review cites only evidence ids that exist", pir.cause.evidence.length > 0 && pir.cause.evidence.every((e) => { const id = e.split(" — ")[0]; return s.metrics.some((m) => m.id === id) || s.logs.some((l) => l.id === id) || s.spans.some((x) => x.id === id); }));
  check("review has impact, ruled-out alternatives and action items", pir.impact.length > 0 && pir.ruledOut.length > 0 && pir.actionItems.length > 0 && /## Action items/.test(pir.markdown));
  const p = loaded.get("P")!;
  const pirP = generatePostIncidentReview({ incidentId: "INC-P-1", title: p.title, events: [], attribution: results.get("P")! });
  check("blind-spot review states insufficient evidence and keeps leads as unknowns", /insufficient evidence/i.test(pirP.cause.statement) && pirP.unknowns.some((u) => /^Lead:/.test(u)));
}

// Operator corrections: recorded on one incident, reused on a later one.
const runCorrections = async () => {
  const store = new InMemoryCorrectionStore();
  const s = loaded.get("K")!;
  const first = results.get("K")!;
  const alt = first.candidates.find((c) => c.rank > 1 && c.fit !== "none");
  check("incident 1 (K): rules rank an out-of-Git alternative below the cause", !!alt && !!first.cause);
  if (!alt || !first.cause) return;
  await store.record({
    id: "COR-1",
    incidentId: "INC-K-1",
    kind: "attribution_corrected",
    actor: { id: "nadia.rahman@kolapata.example", role: "service-owner" },
    atMs: s.evaluationMs + 30 * 60_000,
    rationale: `${alt.revision.objectName} makes each write hold a DB connection far longer; the pool change alone stays within headroom`,
    match: { mode: first.mechanism!.mode, upstream: first.mechanism!.upstream },
    correctCause: { objectKind: alt.revision.objectKind, objectName: alt.revision.objectName, field: alt.revision.field },
  });
  await store.record({
    id: "COR-2",
    incidentId: "INC-B-1",
    kind: "exclusion_explained",
    actor: { id: "rakib.hasan@kolapata.example", role: "sre-on-call" },
    atMs: s.evaluationMs + 31 * 60_000,
    rationale: "canary traffic is real users but owned by the rollout",
    match: {},
    exclusion: { ruleId: "canary", note: "Canary failures are real user failures; report them as canary health, not in the edge SLI." },
  });
  // A later incident with the same mechanism (the same fixture, attributed afresh).
  const later = attributeOn(s);
  const corrections = await store.list();
  const { attribution: reused, applied } = applyCorrections(later, corrections);
  for (const x of applied) console.log(`  correction reuse: ${x.explanation}`);
  const beforeTop = later.candidates[0].revision;
  check("later decision visibly changed: the corrected candidate is now ranked first", reused.candidates[0].revision.id === alt.revision.id && beforeTop.id !== alt.revision.id);
  check("the cause changed and names the correction", reused.cause?.objectName === alt.revision.objectName && applied.some((x) => x.correctionId === "COR-1" && x.effect === "cause_changed") && /COR-1/.test(reused.summary));
  check("the input attribution is not mutated", later.candidates[0].revision.id === beforeTop.id && later.cause?.objectName === first.cause.objectName);
  // A correction never overrides the evidence: on L the only change does not fit the mechanism.
  const l = results.get("L")!;
  const lc = l.candidates[0];
  const { applied: noEffect, attribution: lAfter } = applyCorrections(l, [{ ...corrections[0], id: "COR-3", match: { mode: l.mechanism!.mode, upstream: l.mechanism!.upstream }, correctCause: { objectKind: lc.revision.objectKind, objectName: lc.revision.objectName } }]);
  check("a correction cannot promote a change the evidence rules out", noEffect[0]?.effect === "no_effect" && lAfter.kind === l.kind && lAfter.cause === null, noEffect[0]?.explanation);
  // A correction for a different mechanism does nothing (scenario A, pool overflow).
  const aRes = attributeOn(loaded.get("A")!);
  const { applied: none } = applyCorrections(aRes, corrections);
  check("a correction for another mechanism does not touch an unrelated incident", none.length === 0);
  // Exclusion explanation reused on a later SLO evaluation (scenario B, canary).
  const b = loaded.get("B")!;
  const sloB = evaluateSlo({ rows: b.requests, services: config.services, policy, ladder: config.burnLadder, nowMs: b.evaluationMs, dataStartMs: b.windowStartMs });
  const { exclusions, applied: exApplied } = explainExclusionsWithCorrections(sloB.exclusions, corrections);
  const canary = exclusions.find((e) => e.ruleId === "canary");
  check("an exclusion explained on one incident is shown on the next evaluation", !!canary && canary.operatorNotes.length === 1 && exApplied.length === 1 && canary.removed > 0, exApplied[0]?.explanation);
};

runCorrections().then(() => {
  console.log(`\n${failures === 0 ? "ALL ADVANCED CHECKS PASSED" : `${failures} ADVANCED CHECK(S) FAILED`} (fixtures: ${fixturesRoot}, seed ${advIndex.seed})`);
  process.exit(failures === 0 ? 0 : 1);
});
