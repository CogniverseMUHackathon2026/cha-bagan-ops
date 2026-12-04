// Architecture test (Section 19, "Enforce and test it"): the hexagonal boundary is checked on every run.
// The domain core imports nothing but itself: no framework, DB driver, HTTP client, LLM SDK, telemetry
// client, Node built-in or adapter. Adapters never import the apps. This test fails the build otherwise.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { repo } from "../helpers";

const CORE_SRC = repo("packages/core/src");
const ADAPTERS_SRC = repo("packages/adapters/src");

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "node_modules") continue;
      out.push(...tsFiles(p));
    } else if (/\.(ts|tsx|mts|cts)$/.test(name) && !name.endsWith(".d.ts")) {
      out.push(p);
    }
  }
  return out;
}

/** Every module specifier in a file: static imports/exports, dynamic import(), require(). Comments are stripped first. */
export function importsOf(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  const specs: string[] = [];
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"']+)["']/g,
    /\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s+from\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)\s*\.\w+/g, // import("./x").Type in type positions
  ];
  for (const re of patterns) for (const m of code.matchAll(re)) specs.push(m[1]);
  return [...new Set(specs)];
}

interface Violation {
  file: string;
  spec: string;
  why: string;
}

/** The core rule: relative imports only, and they must stay inside packages/core/src. */
export function coreViolations(file: string, source: string): Violation[] {
  const out: Violation[] = [];
  for (const spec of importsOf(source)) {
    if (spec.startsWith("node:")) out.push({ file, spec, why: "Node built-in in the domain core" });
    else if (!spec.startsWith(".")) out.push({ file, spec, why: "non-relative import (package, SDK, driver or adapter) in the domain core" });
    else {
      const target = resolve(dirname(file), spec);
      if (target !== CORE_SRC && !target.startsWith(CORE_SRC + sep)) {
        out.push({ file, spec, why: `relative import escapes packages/core/src (→ ${relative(repo(), target)})` });
      }
    }
  }
  return out;
}

/** Ambient I/O is forbidden in the core too: no global fetch, no process, no timers that hide time from the Clock port. */
const AMBIENT_IO: { re: RegExp; why: string }[] = [
  { re: /\bfetch\s*\(/, why: "global fetch (HTTP belongs in an adapter)" },
  { re: /\bprocess\.(env|argv|exit|cwd)\b/, why: "process access (configuration comes in through ports/arguments)" },
  { re: /\bnew\s+WebSocket\b|\bXMLHttpRequest\b/, why: "network client" },
];

describe("architecture: the domain core is pure (hexagonal boundary)", () => {
  const files = tsFiles(CORE_SRC);

  it("finds the core sources", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it("imports only its own modules, by relative path", () => {
    const violations = files.flatMap((f) => coreViolations(f, readFileSync(f, "utf-8")));
    expect(violations.map((v) => `${relative(repo(), v.file)}: "${v.spec}" — ${v.why}`)).toEqual([]);
  });

  it("does no ambient I/O (fetch, process.env, sockets)", () => {
    const hits: string[] = [];
    for (const f of files) {
      const code = readFileSync(f, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const rule of AMBIENT_IO) if (rule.re.test(code)) hits.push(`${relative(repo(), f)}: ${rule.why}`);
    }
    expect(hits).toEqual([]);
  });

  it("declares no runtime dependencies in its package.json", () => {
    const pkg = JSON.parse(readFileSync(repo("packages/core/package.json"), "utf-8"));
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
    expect(Object.keys(pkg.peerDependencies ?? {})).toEqual([]);
  });

  it("owns the ports Section 19 requires", () => {
    const ports = readFileSync(join(CORE_SRC, "ports.ts"), "utf-8");
    for (const port of ["MetricsQuery", "LogQuery", "TraceQuery", "ChangeEvent", "Remediation", "Reasoning", "Notification", "AuditStore", "Clock"]) {
      expect(ports, `port ${port}`).toMatch(new RegExp(`export interface ${port}\\b`));
    }
  });

  it("owns the driving port IncidentCommand (with its handler and bus) and the Notifier / ChangeEventSource ports", () => {
    const ports = readFileSync(join(CORE_SRC, "ports.ts"), "utf-8");
    expect(ports).toMatch(/export\s+type\s+IncidentCommand\b/);
    for (const port of ["IncidentCommandHandler", "CommandBus", "Notifier", "ChangeEventSource"]) {
      expect(ports, `port ${port}`).toMatch(new RegExp(`export interface ${port}\\b`));
    }
  });

  it("the pipeline, command handler and change search live in the core and stay pure", () => {
    for (const dir of ["pipeline", "changes"]) {
      const inDir = files.filter((f) => f.startsWith(join(CORE_SRC, dir) + sep));
      expect(inDir.length, `core/src/${dir}`).toBeGreaterThan(0);
      expect(inDir.flatMap((f) => coreViolations(f, readFileSync(f, "utf-8")))).toEqual([]);
    }
  });
});

describe("architecture: adapters depend on the core, never on the apps", () => {
  const files = tsFiles(ADAPTERS_SRC);

  it("no adapter imports apps/* (web, worker) or a Next.js module", () => {
    const bad: string[] = [];
    for (const f of files) {
      for (const spec of importsOf(readFileSync(f, "utf-8"))) {
        const target = spec.startsWith(".") ? resolve(dirname(f), spec) : "";
        const intoApps = target.startsWith(repo("apps") + sep);
        if (intoApps || /^(web|worker)(\/|$)/.test(spec) || /^next(\/|$)/.test(spec) || spec.startsWith("@/")) {
          bad.push(`${relative(repo(), f)}: "${spec}"`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("adapter package.json does not depend on an app", () => {
    const pkg = JSON.parse(readFileSync(repo("packages/adapters/package.json"), "utf-8"));
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    expect(Object.keys(deps).filter((d) => d === "web" || d === "worker" || d === "next")).toEqual([]);
  });
});

describe("architecture test is not vacuous (the scanner catches violations)", () => {
  const fake = join(CORE_SRC, "slo", "fake.ts");
  it.each([
    [`import postgres from "postgres";`, "non-relative"],
    [`import { readFileSync } from "node:fs";`, "Node built-in"],
    [`import { GeminiReasoning } from "@ops/adapters";`, "non-relative"],
    [`export * from "../../../adapters/src/db/stores";`, "escapes"],
    [`const sdk = await import("@google/genai");`, "non-relative"],
    [`const pg = require("pg");`, "non-relative"],
    [`import type { NextRequest } from "next/server";`, "non-relative"],
  ])("flags %s", (src, why) => {
    const v = coreViolations(fake, src);
    expect(v.length).toBe(1);
    expect(v[0].why).toContain(why);
  });

  it("accepts relative imports inside the core and ignores commented-out imports", () => {
    expect(coreViolations(fake, `import { classify } from "./sli";\nimport type { Clock } from "../ports";`)).toEqual([]);
    expect(coreViolations(fake, `// import postgres from "postgres";\n/* import x from "node:fs" */`)).toEqual([]);
  });
});
