// Live-feed routes: who may call them, and which remediation orders may exist.
//   - liveAuthorised: with LIVE_INGEST_TOKEN unset only a loopback caller is accepted (the dev server binds 0.0.0.0);
//     with it set, the bearer token is required.
//   - liveTargetProblem: an order's kind must be one a live system knows and its name a plain object name, so no order
//     can carry "../" to the remediator; the listing never serves such an order and closes a pending one as failed.

import { afterEach, describe, expect, it } from "vitest";
import type { LiveRemediation } from "@ops/adapters/src/db/liveRemediationStore";
import { isLoopbackRequest, liveAuthorised } from "../../apps/web/src/server/liveAuth";
import { LIVE_OBJECT_KINDS, liveTargetProblem } from "../../apps/web/src/server/liveTargets";
import { listLiveRemediations } from "../../apps/web/src/server/liveRemediations";
import type { IncidentCtx } from "../../apps/web/src/server/incidents/context";

/** A request as Next's server hands it to a route: x-forwarded-for / x-forwarded-host filled from the socket. */
function req(remote: string | null, host = "localhost:3000", extra: Record<string, string> = {}): Request {
  const headers = new Headers({ host, "x-forwarded-host": host, ...extra });
  if (remote !== null) headers.set("x-forwarded-for", remote);
  return new Request(`http://${host}/api/live/runs`, { method: "POST", headers });
}

