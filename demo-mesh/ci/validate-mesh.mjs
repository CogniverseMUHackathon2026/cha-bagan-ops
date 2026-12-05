#!/usr/bin/env node
// CI for the mesh repository (reports/gitops-design.md §8): validates every mesh object in a checkout before a
// remediation PR may merge. The local GitOps provider runs it on the PR head; GitHub Actions runs the same script
// (docs/gitops/validate-mesh.github-actions.yml). No dependencies; no network; reads files only.
//
//   node demo-mesh/ci/validate-mesh.mjs <dir> [--changed <file> ...] [--quiet]
//
// <dir> is the mesh root: <plural>/<name>.json (configmaps/, destinationrules/, virtualservices/, envoyfilters/).
// Checks: JSON validity; kind/apiVersion/metadata.name agree with the path; required fields; value types; policy
// bounds (maxConnections 1..100000, http1MaxPendingRequests >= 1, durations parse, retries 0..10, rate-limit tokens >= 1).
// Prints one JSON summary on stdout. Exit 0: valid. Exit 1: at least one error. Exit 2: usage error.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const KINDS = {
  configmaps: { kind: "ConfigMap", apiVersions: ["v1"] },
  destinationrules: { kind: "DestinationRule", apiVersions: ["networking.istio.io/v1", "networking.istio.io/v1beta1", "networking.istio.io/v1alpha3"] },
  virtualservices: { kind: "VirtualService", apiVersions: ["networking.istio.io/v1", "networking.istio.io/v1beta1", "networking.istio.io/v1alpha3"] },
  envoyfilters: { kind: "EnvoyFilter", apiVersions: ["networking.istio.io/v1alpha3"] },
};

const DNS1123 = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const DURATION = /^(\d+(\.\d+)?)(ms|s|m|h)$/;
const LOG_LEVELS = ["debug", "info", "warn", "error"];

