// demo-mesh remediator: an order can only ever touch its own kind's file inside demo-mesh/mesh or demo-mesh/services.
// The resolver is pure (resolveRemediationTarget); the end-to-end case runs the real remediator loop against a fake
// platform serving a hostile order and checks it is reported failed with nothing written anywhere.

import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repo } from "../helpers";

type Target = { ok: true; abs: string; dir: string; rel: string; relDir: string } | { ok: false; reason: string };
interface RemediatorModule {
  resolveRemediationTarget(dirs: { meshDir: string; servicesDir: string }, order: Record<string, unknown>): Target;
  isInsideDir(dir: string, abs: string): boolean;
  OBJECT_NAME_PATTERN: RegExp;
  startRemediator(o: Record<string, unknown>): { stop(): void; results(): Map<string, { status: string; detail: string }> };
}

// A variable specifier keeps TypeScript from asking for a declaration file for the .mjs module.
const remediatorUrl = pathToFileURL(repo("demo-mesh/runtime/remediator.mjs")).href;
const m = (await import(remediatorUrl)) as RemediatorModule;

const root = mkdtempSync(join(tmpdir(), "remediator-target-"));
const dirs = { meshDir: join(root, "demo-mesh", "mesh"), servicesDir: join(root, "demo-mesh", "services") };

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("remediator: resolveRemediationTarget (pure)", () => {
  it("maps each known kind to its own folder", () => {
    const dep = m.resolveRemediationTarget(dirs, { objectKind: "Deployment", objectName: "payments-api", field: "spec.template.spec.containers[payments-api].image" });
    expect(dep).toMatchObject({ ok: true, abs: resolve(dirs.servicesDir, "payments-api.mjs"), rel: "services/payments-api.mjs" });
    const cases: [string, string][] = [
      ["DestinationRule", "destinationrules"],
      ["VirtualService", "virtualservices"],
      ["EnvoyFilter", "envoyfilters"],
      ["ConfigMap", "configmaps"],
    ];
    for (const [kind, plural] of cases) {
      const t = m.resolveRemediationTarget(dirs, { objectKind: kind, objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections" });
      expect(t).toMatchObject({ ok: true, abs: resolve(dirs.meshDir, plural, "ledger-service.json"), rel: `mesh/${plural}/ledger-service.json` });
    }
  });

  it.each([
    ["../../../etc/passwd"],
    ["..\\..\\Windows\\win.ini"],
    ["..%2f..%2fx"],
    ["/etc/passwd"],
    ["C:\\Windows\\win.ini"],
    ["\\\\server\\share\\x"],
    ["ledger-service/../../x"],
    ["ledger-service\u0000"],
    ["Ledger-Service"],
    ["-leading-dash"],
    [""],
    ["a".repeat(64)],
    ["name.with.dots"],
  ])("rejects object name %j", (name) => {
    for (const kind of ["Deployment", "DestinationRule", "ConfigMap"]) {
      const t = m.resolveRemediationTarget(dirs, { objectKind: kind, objectName: name, field: "x" });
      expect(t.ok).toBe(false);
      if (!t.ok) expect(t.reason).toMatch(/not a valid name/);
    }
  });

  it("rejects an unknown or missing kind (no fallback folder)", () => {
    for (const kind of ["Secret", "deployment", "../mesh", "", undefined, 42]) {
      const t = m.resolveRemediationTarget(dirs, { objectKind: kind, objectName: "ledger-service" });
      expect(t.ok).toBe(false);
    }
  });

  it("rejects a non-string name", () => {
    for (const name of [undefined, null, 7, ["ledger-service"], { toString: () => "ledger-service" }]) {
      expect(m.resolveRemediationTarget(dirs, { objectKind: "DestinationRule", objectName: name }).ok).toBe(false);
    }
  });

  it("rejects a field that would reach an object's prototype", () => {
    for (const field of ["__proto__.polluted", "spec.__proto__.x", "a.constructor.prototype.x", "a[0].__proto__"]) {
      const t = m.resolveRemediationTarget(dirs, { objectKind: "ConfigMap", objectName: "payments-api-config", field });
      expect(t.ok).toBe(false);
    }
    // Ordinary fields, including ConfigMap keys with dots and a Deployment's container selector, are fine.
    for (const field of ["data.POOL_SIZE", "data.app.timeout.ms", "http[0].retries.attempts", "spec.template.spec.containers[payments-api].image"]) {
      expect(m.resolveRemediationTarget(dirs, { objectKind: "ConfigMap", objectName: "payments-api-config", field }).ok).toBe(true);
    }
  });

  it("isInsideDir: inside, the dir itself, a sibling with the same prefix and a parent", () => {
    expect(m.isInsideDir(dirs.meshDir, join(dirs.meshDir, "configmaps", "a.json"))).toBe(true);
    expect(m.isInsideDir(dirs.meshDir, dirs.meshDir)).toBe(true);
    expect(m.isInsideDir(dirs.meshDir, `${dirs.meshDir}-evil${"/"}a.json`)).toBe(false);
    expect(m.isInsideDir(dirs.meshDir, join(dirs.meshDir, "..", "services", "a.mjs"))).toBe(false);
    expect(m.isInsideDir(dirs.meshDir, "")).toBe(false);
  });
});

describe("remediator loop: a hostile order is reported failed and nothing is written", () => {
  let server: Server;
  let base = "";
  const reports: { id: string; body: Record<string, unknown> }[] = [];
  const orders: Record<string, unknown>[] = [];
  const outside = join(root, "outside.json");
  const original = `${JSON.stringify({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "outside" }, data: { KEY: "bad" } }, null, 2)}\n`;

  const readBody = (req: IncomingMessage) => new Promise<string>((res) => {
    let s = "";
    req.on("data", (d) => (s += d));
    req.on("end", () => res(s));
  });

  beforeAll(async () => {
    for (const p of ["configmaps", "destinationrules", "virtualservices", "envoyfilters"]) mkdirSync(join(dirs.meshDir, p), { recursive: true });
    mkdirSync(dirs.servicesDir, { recursive: true });
    writeFileSync(outside, original);
    server = createServer(async (req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/api/live/remediations")) {
        const pending = orders.filter((o) => !reports.some((r) => r.id === o.id));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ feed: "LIVE", count: pending.length, remediations: pending }));
        return;
      }
      const match = /^\/api\/live\/remediations\/([^/]+)$/.exec(req.url ?? "");
      if (req.method === "POST" && match) {
        reports.push({ id: decodeURIComponent(match[1]), body: JSON.parse(await readBody(req)) });
        res.setHeader("content-type", "application/json");
        res.end("{}");
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("refuses ../ in objectName, an unknown kind and a revision id pointing outside; files untouched", async () => {
    const common = { feed: "LIVE", status: "pending", incidentId: "INC-1", actionId: "ACT-1", approvedBy: "x", actor: "x" };
    orders.push(
      { ...common, id: "LRM-T1", revisionId: null, objectKind: "ConfigMap", objectName: "../../../outside", field: "data.KEY", fromValue: "bad", toValue: "pwned" },
      { ...common, id: "LRM-T2", revisionId: null, objectKind: "Secret", objectName: "outside", field: "data.KEY", fromValue: "bad", toValue: "pwned" },
      { ...common, id: "LRM-T3", revisionId: "CFG-EVIL", objectKind: "ConfigMap", objectName: "payments-api-config", field: "data.KEY", fromValue: "bad", toValue: "pwned" },
    );
    let expectCalls = 0;
    // A change watcher whose (tampered) history holds a revision for a file outside the mesh.
    const changes = {
      meshDir: dirs.meshDir,
      servicesDir: dirs.servicesDir,
      revisions: [{ id: "CFG-EVIL", abs: outside, objectKind: "ConfigMap", objectName: "payments-api-config", field: "data.KEY", currentValue: "bad" }],
      revisionsOfRemediation: () => [],
      findRevision: (id: string) => (id === "CFG-EVIL" ? { id, abs: outside, objectKind: "ConfigMap", objectName: "payments-api-config", field: "data.KEY", currentValue: "bad" } : null),
      meshFileOf: (_kind: string, name: string) => join(dirs.meshDir, "configmaps", `${name}.json`),
      codeFileOf: (svc: string) => join(dirs.servicesDir, `${svc}.mjs`),
      expectChange: () => void expectCalls++,
      readBlob: async () => null,
      findBlobs: async () => [],
    };
    const r = m.startRemediator({ platform: base, changes, log: () => {} });
    try {
      const until = Date.now() + 15_000;
      while (reports.length < 3 && Date.now() < until) await new Promise((res) => setTimeout(res, 100));
    } finally {
      r.stop();
    }
    const byId = Object.fromEntries(reports.map((x) => [x.id, x.body]));
    expect(byId["LRM-T1"]).toMatchObject({ status: "failed", revertRevisionId: null });
    expect(String(byId["LRM-T1"].detail)).toMatch(/refused: object name .* is not a valid name.*nothing was touched/);
    expect(byId["LRM-T2"]).toMatchObject({ status: "failed" });
    expect(String(byId["LRM-T2"].detail)).toMatch(/unknown object kind/);
    // T3: the revision's file is outside the kind's folder, so it is ignored; the real target does not exist → failed, outside untouched.
    expect(byId["LRM-T3"]).toMatchObject({ status: "failed" });
    expect(expectCalls).toBe(0);
    expect(readFileSync(outside, "utf-8")).toBe(original);
    // Nothing was created anywhere under the temp root besides what the test made.
    expect(readdirSync(root).sort()).toEqual(["demo-mesh", "outside.json"]);
    expect(readdirSync(join(dirs.meshDir, "configmaps"))).toEqual([]);
  }, 30_000);
});
