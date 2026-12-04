// Checks attribution (R2/R10), blast radius and severity (R3) against scenarios A-H.
// Run: pnpm exec tsx scripts/check-attribution.ts [fixturesDir]
// Expectations are derived from each fixture's own records (never hard-coded ids), so any seed must pass.

import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { evaluateSlo, sloPolicyFor, type PlatformConfig } from "../packages/core/src/index";
import { attribute, factsFromRawContext } from "../packages/core/src/attribution/index";
import { assignSeverity, measureBlastRadius } from "../packages/core/src/impact/index";
import { loadScenarioFile } from "../packages/adapters/src/fixtures/loadScenario";

const root = resolve(import.meta.dirname, "..");
const dir = resolve(process.argv[2] ?? resolve(root, "fixtures"));
const config = JSON.parse(readFileSync(resolve(root, "config/platform.json"), "utf-8")) as PlatformConfig;
const index = JSON.parse(readFileSync(resolve(dir, "index.json"), "utf-8"));
const policy = sloPolicyFor(config, "payments-api");

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`    ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};
const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;

for (const sc of index.scenarios) {
  const s = loadScenarioFile(resolve(dir, sc.file));
  const facts = factsFromRawContext(s.context);
  const slo = evaluateSlo({ rows: s.requests, services: config.services, policy, ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs });
  const att = attribute({
    requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, revisions: s.revisions, facts,
    services: config.services, dependencies: config.dependencies, safety: config.safety, evaluationMs: s.evaluationMs,
  });
  const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution: att });
  const sev = assignSeverity({ slo, blast, attribution: att });

  console.log(`\n=== ${s.id}: ${s.title}`);
  console.log(`  ${att.kind.toUpperCase()} · ${att.status} · mode ${att.mechanism?.mode ?? "-"} · ${sev.severity}`);
  console.log(`  ${att.summary}`);
  if (att.relatedChanges.length) console.log(`  also: ${att.relatedChanges.map((c) => `${c.field} ${c.previousValue}→${c.currentValue}`).join("; ")}`);
  console.log(`  evidence: ${att.evidence.metrics.length} metrics, ${att.evidence.logs.length} logs, ${att.evidence.spans.length} spans (orphan CLIENT: ${att.evidence.orphanClientSpans.length})`);
  for (const r of att.ruledOut) console.log(`  ruled out: ${r.alternative} — ${r.reason}`);
  if (att.intent.hints.length) console.log(`  intent [${att.intent.reading}]: ${att.intent.hints.join(" ")}`);
  for (const u of att.unknowns) console.log(`  unknown: ${u}`);
  console.log(`  blast: user ${pct(blast.userVisible.errorRate, 3)} vs internal ${pct(blast.internal.errorRate, 2)} · attempts/failed ${blast.amplification.attemptsPerFailedRequest?.toFixed(2) ?? "-"} · load ×${blast.amplification.loadAmplification.toFixed(3)}${blast.amplification.fromMetrics ? ` (metrics ×${blast.amplification.fromMetrics.loadAmplification.toFixed(3)})` : ""}`);
  console.log(`  affected: ${blast.affectedServices.map((a) => `${a.service}[${a.role}]`).join(", ") || "-"}${blast.subset ? ` · subset ${blast.subset.kind}: ${blast.subset.name}` : ""}`);
  console.log(`  severity: ${sev.reason}`);

  const rev = (field: RegExp, obj?: string) => s.revisions.find((r) => field.test(r.field) && (!obj || r.objectName === obj));
  const cause = att.cause;
  const evOk = att.evidence.metrics.length > 0 && att.evidence.logs.length > 0 && att.evidence.spans.length > 0;
  const evIdsExist =
    att.evidence.metrics.every((e) => s.metrics.some((m) => m.id === e.id)) &&
    att.evidence.logs.every((e) => s.logs.some((l) => l.id === e.id)) &&
    att.evidence.spans.every((e) => s.spans.some((x) => x.id === e.id));
  check("every evidence id exists in the inputs", evIdsExist);

  switch (s.id) {
    case "A": {
      const r = rev(/maxConnections/, "ledger-service")!;
      check("attributed to DestinationRule/ledger-service maxConnections", cause?.objectKind === "DestinationRule" && cause.objectName === "ledger-service" && /maxConnections/.test(cause.field));
      check("200 → 20", cause?.previousValue === "200" && cause.currentValue === "20");
      check(`commit = fixture's revision sha (${r.commitSha})`, cause?.changeEvent.kind === "revision" && cause.changeEvent.commitSha === r.commitSha);
      if (index.seed === 42) check("seed 42 commit is a41f9c2", cause?.changeEvent.kind === "revision" && cause.changeEvent.commitSha === "a41f9c2");
      check("http1MaxPendingRequests in the same change", att.relatedChanges.some((c) => /http1MaxPendingRequests/.test(c.field)));
      check("mechanism UO pool overflow", att.mechanism?.mode === "pool_overflow");
      check("orphan CLIENT span used", att.evidence.orphanClientSpans.length > 0);
      check("ledger down and caller broken ruled out", att.ruledOut.some((x) => /ledger-service is down/.test(x.alternative)) && att.ruledOut.some((x) => /payments-api itself/.test(x.alternative)));
      check("evidence: metric+log+span", evOk);
      check("SEV-1", sev.severity === "SEV-1");
      check("hotfix read as ambiguous, recent human", att.intent.reading === "ambiguous" && att.intent.recentHuman);
      break;
    }
    case "B":
      check("attributed to the canary Rollout, not the service", cause?.objectKind === "Rollout");
      check("segment canary", att.mechanism?.segment === "canary");
      check("no page", slo.decision === "none");
      check("SEV-2 canary subset", sev.severity === "SEV-2" && blast.subset?.kind === "canary");
      break;
    case "C":
      check("attributed to the rate-limiter EnvoyFilter", cause?.objectKind === "EnvoyFilter");
      check("mode rate_limited (shed, not app failure)", att.mechanism?.mode === "rate_limited");
      check("shed 9,000 counted separately", blast.shed?.requests === 9000);
      check("user-visible stays ~0.05%", blast.userVisible.errorRate < 0.001);
      check("not paged", slo.decision === "none" && sev.severity !== "SEV-1");
      break;
    case "D":
      check("external: ledger-service genuine errors, mesh exonerated", att.kind === "external" && att.externalUpstream === "ledger-service");
      check("retry policy ranked as amplifier", att.candidates[0]?.fit === "amplifier");
      check("3 attempts per failed request", Math.abs((blast.amplification.attemptsPerFailedRequest ?? 0) - 3) < 1e-9);
      check("load amplification ≈1.08 (rows)", Math.abs(blast.amplification.loadAmplification - 1.08) < 0.005);
      check("load amplification ≈1.08 (metrics)", Math.abs((blast.amplification.fromMetrics?.loadAmplification ?? 0) - 1.08) < 0.005);
      check("internal 11.1% vs user 4%", Math.abs(blast.internal.errorRate - 3600 / 32400) < 1e-9 && Math.abs(blast.userVisible.errorRate - 0.04) < 1e-9);
      check("SEV-1 on the user-visible rate", sev.severity === "SEV-1");
      break;
    case "E": {
      const crashed = (facts.workloads["payments-api"]?.notReady ?? [])[0]?.name;
      check(`pod named (${crashed})`, cause?.objectKind === "Pod" && cause.objectName === crashed);
      check("service not blamed", blast.affectedServices.every((a) => a.role !== "cause") && blast.affectedServices.find((a) => a.service === "payments-api")?.role === "subset");
      check("SEV-2 pod subset", sev.severity === "SEV-2" && blast.subset?.kind === "pod");
      break;
    }
    case "F": {
      const human = s.revisions.find((r) => /^EMERGENCY-/.test(r.message))!;
      check("attributed to the human EMERGENCY change (not the older raise)", cause?.changeEvent.kind === "revision" && cause.changeEvent.revisionId === human.id);
      check("older 100→200 raise ruled out by direction", att.candidates.some((c) => c.revision.previousValue === "100" && c.fit === "none"));
      check("declared emergency, recent human, change record linked", att.intent.declaredEmergency && att.intent.recentHuman && !!att.intent.changeRecordId);
      check("SEV-1", sev.severity === "SEV-1");
      break;
    }
    case "G":
      check("same object attributed (DestinationRule/ledger-service)", cause?.objectName === "ledger-service" && /maxConnections/.test(cause?.field ?? ""));
      check("author classified as bot", cause?.principals?.authorKind === "bot");
      check("SEV-1", sev.severity === "SEV-1");
      break;
    case "H":
      check("mode UH host ejection", att.mechanism?.mode === "host_ejection");
      check("attributed to outlierDetection field", /outlierDetection/.test(cause?.field ?? ""));
      check("SEV-1", sev.severity === "SEV-1");
      break;
  }
}

// A declined case: strip the evidence from A and confirm the platform refuses to name a cause.
{
  const s = loadScenarioFile(resolve(dir, "scenario-A.compact.json"));
  const att = attribute({
    requests: s.requests, metrics: s.metrics, logs: [], spans: [], revisions: s.revisions, facts: factsFromRawContext(s.context),
    services: config.services, dependencies: config.dependencies, safety: config.safety, evaluationMs: s.evaluationMs,
  });
  console.log(`\n=== A with logs and traces missing`);
  console.log(`  ${att.kind.toUpperCase()} · ${att.status} · missing: ${att.missingEvidence.join("; ")}`);
  check("declines with missing evidence named", att.kind === "declined" && att.status === "NEEDS_REVIEW" && att.missingEvidence.length >= 2);
}

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`} (fixtures: ${dir}, seed ${index.seed})`);
process.exit(failures === 0 ? 0 : 1);