/** Duration string ("10s", "250ms", "1.5m") in ms, or null when it does not parse. */
export function parseDuration(v) {
  if (typeof v !== "string") return null;
  const m = DURATION.exec(v.trim());
  if (!m) return null;
  return Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[3]];
}

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validates one parsed mesh object; returns the problems found (empty when valid). */
export function validateObject(obj, plural, fileName) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  const spec = KINDS[plural];
  if (!isObj(obj)) {
    err("", "top level must be a JSON object");
    return errors;
  }
  if (obj.kind !== spec.kind) err("kind", `expected "${spec.kind}" for ${plural}/, got ${JSON.stringify(obj.kind)}`);
  if (typeof obj.apiVersion !== "string" || !spec.apiVersions.includes(obj.apiVersion))
    err("apiVersion", `expected one of ${spec.apiVersions.join(", ")}, got ${JSON.stringify(obj.apiVersion)}`);
  const md = obj.metadata;
  if (!isObj(md)) err("metadata", "required object");
  else {
    if (typeof md.name !== "string" || !DNS1123.test(md.name)) err("metadata.name", `must be a DNS-1123 name, got ${JSON.stringify(md.name)}`);
    else if (fileName && md.name !== fileName) err("metadata.name", `"${md.name}" does not match the file name "${fileName}.json"`);
    if (md.namespace !== undefined && (typeof md.namespace !== "string" || !DNS_LABEL.test(md.namespace)))
      err("metadata.namespace", `must be a DNS label, got ${JSON.stringify(md.namespace)}`);
  }

  const int = (field, v, { min, max, required = false }) => {
    if (v === undefined) {
      if (required) err(field, "required");
      return;
    }
    if (typeof v !== "number" || !Number.isInteger(v)) return err(field, `must be an integer, got ${JSON.stringify(v)}`);
    if (min !== undefined && v < min) err(field, `must be >= ${min}, got ${v}`);
    if (max !== undefined && v > max) err(field, `must be <= ${max}, got ${v}`);
  };
  const dur = (field, v, { required = false, positive = false } = {}) => {
    if (v === undefined) {
      if (required) err(field, "required");
      return;
    }
    const ms = parseDuration(v);
    if (ms === null) return err(field, `must be a duration like "3s" or "250ms", got ${JSON.stringify(v)}`);
    if (positive && ms <= 0) err(field, `must be > 0, got ${JSON.stringify(v)}`);
  };
  const intString = (field, v, { min, max }) => {
    if (typeof v !== "string" || !/^-?\d+$/.test(v)) return err(field, `must be an integer string, got ${JSON.stringify(v)}`);
    const n = Number(v);
    if (n < min || n > max) err(field, `must be in ${min}..${max}, got ${n}`);
  };

  switch (spec.kind) {
    case "ConfigMap": {
      if (!isObj(obj.data)) {
        err("data", "required object of strings");
        break;
      }
      for (const [k, v] of Object.entries(obj.data)) {
        if (typeof v !== "string") {
          err(`data.${k}`, `ConfigMap values must be strings, got ${JSON.stringify(v)}`);
          continue;
        }
        if (k === "DB_POOL_SIZE") intString(`data.${k}`, v, { min: 1, max: 10_000 });
        else if (k === "DB_QUERY_MS") intString(`data.${k}`, v, { min: 0, max: 600_000 });
        else if (k === "DB_POOL_TIMEOUT_MS") intString(`data.${k}`, v, { min: 1, max: 600_000 });
        else if (k === "LOG_LEVEL" && !LOG_LEVELS.includes(v)) err(`data.${k}`, `must be one of ${LOG_LEVELS.join(", ")}, got "${v}"`);
      }
      break;
    }
    case "DestinationRule": {
      const s = obj.spec;
      if (!isObj(s)) {
        err("spec", "required object");
        break;
      }
      if (typeof s.host !== "string" || !s.host) err("spec.host", "required non-empty string");
      const tp = s.trafficPolicy;
      if (tp === undefined) break;
      if (!isObj(tp)) {
        err("spec.trafficPolicy", "must be an object");
        break;
      }
      const cp = tp.connectionPool;
      if (cp !== undefined) {
        if (!isObj(cp)) err("spec.trafficPolicy.connectionPool", "must be an object");
        else {
          if (cp.tcp !== undefined) {
            if (!isObj(cp.tcp)) err("spec.trafficPolicy.connectionPool.tcp", "must be an object");
            else int("spec.trafficPolicy.connectionPool.tcp.maxConnections", cp.tcp.maxConnections, { min: 1, max: 100_000 });
          }
          if (cp.http !== undefined) {
            if (!isObj(cp.http)) err("spec.trafficPolicy.connectionPool.http", "must be an object");
            else int("spec.trafficPolicy.connectionPool.http.http1MaxPendingRequests", cp.http.http1MaxPendingRequests, { min: 1, max: 1_000_000 });
          }
        }
      }
      const od = tp.outlierDetection;
      if (od !== undefined) {
        if (!isObj(od)) err("spec.trafficPolicy.outlierDetection", "must be an object");
        else {
          int("spec.trafficPolicy.outlierDetection.consecutive5xxErrors", od.consecutive5xxErrors, { min: 0, max: 1_000 });
          dur("spec.trafficPolicy.outlierDetection.interval", od.interval, { positive: true });
          dur("spec.trafficPolicy.outlierDetection.baseEjectionTime", od.baseEjectionTime, { positive: true });
          int("spec.trafficPolicy.outlierDetection.maxEjectionPercent", od.maxEjectionPercent, { min: 0, max: 100 });
        }
      }
      break;
    }
    case "VirtualService": {
      const s = obj.spec;
      if (!isObj(s)) {
        err("spec", "required object");
        break;
      }
      if (!Array.isArray(s.hosts) || s.hosts.length === 0 || s.hosts.some((h) => typeof h !== "string" || !h))
        err("spec.hosts", "required non-empty array of host names");
      if (!Array.isArray(s.http) || s.http.length === 0) {
        err("spec.http", "required non-empty array of routes");
        break;
      }
      s.http.forEach((route, i) => {
        const p = `spec.http[${i}]`;
        if (!isObj(route)) return err(p, "must be an object");
        dur(`${p}.timeout`, route.timeout, { positive: true });
        if (route.retries !== undefined) {
          if (!isObj(route.retries)) return err(`${p}.retries`, "must be an object");
          int(`${p}.retries.attempts`, route.retries.attempts, { min: 0, max: 10, required: true });
          dur(`${p}.retries.perTryTimeout`, route.retries.perTryTimeout, { positive: true });
          if (route.retries.retryOn !== undefined && (typeof route.retries.retryOn !== "string" || !route.retries.retryOn))
            err(`${p}.retries.retryOn`, "must be a non-empty string");
        }
      });
      break;
    }
    case "EnvoyFilter": {
      const s = obj.spec;
      if (!isObj(s)) {
        err("spec", "required object");
        break;
      }
      const rl = s.local_rate_limit;
      if (rl === undefined) break;
      const tb = isObj(rl) ? rl.token_bucket : undefined;
      if (!isObj(tb)) {
        err("spec.local_rate_limit.token_bucket", "required object");
        break;
      }
      int("spec.local_rate_limit.token_bucket.max_tokens", tb.max_tokens, { min: 1, max: 10_000_000, required: true });
      int("spec.local_rate_limit.token_bucket.tokens_per_fill", tb.tokens_per_fill, { min: 1, max: 10_000_000 });
      dur("spec.local_rate_limit.token_bucket.fill_interval", tb.fill_interval, { required: true, positive: true });
      break;
    }
  }
  return errors;
}

