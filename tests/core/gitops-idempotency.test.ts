// "accepted" execution outcome (a GitOps PR started asynchronously): recorded once, replayed with the same outcome,
// emits remediation_started (never action_executed), and the incident fold ignores the new event types.

import { describe, expect, it } from "vitest";
import { InMemoryIdempotencyStore, executeOnce, fold, type IncidentEvent, type RemediationCommand } from "@ops/core";
import { human } from "../helpers";

interface World {
  opened: number;
}
const NOW = Date.parse("2026-12-05T02:10:00Z");
let seq = 0;
const ctx = (nowMs = NOW) => ({ newId: () => `EV-G${++seq}`, nowMs, incidentId: `INC-G${seq}` });
const key = `gitops-key-${Date.now().toString(36)}`;

function command(): RemediationCommand<World> {
  return {
    actionId: "ACT-G1",
    idempotencyKey: key,
    argsDigest: "args-g",
    precondition: async () => ({ ok: true, value: undefined }),
    execute: async (w) => {
      w.opened++;
      return { status: "accepted", detail: "PR #7 opened; awaiting approval and CI" };
    },
    undo: async () => ({ status: "applied", detail: "closed" }),
  };
}

describe("executeOnce with an accepted outcome", () => {
  it("records remediation_started once; a replay returns the same accepted outcome without a second PR", async () => {
    const store = new InMemoryIdempotencyStore();
    const world: World = { opened: 0 };
    const first = await executeOnce(store, command(), world, human, ctx());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.outcome.status).toBe("accepted");
    expect(first.value.events.map((e) => e.type)).toEqual(["remediation_started"]);
    const again = await executeOnce(store, command(), world, human, ctx(NOW + 5_000));
    expect(world.opened).toBe(1);
    expect(again.ok && again.value.replayed).toBe(true);
    expect(again.ok && again.value.outcome).toEqual(first.value.outcome);
    expect(again.ok && again.value.events[0]).toMatchObject({ type: "action_replayed", payload: { originalOutcome: "accepted" } });
  });

  it("fold ignores remediation_started and gitops_remediation (the lifecycle moves only through its commands)", () => {
    const id = `INC-G-fold-${Date.now()}`;
    const base: IncidentEvent[] = [];
    const extra: IncidentEvent[] = [
      { id: "e1", entityId: id, type: "remediation_started", actor: human, ts: NOW, payload: {} },
      { id: "e2", entityId: id, type: "gitops_remediation", actor: human, ts: NOW, payload: { to: "awaiting_approval_and_ci" } },
    ];
    expect(fold(id, [...base, ...extra]).status).toEqual(fold(id, base).status);
  });
});
