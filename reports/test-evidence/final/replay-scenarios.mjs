// Final replay of scenarios A–R through the real API: POST /api/scenarios/{id}/play, then the persisted incident.
// Writes one JSON per scenario to ./scenarios/ and a summary CSV (scenarios.csv) next to this file.
// Usage: node reports/test-evidence/final/replay-scenarios.mjs [BASE_URL]
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = (process.argv[2] ?? "http://localhost:3000").replace(/\/$/, "");
const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "scenarios");
mkdirSync(out, { recursive: true });
const IDS = "ABCDEFGHIJKLMNOPQR".split("");
const json = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t.slice(0, 500) }; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = [["scenario", "play_status", "run_id", "incident_id", "status", "severity", "failure_mode", "attributed_cause", "first_action", "sources_searched", "latency_sli", "correlation", "post_remediation"]];
const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;

for (const id of IDS) {
  const t0 = Date.now();
  const play = await fetch(`${BASE}/api/scenarios/${id}/play`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actor: "sre-demo" }) });
  const pj = await json(play);
  const incId = pj.incident?.id;
  let detail = null;
  let plans = null;
  if (incId) {
    // Poll until the incident's status is stable across two reads.
    let last = "";
    for (let i = 0; i < 10; i++) {
      detail = await json(await fetch(`${BASE}/api/incidents/${incId}`));
      const s = detail.incident?.status ?? detail.status ?? "";
      if (s && s === last) break;
      last = s;
      await sleep(1500);
    }
    plans = await json(await fetch(`${BASE}/api/incidents/${incId}/plans`));
  }
  writeFileSync(join(out, `${id}.json`), JSON.stringify({ play: pj, detail, plans }, null, 2));
  const inc = detail?.incident ?? detail ?? {};
  const cause = detail?.attributedCause ?? inc.attributedCause;
  const plan = detail?.plan ?? inc.plan ?? plans?.plans?.[0];
  const a = detail?.attribution?.analysis ?? {};
  rows.push([
    id, play.status, pj.run?.id, incId, inc.status, inc.severity,
    detail?.attribution?.mechanism?.mode ?? detail?.indicator?.failureMode ?? inc.failureMode ?? "",
    cause ? `${cause.objectKind}/${cause.objectName} ${cause.field ?? ""} ${cause.previousValue ?? ""}->${cause.currentValue ?? ""}` : "(declined)",
    plan?.actions?.[0]?.title ?? plan?.actions?.[0]?.level ?? "",
    Array.isArray(a.sourcesSearched) ? a.sourcesSearched.length : "",
    detail?.indicator?.latency ? (detail.indicator.latency.verdict ?? "present") : "",
    detail?.correlation ? (detail.correlation.alerts?.length ?? "present") : "",
    detail?.postRemediation ? (detail.postRemediation.verdict ?? "present") : "",
  ]);
  console.log(`${id} play=${play.status} ${Date.now() - t0}ms inc=${incId} status=${inc.status} sev=${inc.severity}`);
}
writeFileSync(join(here, "scenarios.csv"), rows.map((r) => r.map(q).join(",")).join("\n") + "\n");