function listJson(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".") || name === "node_modules" || name === "ci") continue;
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (name.endsWith(".json")) out.push(relative(root, abs).split(sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

/** Validates a mesh checkout. `changed` (repo-relative paths) are reported and must exist or be deleted on purpose. */
export function validateMesh(rootDir, { changed = [] } = {}) {
  const root = resolve(rootDir);
  const errors = [];
  const warnings = [];
  const files = listJson(root);
  const seen = new Map();
  for (const rel of files) {
    const parts = rel.split("/");
    const plural = parts.length === 2 ? parts[0] : null;
    if (parts.length === 1) {
      warnings.push({ file: rel, field: "", message: "JSON file at the repository root is not a mesh object; skipped" });
      continue;
    }
    if (!plural || !KINDS[plural]) {
      errors.push({ file: rel, field: "", message: `mesh objects live at <${Object.keys(KINDS).join("|")}>/<name>.json` });
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(readFileSync(join(root, rel), "utf-8"));
    } catch (e) {
      errors.push({ file: rel, field: "", message: `invalid JSON: ${e.message}` });
      continue;
    }
    for (const e of validateObject(obj, plural, parts[1].replace(/\.json$/, ""))) errors.push({ file: rel, ...e });
    const key = `${KINDS[plural].kind}/${obj?.metadata?.namespace ?? ""}/${obj?.metadata?.name ?? ""}`;
    if (seen.has(key)) errors.push({ file: rel, field: "metadata.name", message: `duplicate object, also defined in ${seen.get(key)}` });
    else seen.set(key, rel);
  }
  for (const c of changed) {
    const norm = c.replace(/\\/g, "/").replace(/^\.\//, "");
    if (norm.startsWith("/") || norm.split("/").includes("..")) errors.push({ file: c, field: "", message: "changed path must be relative to the mesh root" });
    else if (!existsSync(join(root, norm))) warnings.push({ file: norm, field: "", message: "changed file is absent at this revision (deleted)" });
    else if (!files.includes(norm)) warnings.push({ file: norm, field: "", message: "changed file is not a mesh object" });
  }
  return { ok: errors.length === 0, checked: files.length, changed, errors, warnings };
}

function main(argv) {
  const args = argv.slice(2);
  const dir = args.find((a) => !a.startsWith("--"));
  const ci = args.indexOf("--changed");
  const changed = ci >= 0 ? args.slice(ci + 1).filter((a) => !a.startsWith("--")) : [];
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
    process.stdout.write(JSON.stringify({ ok: false, usage: "node validate-mesh.mjs <mesh-dir> [--changed <file> ...]", error: `not a directory: ${dir ?? "(none)"}` }) + "\n");
    return 2;
  }
  const result = validateMesh(dir, { changed: changed.filter((c) => c !== dir) });
  process.stdout.write(JSON.stringify({ name: "validate-mesh", ...result }) + "\n");
  if (!args.includes("--quiet")) {
    for (const e of result.errors) process.stderr.write(`error  ${e.file}${e.field ? ` ${e.field}` : ""}: ${e.message}\n`);
    for (const w of result.warnings) process.stderr.write(`warn   ${w.file}: ${w.message}\n`);
    process.stderr.write(`validate-mesh: ${result.checked} object(s), ${result.errors.length} error(s), ${result.warnings.length} warning(s)\n`);
  }
  return result.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main(process.argv);
