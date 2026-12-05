// GitOps routing (ADR 0006, reports/gitops-design.md §1, §10 WP4): which remediation path an action takes.
// decideRoute is pure; routeFor must never touch the gitops tables for a replay (scenarios A–R keep the simulated adapter).

import { describe, expect, it } from "vitest";
import { decideRoute, routeFor, type RoutableConnection, type RouteInput } from "../../apps/web/src/server/gitops/route";

const conn = (over: Partial<RoutableConnection> = {}): RoutableConnection => ({
  id: "GRC-0001",
  repositoryId: "local/demo-mesh-mesh",
  managedPaths: ["destinationrules/", "virtualservices/"],
  enabled: true,
  controller: "demo-mesh-sync",
  validation: { ok: true },
  ...over,
});

const gitAction = (path = "destinationrules/ledger-service.json", repository = "local/demo-mesh-mesh") => ({
  id: "ACT-1",
  channel: "git_pr" as const,
  level: "approval" as const,
  target: { kind: "DestinationRule", name: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", repository, path },
});

const liveAction = (channel: "live_cluster" | "mesh_runtime" = "live_cluster", level = "approval") => ({
  id: "ACT-2",
  channel,
  level,
  target: { kind: "DestinationRule", name: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections" },
});

function route(i: Partial<RouteInput<RoutableConnection>> & Pick<RouteInput<RoutableConnection>, "action">) {
  return decideRoute({ live: true, connection: conn(), owner: null, env: {}, ...i } as RouteInput<RoutableConnection>);
}

describe("decideRoute (pure)", () => {
  it("routes a git_pr action of a live feed on a managed path of an enabled, valid connection to gitops", () => {
    const r = route({ action: gitAction() as never });
    expect(r.kind).toBe("gitops");
    if (r.kind === "gitops") expect(r.connection.id).toBe("GRC-0001");
  });

  it("keeps replays simulated (A–R unchanged) unless GITOPS_REPLAY=1", () => {
    expect(route({ action: gitAction() as never, live: false }).kind).toBe("simulated");
    expect(route({ action: gitAction() as never, live: false, env: { GITOPS_REPLAY: "1" } }).kind).toBe("gitops");
  });

  it("REMEDIATION_GIT_ADAPTER=simulated forces the simulated adapter, even for a live write on an owned object", () => {
    expect(route({ action: gitAction() as never, env: { REMEDIATION_GIT_ADAPTER: "simulated" } })).toEqual({ kind: "simulated", reason: "REMEDIATION_GIT_ADAPTER=simulated" });
    expect(route({ action: liveAction() as never, owner: { connection: conn(), path: "destinationrules/ledger-service.json" }, env: { REMEDIATION_GIT_ADAPTER: "simulated" } }).kind).toBe("simulated");
  });

  it("stays simulated without an enabled connection; REMEDIATION_GIT_ADAPTER=real refuses instead", () => {
    expect(route({ action: gitAction() as never, connection: null }).kind).toBe("simulated");
    expect(route({ action: gitAction() as never, connection: conn({ enabled: false }) }).kind).toBe("simulated");
    const r = route({ action: gitAction() as never, connection: null, env: { REMEDIATION_GIT_ADAPTER: "real" } });
    expect(r.kind).toBe("refused");
    if (r.kind === "refused") expect(r.code).toBe("CONNECTION_INVALID");
  });

  it("refuses CONNECTION_INVALID when the connection failed its last validation", () => {
    const r = route({ action: gitAction() as never, connection: conn({ validation: { ok: false } }) });
    expect(r).toMatchObject({ kind: "refused", code: "CONNECTION_INVALID", connectionId: "GRC-0001", controller: "demo-mesh-sync" });
  });

  it("refuses PATH_NOT_MANAGED for a path outside the managed paths (and for a missing path)", () => {
    expect(route({ action: gitAction("deployments/payments-api.json") as never })).toMatchObject({ kind: "refused", code: "PATH_NOT_MANAGED" });
    const noPath = { ...gitAction(), target: { kind: "DestinationRule", name: "ledger-service", field: "x", repository: "local/demo-mesh-mesh" } };
    expect(route({ action: noPath as never })).toMatchObject({ kind: "refused", code: "PATH_NOT_MANAGED" });
  });

  it("does not treat a sibling prefix as managed (destinationrules-old/ is not destinationrules/)", () => {
    expect(route({ action: gitAction("destinationrules-old/ledger-service.json") as never })).toMatchObject({ kind: "refused", code: "PATH_NOT_MANAGED" });
  });

  it("refuses GITOPS_OWNED for a live write on an object an enabled connection owns (live feed)", () => {
    for (const ch of ["live_cluster", "mesh_runtime"] as const) {
      const r = route({ action: liveAction(ch) as never, owner: { connection: conn(), path: "destinationrules/ledger-service.json" } });
      expect(r).toMatchObject({ kind: "refused", code: "GITOPS_OWNED", connectionId: "GRC-0001", controller: "demo-mesh-sync" });
    }
  });

  it("lets a live write through when nothing owns the object, for replays, and for escalations", () => {
    expect(route({ action: liveAction() as never, owner: null }).kind).toBe("simulated");
    expect(route({ action: liveAction() as never, owner: { connection: conn(), path: "destinationrules/x.json" }, live: false }).kind).toBe("simulated");
    expect(route({ action: liveAction("live_cluster", "escalate") as never, owner: { connection: conn(), path: "destinationrules/x.json" } }).kind).toBe("simulated");
  });

  it("never routes a non-Git, non-live channel to gitops", () => {
    expect(route({ action: { id: "A", channel: "page", level: "escalate", target: null } as never }).kind).toBe("simulated");
  });
});

describe("routeFor", () => {
  const throwingCtx = {
    gitops: new Proxy({}, { get: () => () => { throw new Error("replays must not read the gitops tables"); } }),
  };
  const replay = { row: { scenarioId: "A" }, analysis: { revisions: [] } };

  it("never reads the gitops tables for a replay (A–R keep the simulated adapter)", async () => {
    const prev = process.env.GITOPS_REPLAY;
    delete process.env.GITOPS_REPLAY;
    try {
      const r = await routeFor(throwingCtx as never, replay as never, gitAction() as never);
      expect(r.kind).toBe("simulated");
      const r2 = await routeFor(throwingCtx as never, replay as never, liveAction() as never);
      expect(r2.kind).toBe("simulated");
    } finally {
      if (prev !== undefined) process.env.GITOPS_REPLAY = prev;
    }
  });
});
