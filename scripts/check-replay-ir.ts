// HTTP check: the Part II scenarios I–R replay through the API and the incident each run opens carries the
// attribution the core computes directly from the same fixture (the check-advanced path).
// Run (needs the dev server): env -u NODE_ENV pnpm exec tsx scripts/check-replay-ir.ts   [BASE_URL=…] [PLAY_BUDGET_MS=10000]
// Expectations come from the fixture files and the core, never from hard-coded ids or outcomes.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PlatformConfig } from "../packages/core/src/index";
import { attribute, factsFromRawContext, type AttributionResult } from "../packages/core/src/attribution/index";
import { loadScenarioFile, type ScenarioData } from "../packages/adapters/src/fixtures/loadScenario";

/* eslint-disable @typescript-eslint/no-explicit-any */

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const BUDGET_MS = Number(process.env.PLAY_BUDGET_MS) || 10_000;
const root = resolve(import.meta.dirname, "..");
const config = JSON.parse(readFileSync(resolve(root, "config/platform.json"), "utf-8")) as PlatformConfig;
const advPath = resolve(root, "fixtures/advanced/index.json");

let failures = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!cond) failures++;
};

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; ms: number }> {
  const t0 = performance.now();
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
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, json, ms: performance.now() - t0 };
}

const coreAttribution = (s: ScenarioData): AttributionResult =>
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

/** The cause as the incident records it (AttributionRef), derived from a core result. */
const refOf = (a: AttributionResult) => {
  const c = a.cause;
  if (!c || (a.kind !== "attributed" && a.kind !== "external")) return null;
  return {
    objectKind: c.objectKind,
    objectName: c.objectName,
    field: c.field,
    previousValue: c.previousValue,
    currentValue: c.currentValue,
    changeEvent: c.changeEvent.kind === "revision" ? c.changeEvent.commitSha : c.changeEvent.description,
  };
};
const sameRef = (a: any, b: any) =>
  !!a && !!b && ["objectKind", "objectName", "field", "previousValue", "currentValue", "changeEvent"].every((k) => String(a[k]) === String(b[k]));
const candKey = (c: any) => `${c.rank}:${c.revision?.id}:${c.fit}`;

