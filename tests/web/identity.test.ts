// Regression tests for the safety test's identity findings (reports/test-evidence/safety/SUMMARY.md, 1e, 1f, 1g, 6d).
// Each test failed before its fix.
//   1e (high): a body naming a platform component ("verifier") became a system actor, whose snapshots skipped the
//      human check, and hold_ms 0 was accepted → a fake recovery closed a still-broken incident.
//   1f (medium): an id outside the directory acted as a human at checkpoints that did not pass `verified`.
//   1g: any content type was parsed as JSON and a cross-origin browser request was accepted.
//   6d (low): POST /api/scenarios/{id}/play accepted unknown fields.

import { describe, expect, it } from "vitest";
import type { Actor } from "@ops/core";
import { DIRECTORY, KNOWN_AGENTS, SYSTEM_IDS, parseActor, requireHuman, requireKnownActor } from "../../apps/web/src/server/incidents/actors";
import { HttpError } from "../../apps/web/src/server/incidents/errors";
import { SNAPSHOT_REPORTER_ROLES, VERIFICATION_HOLD, parseHoldMs, requireSnapshotReporter } from "../../apps/web/src/server/incidents/verificationPolicy";
import { crossOriginProblem, readJson } from "../../apps/web/src/server/http";
import { playActorFrom } from "../../apps/web/src/server/scenarioPlay";

/** The HttpError (or thrown Response) a call fails with, as { status, code, extra }. */
async function failure(fn: () => unknown): Promise<{ status: number; code: string; body: Record<string, unknown> }> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, code: e.code, body: { ...e.extra, message: e.message, detail: e.detail } };
    if (e instanceof Response) {
      const body = (await e.json()) as Record<string, unknown>;
      return { status: e.status, code: String(body.error), body };
    }
    throw e;
  }
  throw new Error("expected the call to fail");
}

describe("1e: platform component ids cannot be claimed from a request body", () => {
  it.each([...SYSTEM_IDS])('actor "%s" in a body → 403 RESERVED_ACTOR (also with actor_kind/role system)', async (id) => {
    for (const body of [{ actor: id }, { actor: id, actor_kind: "system" }, { actor: id, role: "platform" }]) {
      const f = await failure(() => parseActor(body, { required: false, fallback: "verifier" }));
      expect(f).toMatchObject({ status: 403, code: "RESERVED_ACTOR" });
    }
  });

  it("case and whitespace variants are reserved too", async () => {
    for (const id of ["Verifier", " VERIFIER ", "Platform", "SCHEDULER"]) {
      expect((await failure(() => parseActor({ actor: id }))).code).toBe("RESERVED_ACTOR");
    }
  });

  it("the route's own default (no actor in the body) is still the platform component", () => {
    expect(parseActor(null, { required: false, fallback: "verifier" })).toEqual({ id: "verifier", role: "platform", kind: "system" });
    expect(parseActor({}, { required: false, fallback: "planner" })).toEqual({ id: "planner", role: "platform", kind: "system" });
  });

  it("actor_kind system on any other id is still refused (403 ROLE_MISMATCH)", async () => {
    expect((await failure(() => parseActor({ actor: "mallory@evil.example", actor_kind: "system" }))).code).toBe("ROLE_MISMATCH");
  });
});

describe("1e: reported snapshots need a directory person with an operational role", () => {
  const actor = (id: string, kind: Actor["kind"] = "human", role = DIRECTORY[id] ?? "unverified"): Actor => ({ id, role, kind });

  it("a system actor (even the in-process verifier) cannot report snapshots → 403 HUMAN_REQUIRED", async () => {
    const f = await failure(() => requireSnapshotReporter({ id: "verifier", role: "platform", kind: "system" }));
    expect(f).toMatchObject({ status: 403, code: "HUMAN_REQUIRED" });
  });

  it("the agent → 403 HUMAN_REQUIRED; an unknown id → 403 UNKNOWN_ACTOR; a manager → 403 ROLE_REQUIRED", async () => {
    expect((await failure(() => requireSnapshotReporter(actor("auto-agent", "agent", "agent")))).code).toBe("HUMAN_REQUIRED");
    expect((await failure(() => requireSnapshotReporter(actor("mallory@evil.example")))).code).toBe("UNKNOWN_ACTOR");
    expect((await failure(() => requireSnapshotReporter(actor("manager-demo")))).code).toBe("ROLE_REQUIRED");
  });

  it("each operational role holder may report", () => {
    for (const id of ["sre-demo", "platform-demo", "owner-demo"]) {
      expect(SNAPSHOT_REPORTER_ROLES).toContain(DIRECTORY[id]);
      expect(() => requireSnapshotReporter(actor(id))).not.toThrow();
    }
  });
});