describe("liveAuthorised: LIVE_INGEST_TOKEN unset → loopback callers only", () => {
  const saved = process.env.LIVE_INGEST_TOKEN;
  afterEach(() => {
    if (saved === undefined) delete process.env.LIVE_INGEST_TOKEN;
    else process.env.LIVE_INGEST_TOKEN = saved;
  });

  it("accepts demo-mesh on the same machine (IPv4, IPv6, IPv4-mapped; localhost / 127.0.0.1 / [::1] hosts)", () => {
    delete process.env.LIVE_INGEST_TOKEN;
    for (const remote of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "127.0.0.2"]) {
      for (const host of ["localhost:3000", "127.0.0.1:3000", "[::1]:3000", "localhost"]) {
        expect(liveAuthorised(req(remote, host)), `${remote} via ${host}`).toBe(true);
      }
    }
    // Node's fetch (demo-mesh) sends no Origin; a same-origin browser call on localhost is fine too.
    expect(liveAuthorised(req("::1", "localhost:3000", { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" }))).toBe(true);
  });

  it("refuses a caller on another machine (the LAN address of the 0.0.0.0-bound dev server)", () => {
    delete process.env.LIVE_INGEST_TOKEN;
    expect(liveAuthorised(req("192.168.1.23", "192.168.1.10:3000"))).toBe(false);
    expect(liveAuthorised(req("::ffff:10.0.0.7", "10.0.0.5:3000"))).toBe(false);
    expect(liveAuthorised(req("fe80::1", "[fe80::2]:3000"))).toBe(false);
    // A remote that forges only one of the headers is still refused.
    expect(liveAuthorised(req("127.0.0.1", "192.168.1.10:3000"))).toBe(false); // forged X-Forwarded-For, real Host
    expect(liveAuthorised(req("192.168.1.23", "localhost:3000"))).toBe(false); // forged Host, real socket address
    expect(liveAuthorised(req("127.0.0.1, 192.168.1.23", "localhost:3000"))).toBe(false); // a non-local hop
    // Unknown address: not local.
    expect(liveAuthorised(req(null))).toBe(false);
    expect(liveAuthorised(req(""))).toBe(false);
  });

  it("refuses a browser page of another site posting to localhost (Origin / Sec-Fetch-Site)", () => {
    delete process.env.LIVE_INGEST_TOKEN;
    expect(liveAuthorised(req("127.0.0.1", "localhost:3000", { origin: "https://evil.example" }))).toBe(false);
    expect(liveAuthorised(req("127.0.0.1", "localhost:3000", { origin: "null" }))).toBe(false);
    expect(liveAuthorised(req("127.0.0.1", "localhost:3000", { "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(liveAuthorised(req("127.0.0.1", "localhost:3000", { origin: "http://localhost.evil.example" }))).toBe(false);
  });

  it("isLoopbackRequest does not treat look-alike names as loopback", () => {
    expect(isLoopbackRequest(req("127.0.0.1", "localhost.evil.example:3000"))).toBe(false);
    expect(isLoopbackRequest(req("127.0.0.1", "127.0.0.1.nip.io:3000"))).toBe(false);
    expect(isLoopbackRequest(req("1127.0.0.1", "localhost:3000"))).toBe(false);
  });
});

describe("liveAuthorised: LIVE_INGEST_TOKEN set → bearer token required from everyone", () => {
  const saved = process.env.LIVE_INGEST_TOKEN;
  afterEach(() => {
    if (saved === undefined) delete process.env.LIVE_INGEST_TOKEN;
    else process.env.LIVE_INGEST_TOKEN = saved;
  });

  it("checks the token, also for loopback callers", () => {
    process.env.LIVE_INGEST_TOKEN = "test-token-not-a-secret";
    expect(liveAuthorised(req("127.0.0.1"))).toBe(false);
    expect(liveAuthorised(req("127.0.0.1", "localhost:3000", { authorization: "Bearer wrong" }))).toBe(false);
    expect(liveAuthorised(req("127.0.0.1", "localhost:3000", { authorization: "Bearer test-token-not-a-secret" }))).toBe(true);
    expect(liveAuthorised(req("192.168.1.23", "192.168.1.10:3000", { authorization: "Bearer test-token-not-a-secret" }))).toBe(true);
  });
});

describe("liveTargetProblem: which objects an order may name", () => {
  it("accepts the kinds and names demo-mesh uses", () => {
    for (const [kind, name, field] of [
      ["Deployment", "payments-api", "spec.template.spec.containers[payments-api].image"],
      ["DestinationRule", "ledger-service", "trafficPolicy.connectionPool.tcp.maxConnections"],
      ["VirtualService", "payments-to-ledger", "http[0].retries.attempts"],
      ["EnvoyFilter", "edge-local-ratelimit", "local_rate_limit.token_bucket.max_tokens"],
      ["ConfigMap", "fx-rates-service-config", "data.POOL_SIZE,data.TIMEOUT_MS"],
    ]) {
      expect(liveTargetProblem(kind, name, field), `${kind}/${name}`).toBeNull();
    }
    expect(LIVE_OBJECT_KINDS).toEqual(["Deployment", "DestinationRule", "VirtualService", "EnvoyFilter", "ConfigMap"]);
  });

  it("refuses path traversal, separators, absolute paths, unknown kinds and prototype keys", () => {
    for (const name of ["../../etc/passwd", "..\\..\\x", "/etc/passwd", "C:\\x", "a/b", "a\\b", "A", "a.json", "", "x".repeat(64), "a\u0000"]) {
      expect(liveTargetProblem("DestinationRule", name), JSON.stringify(name)).toMatch(/not a valid object name/);
    }
    for (const kind of ["Secret", "Pod", "deployment", "../mesh", "", null, 3]) {
      expect(liveTargetProblem(kind, "ledger-service"), String(kind)).toMatch(/is not one a live system can change/);
    }
    expect(liveTargetProblem("ConfigMap", "a-config", "__proto__.x")).toMatch(/reserved key/);
    expect(liveTargetProblem("ConfigMap", "a-config", "spec.constructor.prototype.x")).toMatch(/reserved key/);
    expect(liveTargetProblem("DestinationRule", 42 as unknown)).toMatch(/not a valid object name/);
  });
});

describe("GET /api/live/remediations never serves an order with an invalid target", () => {
  const order = (id: string, objectKind: string, objectName: string, status: LiveRemediation["status"] = "pending"): LiveRemediation => ({
    id, feed: "LIVE", status, incidentId: "INC-1", runId: "RUN-LIVE-1", actionId: "ACT-1-1", idempotencyKey: `k-${id}`, channel: "git_pr", level: "roll_back",
    revisionId: null, objectKind, objectName, field: "data.KEY", fromValue: "bad", toValue: "good", approvedBy: "owner-demo", actor: "owner-demo",
    detail: "", revertRevisionId: null, createdAt: "2026-12-05T00:00:00Z", finishedAt: null,
  } as unknown as LiveRemediation);

  it("withholds it, closes a pending one as failed and audits that", async () => {
    const rows = [order("LRM-1", "DestinationRule", "ledger-service"), order("LRM-2", "ConfigMap", "../../../outside"), order("LRM-3", "Secret", "db-password")];
    const reports: { id: string; status: string; detail: string }[] = [];
    const audits: { eventType: string; actor: string; payload: Record<string, unknown> }[] = [];
    const ctx = {
      liveRemediations: {
        list: async () => rows,
        report: async (id: string, r: { status: "failed"; detail: string; revertRevisionId: null }) => {
          reports.push({ id, status: r.status, detail: r.detail });
          return { kind: "updated", remediation: { ...rows.find((x) => x.id === id)!, status: r.status, detail: r.detail } };
        },
      },
      audit: { append: async (e: { eventType: string; actor: string; payload: Record<string, unknown> }) => void audits.push(e) },
    } as unknown as IncidentCtx;

    const res = await listLiveRemediations(ctx, new URLSearchParams("feed=LIVE&status=pending"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { count: number; remediations: { id: string }[] };
    expect(body.remediations.map((r) => r.id)).toEqual(["LRM-1"]);
    expect(body.count).toBe(1);
    expect(reports.map((r) => [r.id, r.status])).toEqual([["LRM-2", "failed"], ["LRM-3", "failed"]]);
    expect(reports[0].detail).toMatch(/refused by the platform.*not a valid object name/);
    expect(audits.map((a) => [a.eventType, a.actor, a.payload.remediationId])).toEqual([
      ["live_remediation_failed", "platform", "LRM-2"],
      ["live_remediation_failed", "platform", "LRM-3"],
    ]);
  });

  it("an already finished invalid order is just not listed (nothing changes)", async () => {
    const reports: string[] = [];
    const ctx = {
      liveRemediations: { list: async () => [order("LRM-9", "ConfigMap", "../x", "failed")], report: async (id: string) => void reports.push(id) },
      audit: { append: async () => {} },
    } as unknown as IncidentCtx;
    const body = (await (await listLiveRemediations(ctx, new URLSearchParams("feed=LIVE"))).json()) as { count: number };
    expect(body.count).toBe(0);
    expect(reports).toEqual([]);
  });
});