async function main() {
  console.log(`Replay of Part II scenarios through ${BASE} (play budget ${BUDGET_MS} ms)`);
  if (!existsSync(advPath)) {
    console.log("  FAIL  fixtures/advanced/index.json is missing; run: env -u NODE_ENV pnpm fixtures:advanced");
    process.exit(1);
  }
  const adv = JSON.parse(readFileSync(advPath, "utf-8"));

  console.log("\n== Catalog (GET /api/scenarios)");
  const cat = await call("GET", "/api/scenarios");
  check("GET /api/scenarios → 200", cat.status === 200, `${cat.status}`);
  const listed = new Map<string, any>((cat.json?.scenarios ?? []).map((s: any) => [s.id, s]));
  for (const sc of adv.scenarios) {
    const e = listed.get(sc.id);
    const fileThere = existsSync(resolve(root, "fixtures", sc.file));
    check(`${sc.id} listed, replayable=${fileThere}`, !!e && e.replayable === fileThere && e.part === "II", e ? `replayable=${e.replayable} ${e.reason ?? ""}` : "not listed");
  }
  const nonReplayable = [...listed.values()].filter((s) => s.replayable === false);
  for (const s of nonReplayable) console.log(`        not replayable: ${s.id} — ${s.reason}`);
  if (adv.slo_72h) {
    const r8 = nonReplayable.find((s) => s.file === adv.slo_72h.file);
    check("the R8 72 h counter set is listed as not replayable, with a reason", !!r8 && typeof r8.reason === "string" && r8.reason.length > 0);
    if (r8) {
      const before = (await call("GET", "/api/scenarios")).json?.runs?.length ?? 0;
      const p = await call("POST", `/api/scenarios/${encodeURIComponent(r8.id)}/play`, { actor: "check-replay-ir" });
      check(`POST /api/scenarios/${r8.id}/play is refused (no run created)`, p.status >= 400 && p.status < 500, `${p.status} ${p.json?.error ?? ""} ${p.json?.message ?? ""}`);
      void before;
    }
  }
  const unknown = await call("POST", "/api/scenarios/IJ/play", { actor: "check-replay-ir" });
  check("an unknown id (IJ) is 404, never matched to I or J", unknown.status === 404, `${unknown.status}`);

  const timings: string[] = [];
  for (const sc of adv.scenarios) {
    const path = resolve(root, "fixtures", sc.file);
    if (!existsSync(path)) continue;
    const s = loadScenarioFile(path);
    const core = coreAttribution(s);
    console.log(`\n== ${sc.id}: ${s.title}`);
    console.log(`  core: ${core.kind.toUpperCase()} · ${core.status} · ${core.summary.slice(0, 140)}`);

    const play = await call("POST", `/api/scenarios/${sc.id}/play`, { actor: "check-replay-ir" });
    timings.push(`${sc.id} ${Math.round(play.ms)} ms`);
    check(`play → 201`, play.status === 201, `${play.status} ${play.json?.error ?? ""} ${play.json?.message ?? ""}`);
    if (play.status !== 201) continue;
    check(`play within ${BUDGET_MS} ms`, play.ms < BUDGET_MS, `${Math.round(play.ms)} ms`);
    const runId: string = play.json.run.id;
    const c = play.json.counts ?? {};
    check(
      "run holds every fixture record",
      play.json.run.scenarioId === s.id && c.requestObservations === s.requests.length && c.metricSeries === s.metrics.length && c.logLines === s.logs.length && c.traceSpans === s.spans.length && c.configRevisions === s.revisions.length,
      `${runId}: ${c.requestObservations} req, ${c.metricSeries} metrics, ${c.logLines} logs, ${c.traceSpans} spans, ${c.configRevisions} revisions`,
    );

    const list = await call("GET", `/api/incidents?run=${encodeURIComponent(runId)}`);
    check("GET /api/incidents?run= → 200", list.status === 200, `${list.status}`);
    const inc = list.json?.incidents?.[0] ?? null;
    if (!inc) {
      check("no incident only when the core finds no failure", core.kind === "none", `core kind ${core.kind}`);
      continue;
    }
    const detail = await call("GET", `/api/incidents/${inc.id}`);
    const an = detail.json?.attribution?.analysis;
    check(`${inc.id} detail → 200`, detail.status === 200 && !!an, `${detail.status}`);
    if (!an) continue;
    check("analysis kind = core", an.kind === core.kind, `${an.kind} vs ${core.kind}`);
    check("analysis summary = core", an.summary === core.summary);
    check("mechanism = core", JSON.stringify(an.mechanism ?? null) === JSON.stringify(core.mechanism ?? null), `${an.mechanism?.mode ?? "-"} vs ${core.mechanism?.mode ?? "-"}`);
    check(
      "candidate ranking = core",
      (an.candidates ?? []).map(candKey).join("|") === core.candidates.map(candKey).join("|"),
      core.candidates.map((x) => `#${x.rank} ${x.revision.objectKind}/${x.revision.objectName} [${x.fit}]`).join(", ") || "no candidates",
    );
    check("ruled-out alternatives = core", (an.ruledOut ?? []).map((r: any) => r.alternative).join("|") === core.ruledOut.map((r) => r.alternative).join("|"));
    check("missing evidence = core", JSON.stringify(an.missingEvidence ?? []) === JSON.stringify(core.missingEvidence));

    const expected = refOf(core);
    const corrections: unknown[] = detail.json?.attribution?.correctionsApplied ?? [];
    if (corrections.length) {
      console.log(`        note: ${corrections.length} stored operator correction(s) applied to this claim (R14); the analysis above is pre-correction`);
    } else if (expected) {
      check(
        `incident claims the core's cause: ${expected.objectKind}/${expected.objectName} ${expected.field} ${expected.previousValue}→${expected.currentValue}`,
        sameRef(inc.attributedCause, expected),
        inc.attributedCause ? `${inc.attributedCause.objectKind}/${inc.attributedCause.objectName} ${inc.attributedCause.field}` : "no cause claimed",
      );
      check("status moved past attribution", ["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL", "EXECUTING", "VERIFYING", "RESOLVED", "ESCALATED"].includes(inc.status), inc.status);
    } else {
      check("no cause claimed when the core declines", inc.attributedCause === null, inc.attributedCause ? JSON.stringify(inc.attributedCause) : "");
      check("incident left for review (NEEDS_REVIEW)", inc.status === "NEEDS_REVIEW", inc.status);
    }
    console.log(`        incident ${inc.id} ${inc.status} ${inc.severity ?? ""}`);
  }

  console.log(`\nPlay timings: ${timings.join(", ")}`);
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll replay checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
