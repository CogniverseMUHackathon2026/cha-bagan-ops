// Feature 1: the edge proxy sends signed-out browsers to /login and answers 401 to signed-out API calls, leaves the
// public endpoints open, and refuses state-changing API calls from another site. The post-sign-in redirect only
// goes to a same-site path (no open redirect).

import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { proxy } from "../../apps/web/src/proxy";
import { ROOT } from "../helpers";

// next is a dependency of apps/web, not of the repository root.
const { NextRequest } = createRequire(join(ROOT, "apps/web/package.json"))("next/server") as typeof import("../../apps/web/node_modules/next/server");

vi.mock("../../apps/web/src/server/context", () => ({ getCtx: async () => ({}) }));
const { safeNext } = await import("../../apps/web/src/server/auth/session");

const req = (path: string, init: { method?: string; cookie?: string; headers?: Record<string, string> } = {}) =>
  new NextRequest(`http://localhost:3000${path}`, {
    method: init.method ?? "GET",
    headers: { host: "localhost:3000", ...(init.cookie ? { cookie: init.cookie } : {}), ...(init.headers ?? {}) },
  });

describe("proxy: signed-out requests", () => {
  it("a page without a session redirects to /login, carrying where the person was going", () => {
    const r = proxy(req("/incidents/A?tab=plan"));
    expect(r.status).toBe(307);
    const to = new URL(r.headers.get("location")!);
    expect(to.pathname).toBe("/login");
    expect(to.searchParams.get("next")).toBe("/incidents/A?tab=plan");
  });

  it("an API call without a session is 401 JSON", async () => {
    for (const [method, path] of [["GET", "/api/incidents"], ["POST", "/api/incidents/INC-1/approvals"], ["PUT", "/api/settings"], ["GET", "/api/health"]] as const) {
      const r = proxy(req(path, { method }));
      expect(r.status, `${method} ${path}`).toBe(401);
      expect((await r.json()).error).toBe("UNAUTHENTICATED");
    }
  });

  it("sign-in, liveness, readiness and metrics stay open; so does /login", () => {
    for (const path of ["/login", "/api/auth/login", "/api/livez", "/api/readyz", "/api/metrics"]) {
      expect(proxy(req(path)).headers.get("x-middleware-next"), path).toBe("1");
    }
  });

  it("with a session cookie the request goes on (the server verifies the session itself)", () => {
    expect(proxy(req("/incidents", { cookie: "cbo_session=abc" })).headers.get("x-middleware-next")).toBe("1");
  });
});

describe("proxy: cross-site writes are refused", () => {
  it("a POST from another origin is 403 even with a cookie", async () => {
    const r = proxy(req("/api/incidents/INC-1/approvals", { method: "POST", cookie: "cbo_session=abc", headers: { origin: "https://evil.example" } }));
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe("CROSS_SITE_REQUEST");
    expect(proxy(req("/api/settings", { method: "PUT", cookie: "cbo_session=abc", headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  });

  it("a same-origin POST goes on", () => {
    expect(proxy(req("/api/settings", { method: "PUT", cookie: "cbo_session=abc", headers: { origin: "http://localhost:3000" } })).headers.get("x-middleware-next")).toBe("1");
  });
});

describe("post-sign-in redirect", () => {
  it.each([
    ["/incidents/A", "/incidents/A"],
    ["/slo?s=B", "/slo?s=B"],
    ["https://evil.example", "/"],
    ["//evil.example", "/"],
    ["/\\evil.example", "/"],
    ["/api/settings", "/"],
    ["/login", "/"],
    [undefined, "/"],
  ])("%s → %s", (input, out) => {
    expect(safeNext(input as string | undefined)).toBe(out);
  });
});
