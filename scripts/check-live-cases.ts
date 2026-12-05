// check-live-cases — break demo-mesh in several different ways, one at a time, and drive each through the real loop:
// break the real file → a LIVE incident blames that object → approve the roll-back → demo-mesh reverts the real file
// → measured recovery → RESOLVED. Each case restores its file at the end, whatever happened.
//
// Usage: pnpm check:live-cases [case ...]       (no case: all of them; see CASES below)
// Needs: pnpm dev, the worker and `pnpm mesh` running. Writes a JSON summary to reports/test-evidence/final/live-cases.json.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const root = resolve(import.meta.dirname, "..");
if (!process.env.LIVE_INGEST_TOKEN && existsSync(resolve(root, ".env"))) process.loadEnvFile(resolve(root, ".env"));
const TOKEN = process.env.LIVE_INGEST_TOKEN?.trim() || "";
const APPROVER_FOR_ROLE: Record<string, string> = {
  "platform-engineer": "platform-demo",
  "service-owner": "owner-demo",
  "sre-on-call": "sre-demo",
  "incident-manager": "manager-demo",
};

/* eslint-disable @typescript-eslint/no-explicit-any */
type Case = { id: string; what: string; file: string; kind: string; name: string; break: (text: string) => string };
const json = (edit: (j: any) => void) => (text: string) => {
  const j = JSON.parse(text);
  edit(j);
  return JSON.stringify(j, null, 2) + "\n";
};
const CASES: Case[] = [
  {
    id: "pool-cap", what: "DestinationRule maxConnections 200 → 1 (calls queue, then time out)",
    file: "demo-mesh/mesh/destinationrules/ledger-service.json", kind: "DestinationRule", name: "ledger-service",
    break: json((j) => { j.spec.trafficPolicy.connectionPool.tcp.maxConnections = 1; }),
  },
  {
    id: "route-timeout", what: "VirtualService payments→ledger timeout 3s → 50ms",
    file: "demo-mesh/mesh/virtualservices/payments-to-ledger.json", kind: "VirtualService", name: "payments-to-ledger",
    break: json((j) => { j.spec.http[0].timeout = "50ms"; }),
  },
  {
    id: "rate-limit", what: "EnvoyFilter edge rate limit 200/100 → 5/5 tokens",
    file: "demo-mesh/mesh/envoyfilters/edge-local-ratelimit.json", kind: "EnvoyFilter", name: "edge-local-ratelimit",
    break: json((j) => { j.spec.local_rate_limit.token_bucket.max_tokens = 5; j.spec.local_rate_limit.token_bucket.tokens_per_fill = 5; }),
  },
  {
    id: "db-pool", what: "ConfigMap ledger DB_POOL_SIZE 50 → 1 (ledger itself answers 503)",
    file: "demo-mesh/mesh/configmaps/ledger-service-config.json", kind: "ConfigMap", name: "ledger-service-config",
    break: json((j) => { j.data.DB_POOL_SIZE = "1"; }),
  },
  {
    id: "db-slow", what: "ConfigMap ledger DB_QUERY_MS 60 → 4000 (slow ledger, 504 at the route timeout)",
    file: "demo-mesh/mesh/configmaps/ledger-service-config.json", kind: "ConfigMap", name: "ledger-service-config",
    break: json((j) => { j.data.DB_QUERY_MS = "4000"; }),
  },
  {
    id: "code-bug", what: "ledger-service.mjs code change: every request answers 500",
    file: "demo-mesh/services/ledger-service.mjs", kind: "Deployment", name: "ledger-service",
    break: (t) => t.replace(/export async function handle\(req, ctx\) \{\r?\n/, "export async function handle(req, ctx) {\n  return { status: 500, body: { error: \"injected by check-live-cases\" } };\n"),
  },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Res = { status: number; json: any; text: string };
async function call(method: string, path: string, body?: unknown): Promise<Res> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let j: any = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json: j, text };
}
const brief = (r: Res) => `${r.status} ${r.json?.error ?? ""} ${(r.json?.message ?? r.text).toString().slice(0, 200)}`;
async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs: number, everyMs: number): Promise<T | null> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined) return v;
    if (Date.now() + everyMs > until) return null;
    await sleep(everyMs);
  }
}
const writeAtomic = (abs: string, text: string) => {
  const tmp = `${abs}.check-live.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, abs);
};
const isOpen = (i: any) => i.status !== "RESOLVED" && i.status !== "CLOSED";

const QUICK = process.argv.includes("--quick");
let restoreCurrent: (() => void) | null = null;
process.on("SIGINT", () => { restoreCurrent?.(); process.exit(130); });

async function runCase(c: Case) {
  const abs = resolve(root, c.file);
  const original = readFileSync(abs, "utf8");
  const r: any = { case: c.id, what: c.what, expected: `${c.kind}/${c.name}`, steps: {} as Record<string, string> };
  const step = (k: string, ok: boolean, detail: string) => {
    r.steps[k] = `${ok ? "PASS" : "FAIL"} ${detail}`;
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${k}: ${detail}`);
    return ok;
  };
  restoreCurrent = () => { if (readFileSync(abs, "utf8") !== original) writeAtomic(abs, original); };
  const t0 = Date.now();
  try {
    const before = await call("GET", "/api/incidents?scenario=LIVE");
    const seen = new Set((before.json?.incidents ?? []).map((i: any) => i.id));
    const broken = c.break(original);
    if (!step("break", broken !== original, c.what)) return r;
    writeAtomic(abs, broken);

    // Detect: any new open LIVE incident; then judge whether it blames the object we broke.
    const inc = await waitFor(async () => {
      const l = await call("GET", "/api/incidents?scenario=LIVE");
      const fresh = (l.json?.incidents ?? []).filter((i: any) => !seen.has(i.id) && isOpen(i));
      return fresh.find((i: any) => i.attributedCause?.objectKind === c.kind && i.attributedCause?.objectName === c.name)
        ?? (Date.now() - t0 > 150_000 ? fresh[0] : null);
    }, 210_000, 5_000);
    if (!step("incident opens", !!inc, inc ? `${inc.id} after ${Math.round((Date.now() - t0) / 1000)} s` : "no new LIVE incident in 210 s")) return r;
    r.incident = inc.id;
    const ac = inc.attributedCause;
    const blamed = ac ? `${ac.objectKind}/${ac.objectName} ${ac.field ?? ""} ${ac.previousValue ?? ""}→${ac.currentValue ?? ""}` : "(declined: needs human review)";
    r.blamed = blamed;
    if (!step("blames the edit", ac?.objectKind === c.kind && ac?.objectName === c.name, blamed)) return r;

    const detail = await waitFor(async () => {
      const d = await call("GET", `/api/incidents/${inc.id}`);
      return d.json?.plan?.actions?.length ? d : null;
    }, 30_000, 2_000);
    const plan = detail?.json?.plan;
    const action = plan?.actions?.find((a: any) => a.level === "roll_back");
    if (!step("plan has a roll-back", !!action, action ? `${action.id} "${action.title}"` : `actions: ${plan?.actions?.map((a: any) => a.level).join(", ")}`)) return r;

    const gate = plan.gates?.find((g: any) => g.actionId === action.id);
    const approver = (gate?.approverRole && APPROVER_FOR_ROLE[gate.approverRole]) || "platform-demo";
    if (gate?.decision?.outcome !== "execute") {
      const ap = await call("POST", `/api/incidents/${inc.id}/approvals`, {
        decision: "approve", action_id: action.id, plan_id: plan.id, actor: approver, note: `check-live-cases: roll back ${c.id}`,
      });
      if (!step("human approval", ap.status === 200, `${approver}: ${brief(ap)}`)) return r;
    }
    const exec = await call("POST", `/api/incidents/${inc.id}/actions`, { plan_id: plan.id, action_id: action.id, actor: "auto-agent", idempotency_key: `cases-${c.id}-${Date.now()}` });
    const order = exec.json?.liveRemediation;
    if (!step("execute → order", exec.status === 201 && !!order?.id, `${brief(exec)}${order ? ` order ${order.id}` : ""}`)) return r;
    const execAt = Date.now();

    const applied = await waitFor(async () => {
      const o = (await call("GET", `/api/live/remediations?feed=LIVE&incident=${encodeURIComponent(inc.id)}`)).json?.remediations?.find((x: any) => x.id === order.id);
      return o && o.status !== "pending" ? o : null;
    }, 60_000, 3_000);
    if (!step("demo-mesh applies it", applied?.status === "applied", applied ? `${applied.status}: ${applied.detail ?? ""}` : "still pending after 60 s")) return r;
    const now = readFileSync(abs, "utf8");
    step("real file restored", now === original || now.replace(/\r\n/g, "\n") === original.replace(/\r\n/g, "\n"),
      now === original ? "identical to before the break" : "differs from the original (partial revert; restored by this script at the end)");

    if (QUICK) {
      r.steps.RESOLVED = "SKIPPED --quick: recovery not waited for (incident left VERIFYING)";
      console.log("  SKIP  measured recovery (--quick)");
      return r;
    }
    await sleep(Math.max(0, execAt + 150_000 - Date.now()));
    let v: any = null;
    let last: Res | null = null;
    const until = Date.now() + 6 * 60_000;
    for (;;) {
      last = await call("POST", `/api/incidents/${inc.id}/verification`, { actor: "sre-demo" });
      v = last.json?.verification;
      if (last.status !== 200 || v?.recovered || v?.next !== "keep_watching" || Date.now() + 30_000 > until) break;
      await sleep(30_000);
    }
    if (!step("measured recovery", v?.recovered === true, `${v?.observation} causeRemoved=${v?.causeRemoved} symptomResolved=${v?.symptomResolved} · ${v?.reason ?? brief(last!)}`)) return r;
    const close = await call("POST", `/api/incidents/${inc.id}/closure`, { actor: "sre-demo", recovery: `check-live-cases ${c.id}: reverted by demo-mesh (${order.id}); error rate back under objective` });
    const d = await call("GET", `/api/incidents/${inc.id}`);
    step("RESOLVED", close.status === 200 && d.json?.incident?.status === "RESOLVED", `${d.json?.incident?.status} · ${Math.round((Date.now() - t0) / 1000)} s from break to close`);
    return r;
  } catch (e) {
    step("no unexpected error", false, e instanceof Error ? e.message : String(e));
    return r;
  } finally {
    restoreCurrent?.();
    restoreCurrent = null;
  }
}

async function main() {
  const want = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const cases = want.length ? CASES.filter((c) => want.includes(c.id)) : CASES;
  const results: any[] = [];
  for (const [n, c] of cases.entries()) {
    console.log(`\n== ${c.id}: ${c.what} ==`);
    const res = await runCase(c);
    res.pass = Object.values(res.steps).length > 0 && Object.values(res.steps).every((s: any) => String(s).startsWith("PASS") || (QUICK && String(s).startsWith("SKIPPED"))) && "RESOLVED" in res.steps;
    results.push(res);
    // Let the window clear of this case's failures before the next break.
    if (n < cases.length - 1) await sleep(QUICK ? 75_000 : 150_000);
  }
  const out = resolve(root, "reports/test-evidence/final/live-cases.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), base: BASE, results }, null, 2));
  console.log("\n== Summary ==");
  for (const r of results) console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.case}  ${r.incident ?? "-"}  blamed: ${r.blamed ?? "-"}`);
  process.exitCode = results.every((r) => r.pass) ? 0 : 1;
}
main();
