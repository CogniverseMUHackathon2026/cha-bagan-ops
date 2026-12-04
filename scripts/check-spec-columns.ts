// Spec-column check (Appendix A.2): the official request observation has eight columns. Every scenario is
// attributed twice — once as shipped (with the team-added status_code, response_flags, request_id,
// merchant_id and pod columns) and once cut down in memory to the eight Appendix A columns — and the two
// runs must agree on kind, cause, mode, segment, severity and the user-visible numbers. The cut-down run must
// also record which evidence path determined the mode.
// A second, stricter pass also drops the non-spec context block and revision fields (source, author_kind,
// merged_by, merged_at, synced_at); there kind and cause are asserted for every scenario and the mode for the
// baseline A–H (Part II scenarios declare blind spots such as P's access-log format in that context).
// Run: pnpm exec tsx scripts/check-spec-columns.ts [fixturesRoot]

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { evaluateSlo, sloPolicyFor, type PlatformConfig } from "../packages/core/src/index";
import { attribute, factsFromRawContext, type AttributionResult } from "../packages/core/src/attribution/index";
import { assignSeverity, measureBlastRadius } from "../packages/core/src/impact/index";
import { parseScenario, type ScenarioData } from "../packages/adapters/src/fixtures/loadScenario";

const root = resolve(import.meta.dirname, "..");
const fixturesRoot = resolve(process.argv[2] ?? resolve(root, "fixtures"));
const config = JSON.parse(readFileSync(resolve(root, "config/platform.json"), "utf-8")) as PlatformConfig;
const policy = sloPolicyFor(config, "payments-api");

export const APPENDIX_A_COLUMNS = ["timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected", "latency_ms"];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = any;

/** Cut a scenario document down to the Appendix A request columns (and, when strict, drop non-spec context and revision fields). */
export function stripToSpec(doc: Doc, strict: boolean): Doc {
  const d = structuredClone(doc);
  const cols: string[] = d.request_observations.columns;
  const idx = APPENDIX_A_COLUMNS.map((c) => cols.indexOf(c));
  d.request_observations = { columns: APPENDIX_A_COLUMNS, rows: d.request_observations.rows.map((r: unknown[]) => idx.map((i) => (i < 0 ? null : r[i]))) };
  if (strict) {
    d.context = {};
    for (const r of d.config_revisions ?? []) for (const k of ["source", "author_kind", "merged_by", "merged_at", "synced_at"]) delete r[k];
  }
  return d;
}

interface Outcome {
  att: AttributionResult;
  severity: string;
  userRate: number;
  attemptsPerFailed: number | null;
  subset: string | null;
}

function run(s: ScenarioData): Outcome {
  const facts = factsFromRawContext(s.context);
  const slo = evaluateSlo({ rows: s.requests, services: config.services, policy, ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs });
  const att = attribute({
    requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, revisions: s.revisions, facts,
    services: config.services, dependencies: config.dependencies, safety: config.safety, evaluationMs: s.evaluationMs,
  });
  const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution: att });
  const sev = assignSeverity({ slo, blast, attribution: att });
  return { att, severity: sev.severity, userRate: blast.userVisible.errorRate, attemptsPerFailed: blast.amplification.attemptsPerFailedRequest, subset: blast.subset ? `${blast.subset.kind}:${blast.subset.name}` : null };
}