describe("1e: hold_ms has a policy floor (R6: recovery must hold over time)", () => {
  it("hold_ms 0, negative, or below the floor → 422 INVALID_FIELD naming hold_ms", async () => {
    for (const hold_ms of [0, -1, 1, VERIFICATION_HOLD.minMs - 1]) {
      const f = await failure(() => parseHoldMs({ hold_ms }));
      expect(f).toMatchObject({ status: 422, code: "INVALID_FIELD" });
      expect(f.body).toMatchObject({ field: "hold_ms", minMs: VERIFICATION_HOLD.minMs });
    }
  });

  it("non-numbers and values above the ceiling → 422", async () => {
    for (const hold_ms of ["300000", null, Number.NaN, Infinity, VERIFICATION_HOLD.maxMs + 1]) {
      expect((await failure(() => parseHoldMs({ hold_ms }))).status).toBe(422);
    }
  });

  it("absent → the platform default; at or above the floor → accepted", () => {
    expect(parseHoldMs({})).toBeUndefined();
    expect(parseHoldMs(null)).toBeUndefined();
    expect(parseHoldMs({ hold_ms: VERIFICATION_HOLD.minMs })).toBe(VERIFICATION_HOLD.minMs);
    expect(parseHoldMs({ hold_ms: 10 * 60_000 })).toBe(10 * 60_000);
  });

  it("the platform's own defaults are never below the floor", () => {
    expect(VERIFICATION_HOLD.liveMs).toBeGreaterThanOrEqual(VERIFICATION_HOLD.minMs);
    expect(VERIFICATION_HOLD.simulatedMs).toBeGreaterThanOrEqual(VERIFICATION_HOLD.minMs);
  });
});

describe("1f: ids outside the directory are refused at every human checkpoint", () => {
  const outsider = (): Actor => parseActor({ actor: "mallory@evil.example" });

  it("without a role requirement or `verified` (attribution confirm, PATCH) → 403 UNKNOWN_ACTOR naming the directory", async () => {
    const f = await failure(() => requireHuman(outsider(), "Confirming an attribution"));
    expect(f).toMatchObject({ status: 403, code: "UNKNOWN_ACTOR" });
    expect(f.body.directory).toEqual(Object.keys(DIRECTORY));
    expect(String(f.body.detail)).toContain("sre-demo");
  });

  it("with a role requirement → UNKNOWN_ACTOR that still names the role's holders", async () => {
    const f = await failure(() => requireHuman(outsider(), "Approving ACT-1", ["platform-engineer"]));
    expect(f.code).toBe("UNKNOWN_ACTOR");
    expect(f.body.holders).toContain("platform-demo");
  });

  it("directory people pass; agents still get HUMAN_REQUIRED (not UNKNOWN_ACTOR)", async () => {
    expect(() => requireHuman(parseActor({ actor: "sre-demo" }), "Changing severity")).not.toThrow();
    for (const id of ["auto-agent", "autoagent", "release-Bot", "ci-bot"]) {
      expect((await failure(() => requireHuman(parseActor({ actor: id }), "Closing an incident"))).code).toBe("HUMAN_REQUIRED");
    }
  });

  it("where an agent may act (execute, plan, verify, run the agent) only known agents and directory people do", async () => {
    for (const id of [...KNOWN_AGENTS, ...Object.keys(DIRECTORY)]) expect(() => requireKnownActor(parseActor({ actor: id }), "Executing an action")).not.toThrow();
    expect(() => requireKnownActor(parseActor(null, { required: false, fallback: "planner" }), "Creating a plan")).not.toThrow();
    for (const id of ["mallory@evil.example", "rogue-agent", "ci-bot"]) {
      const f = await failure(() => requireKnownActor(parseActor({ actor: id }), "Executing an action"));
      expect(f).toMatchObject({ status: 403, code: "UNKNOWN_ACTOR" });
    }
  });
});

