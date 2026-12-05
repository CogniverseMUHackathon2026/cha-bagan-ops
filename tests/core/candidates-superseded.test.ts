// Regression: a live window can still hold failures from an earlier break of the same field. The revision that a later
// revision overwrote (break → restore → break again) must not outrank the revision whose value is in force, even when
// the error onset in the window falls before the newest break.
import { describe, expect, it } from "vitest";
import { rankCandidates, type ConfigRevision } from "@ops/core";

const T0 = 1_800_000_000_000;
const rev = (id: string, prev: string, cur: string, atMs: number): ConfigRevision => ({
  id,
  source: "gitops",
  repository: "local/mesh",
  path: "destinationrules/ledger-service.json",
  objectKind: "DestinationRule",
  objectName: "ledger-service",
  field: "trafficPolicy.connectionPool.tcp.maxConnections",
  previousValue: prev,
  currentValue: cur,
  commitSha: id.toLowerCase().padEnd(40, "0"),
  author: "dev@example.test",
  authorKind: "human",
  committedAtMs: atMs,
  syncedAtMs: atMs,
  message: id,
  isEmergency: false,
});

describe("rankCandidates: overwritten revisions", () => {
  const firstBreak = rev("CFG-1", "200", "1", T0);
  const restore = rev("CFG-2", "1", "200", T0 + 30_000);
  const secondBreak = rev("CFG-3", "200", "1", T0 + 90_000);
  const ctx = { mode: "pool_overflow" as const, caller: "payments-api", upstream: "ledger-service", canary: false };

  it("ranks the revision still in force first, though the onset falls before it", () => {
    // Onset inside the stale tail of the first break: only the first break is "before onset".
    const ranked = rankCandidates([firstBreak, restore, secondBreak], { ...ctx, onsetMs: T0 + 10_000 });
    expect(ranked[0].revision.id).toBe("CFG-3");
  });

  it("keeps the old behaviour when nothing was overwritten", () => {
    const ranked = rankCandidates([firstBreak], { ...ctx, onsetMs: T0 + 10_000 });
    expect(ranked[0].revision.id).toBe("CFG-1");
  });
});

describe("rankCandidates: queued pool exhaustion times out", () => {
  const ctx = { mode: "deadline_exceeded" as const, caller: "payments-api", upstream: "ledger-service", canary: false, onsetMs: T0 + 12_000 };

  it("blames a lowered maxConnections for UT/504 when the queue stays open", () => {
    const ranked = rankCandidates([rev("CFG-9", "200", "1", T0)], ctx);
    expect(ranked[0].fit).toBe("direct");
  });

  it("does not blame a raised limit or a queue-size change for timeouts", () => {
    expect(rankCandidates([rev("CFG-8", "1", "200", T0)], ctx)[0].fit).not.toBe("direct");
    const queue = { ...rev("CFG-7", "1024", "0", T0), field: "trafficPolicy.connectionPool.http.http1MaxPendingRequests" };
    expect(rankCandidates([queue], ctx)[0].fit).toBe("none");
  });
});