const causeKey = (a: AttributionResult) => {
  const c = a.cause;
  if (!c) return "-";
  const ev = c.changeEvent.kind === "revision" ? c.changeEvent.commitSha : "runtime";
  return `${c.objectKind}/${c.objectName} ${c.field} ${c.previousValue}→${c.currentValue} @${ev}`;
};
const near = (x: number | null, y: number | null) => (x === null || y === null ? x === y : Math.abs(x - y) < 1e-9);

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`    ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};

const indexes = ["index.json", "advanced/index.json", "advanced/variants/index.json"].map((p) => resolve(fixturesRoot, p)).filter(existsSync);
let scenarios = 0;
for (const indexPath of indexes) {
  const baseline = indexPath === resolve(fixturesRoot, "index.json");
  const index = JSON.parse(readFileSync(indexPath, "utf-8"));
  for (const sc of index.scenarios) {
    const doc = JSON.parse(readFileSync(resolve(fixturesRoot, sc.file), "utf-8"));
    if (!doc.request_observations) continue;
    scenarios++;
    const full = run(parseScenario(doc));
    const spec = run(parseScenario(stripToSpec(doc, false)));
    const strict = run(parseScenario(stripToSpec(doc, true)));
    const f = full.att;
    const s = spec.att;
    const t = strict.att;
    console.log(`\n=== ${sc.id}: ${sc.title}`);
    console.log(`  full  : ${f.kind} · mode ${f.mechanism?.mode ?? "-"} · ${full.severity} · ${causeKey(f)}`);
    console.log(`  spec  : ${s.kind} · mode ${s.mechanism?.mode ?? "-"} · ${spec.severity} · ${causeKey(s)}`);
    console.log(`  strict: ${t.kind} · mode ${t.mechanism?.mode ?? "-"} · ${strict.severity} · ${causeKey(t)}`);
    if (s.modeInference?.note) console.log(`  inference: ${s.modeInference.note}`);
    if (s.podInference) console.log(`  pod: ${s.podInference.note}`);

    check("spec columns: same kind and status", s.kind === f.kind && s.status === f.status, `${s.kind}/${s.status} vs ${f.kind}/${f.status}`);
    check("spec columns: same cause (object, field, values, commit)", causeKey(s) === causeKey(f), causeKey(s));
    check("spec columns: same mode, segment and pod", s.mechanism?.mode === f.mechanism?.mode && s.mechanism?.segment === f.mechanism?.segment && (s.mechanism?.pod ?? null) === (f.mechanism?.pod ?? null), `${s.mechanism?.mode}/${s.mechanism?.segment}/${s.mechanism?.pod}`);
    check("spec columns: same mode counts", JSON.stringify(s.modes.map((m) => [m.mode, m.attempts, m.userVisible])) === JSON.stringify(f.modes.map((m) => [m.mode, m.attempts, m.userVisible])));
    check("spec columns: same severity and subset", spec.severity === full.severity && spec.subset === full.subset, `${spec.severity} ${spec.subset ?? ""}`);
    check("spec columns: same user-visible rate and attempts per failed request", near(spec.userRate, full.userRate) && near(spec.attemptsPerFailed, full.attemptsPerFailed));
    check("spec columns: same related changes and external upstream", JSON.stringify(s.relatedChanges.map((c) => c.field)) === JSON.stringify(f.relatedChanges.map((c) => c.field)) && s.externalUpstream === f.externalUpstream);
    const failing = s.modes.reduce((n, m) => n + m.attempts, 0) - (s.modes.find((m) => m.mode === "rate_limited")?.attempts ?? 0);
    if (failing > 0) {
      check("spec columns: inference recorded (rows carry no flags)", !!s.modeInference?.rowsLackFlags && !!s.modeInference.note);
      if (s.modeInference?.applied) check(`spec columns: evidence path named (${s.modeInference.paths.join("+")})`, s.modeInference.paths.length > 0 && s.mechanismNotes.some((n) => /^Mode inferred from (metrics|logs|spans)/.test(n)));
    }
    check("full columns: no inference recorded", !f.modeInference && !f.podInference);
    check("strict: same kind and cause", t.kind === f.kind && causeKey(t) === causeKey(f), `${t.kind} ${causeKey(t)}`);
    // Part II scenarios declare blind spots (e.g. P's access-log format) in context, so only the baseline A–H must keep the mode.
    if (baseline) check("strict: same mode (baseline A–H)", t.mechanism?.mode === f.mechanism?.mode, `${t.mechanism?.mode}`);
  }
}

console.log(`\n${failures === 0 ? "ALL SPEC-COLUMN CHECKS PASSED" : `${failures} SPEC-COLUMN CHECK(S) FAILED`} (${scenarios} scenarios, fixtures: ${fixturesRoot})`);
process.exit(failures === 0 ? 0 : 1);