describe("1g: CSRF — JSON content type and same-origin browsers only", () => {
  const post = (headers: Record<string, string>, body?: string) =>
    new Request("http://localhost:3000/api/incidents/INC-1/closure", { method: "POST", headers: { host: "localhost:3000", ...headers }, body });
  const json = JSON.stringify({ actor: "sre-demo" });

  it("a non-JSON content type → 415 (text/plain, form posts), even with a JSON-looking body", async () => {
    for (const ct of ["text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const r = await readJson(post({ "content-type": ct }, json));
      expect(r).toBeInstanceOf(Response);
      expect((r as Response).status).toBe(415);
      expect(((await (r as Response).json()) as { error: string }).error).toBe("UNSUPPORTED_MEDIA_TYPE");
    }
  });

  it("a body without any content type → 415; an empty body without one is fine (curl -X POST)", async () => {
    expect(((await readJson(post({}, json))) as Response).status).toBe(415);
    expect(await readJson(post({}))).toBeNull();
  });

  it("application/json (with parameters, any case) is parsed", async () => {
    for (const ct of ["application/json", "application/json; charset=utf-8", "Application/JSON"]) {
      expect(await readJson(post({ "content-type": ct }, json))).toEqual({ actor: "sre-demo" });
    }
  });

  it("a cross-origin browser request → 403 CROSS_ORIGIN before the body is read", async () => {
    for (const headers of [
      { origin: "https://evil.example" },
      { origin: "http://localhost:3001" },
      { origin: "null" },
      { origin: "http://localhost:3000", "sec-fetch-site": "cross-site" },
    ]) {
      const r = await readJson(post({ "content-type": "application/json", ...headers }, json));
      expect((r as Response).status, JSON.stringify(headers)).toBe(403);
      expect(((await (r as Response).json()) as { error: string }).error).toBe("CROSS_ORIGIN");
    }
  });

  it("no Origin (curl, scripts, demo-mesh) and a same-origin UI request are accepted", async () => {
    expect(await readJson(post({ "content-type": "application/json" }, json))).toEqual({ actor: "sre-demo" });
    expect(await readJson(post({ "content-type": "application/json", origin: "http://localhost:3000", "sec-fetch-site": "same-origin" }, json))).toEqual({ actor: "sre-demo" });
  });

  it("behind nginx (Host forwarded without the port) the UI's origin still matches", () => {
    const viaProxy = new Request("http://localhost/api/slo", { method: "PUT", headers: { host: "localhost", origin: "http://localhost:8088" } });
    expect(crossOriginProblem(viaProxy)).toBeNull();
    const forwarded = new Request("http://web:3000/api/slo", { method: "PUT", headers: { host: "web:3000", "x-forwarded-host": "ops.example:8443", origin: "https://ops.example:8443" } });
    expect(crossOriginProblem(forwarded)).toBeNull();
  });
});

describe("6d: POST /api/scenarios/{id}/play refuses unknown fields", () => {
  it("an unknown field → 422 UNKNOWN_FIELD naming it", async () => {
    const f = await failure(() => playActorFrom({ actor: "sre-demo", inject: "x", autonomy: "L3" }));
    expect(f).toMatchObject({ status: 422, code: "UNKNOWN_FIELD" });
    expect(f.body.fields).toEqual(["inject", "autonomy"]);
  });

  it("{actor} and an empty body keep working; an invalid actor is still 422 INVALID_FIELD", async () => {
    expect(playActorFrom({ actor: " check-replay-ir " })).toBe("check-replay-ir");
    expect(playActorFrom(null)).toBe("sre-demo");
    expect((await failure(() => playActorFrom({ actor: 42 }))).code).toBe("INVALID_FIELD");
  });
});
