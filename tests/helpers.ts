// Shared test helpers: repository paths, configuration, cached fixture loading and small builders.
// Tests read fixtures through the real anti-corruption layer (loadScenarioFile), never by hand.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadPlatformConfig, loadScenarioFile, type ScenarioData } from "@ops/adapters";
import type { Actor, AgentEvidenceBundle, Clock, ConfigRevision, EventContext, PlatformConfig } from "@ops/core";

export const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
export const repo = (...p: string[]) => resolve(ROOT, ...p);

export const config: PlatformConfig = loadPlatformConfig(repo("config/platform.json"));
export const fixtureIndex = JSON.parse(readFileSync(repo("fixtures/index.json"), "utf-8")) as {
  seed: number;
  scenarios: { id: string; file: string; title: string }[];
};
/** The statement's printed numbers (and the errata) hold for the shipped seed. Other seeds are checked by derivation only. */
export const SHIPPED_SEED = fixtureIndex.seed === 42;

const cache = new Map<string, ScenarioData>();
export function scenario(id: string): ScenarioData {
  const hit = cache.get(id);
  if (hit) return hit;
  const base = fixtureIndex.scenarios.find((s) => s.id === id)?.file ?? `scenario-${id}.compact.json`;
  const candidates = [repo("fixtures", base), repo("fixtures/advanced", `scenario-${id}.compact.json`)];
  const path = candidates.find((p) => existsSync(p));
  if (!path) throw new Error(`fixture for scenario ${id} not found`);
  const data = loadScenarioFile(path);
  cache.set(id, data);
  return data;
}

export const MIN = 60_000;

export const human: Actor = { id: "sre-demo", role: "sre-on-call", kind: "human" };
export const agentActor: Actor = { id: "agent", role: "agent", kind: "agent" };
export const system: Actor = { id: "platform", role: "platform", kind: "system" };

/** Deterministic ids and a fixed clock, so event streams are reproducible. */
export function eventCtx(nowMs: number, prefix = "EV"): EventContext & { advance(ms: number): void } {
  let seq = 0;
  const ctx = {
    nowMs,
    newId: () => `${prefix}-${String(++seq).padStart(4, "0")}`,
    advance(ms: number) {
      ctx.nowMs += ms;
    },
  };
  return ctx;
}

/** A clock that moves forward a little on every read (like the check scripts use). */
export function steppingClock(startMs: number, stepMs = 3): Clock {
  let t = startMs;
  return { now: () => (t += stepMs) };
}

export function revision(p: Partial<ConfigRevision> = {}): ConfigRevision {
  const now = Date.parse("2026-12-03T02:05:00+06:00");
  return {
    id: "CFG-014",
    source: "git",
    repository: "infra/mesh",
    path: "destinationrules/ledger-service.yaml",
    objectKind: "DestinationRule",
    objectName: "ledger-service",
    field: "trafficPolicy.connectionPool.tcp.maxConnections",
    previousValue: "200",
    currentValue: "20",
    commitSha: "a41f9c2",
    author: "farhana.akter@kolapata.example",
    authorKind: "human",
    mergedBy: "rakib.hasan@kolapata.example",
    committedAtMs: now - 8 * MIN,
    mergedAtMs: now - 7 * MIN,
    syncedAtMs: now - 6 * MIN,
    message: "hotfix: cap ledger upstream connections during freeze",
    isEmergency: false,
    ...p,
  };
}

/** Evidence bundle the agent would build for a scenario (same shape and symptom rule as core/agent/loop.ts). */
export function bundleFor(data: ScenarioData, evidence: Pick<AgentEvidenceBundle, "metrics" | "logs" | "spans" | "changes">): AgentEvidenceBundle {
  const errorsByFlag: Record<string, number> = {};
  const errorsByStatus: Record<string, number> = {};
  for (const m of data.metrics) {
    if (m.name !== "http_requests_errors_total" || m.labels.reporter !== "gateway-edge" || m.labels.rollout === "canary") continue;
    errorsByFlag[m.labels.response_flags ?? "-"] = (errorsByFlag[m.labels.response_flags ?? "-"] ?? 0) + m.value;
    errorsByStatus[m.labels.status ?? "?"] = (errorsByStatus[m.labels.status ?? "?"] ?? 0) + m.value;
  }
  return {
    incidentId: `INC-${data.id}`,
    evaluationMs: data.evaluationMs,
    symptom: { service: symptomServiceOf(data), errorsByFlag, errorsByStatus },
    ...evidence,
    facts: data.context,
    services: config.services.map((s) => ({ id: s.id, owner: s.owner, edgePath: s.edgePath })),
    emergencyPattern: config.safety.emergencyPattern,
    injectionFlags: [],
  };
}

export function symptomServiceOf(data: ScenarioData): string {
  const edge = data.metrics
    .filter((m) => m.name === "http_requests_errors_total" && m.labels.reporter === "gateway-edge")
    .sort((a, b) => b.value - a.value)[0];
  return edge?.labels.service ?? "unknown";
}

/**
 * Imports a module another lane is still building. Returns the module, or the reason it cannot be used, so the
 * test can skip with that reason instead of failing the whole run.
 */
export async function optionalModule<T>(relPath: string): Promise<{ mod: T | null; reason: string }> {
  const abs = repo(relPath);
  if (!existsSync(abs)) return { mod: null, reason: `${relPath} does not exist yet` };
  try {
    return { mod: (await import(/* @vite-ignore */ pathToFileURL(abs).href)) as T, reason: "" };
  } catch (e) {
    return { mod: null, reason: `${relPath} failed to load: ${(e as Error).message.split("\n")[0]}` };
  }
}

/** Postgres for contract/replay tests: an isolated database so test runs never show up in the demo UI. */
export const ADMIN_DATABASE_URL = process.env.DATABASE_URL ?? "postgres://ops:ops@localhost:5433/chabagan";
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? ADMIN_DATABASE_URL.replace(/\/([^/?]+)(\?.*)?$/, (_m, db: string, q = "") => `/${db}_test${q}`);

/** True when a TCP connection to the Postgres host:port succeeds within 1.5 s. */
export async function postgresReachable(url = ADMIN_DATABASE_URL): Promise<boolean> {
  const { hostname, port } = new URL(url);
  const net = await import("node:net");
  return new Promise((done) => {
    const sock = net.connect({ host: hostname || "localhost", port: Number(port || 5432) });
    const finish = (ok: boolean) => {
      sock.destroy();
      done(ok);
    };
    sock.setTimeout(1500, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}
