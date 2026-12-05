// Error bodies follow the statement's shape: { error, message, detail } (Section 12).

import { randomUUID } from "node:crypto";

export function apiError(
  status: number,
  error: string,
  message: string,
  detail: string,
  extra: Record<string, unknown> = {},
): Response {
  return Response.json({ error, message, detail, ...extra }, { status });
}

const UNAVAILABLE = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "CONNECT_TIMEOUT", "CONNECTION_CLOSED", "ENOTFOUND"]);
/** Postgres rejecting a value's bytes (e.g. a NUL in text): the caller's input, not a server fault. */
const PG_BAD_TEXT = new Set(["22021", "22P05"]);

/**
 * Runs a handler and turns unexpected failures into a readable error instead of a stack trace. A thrown Response
 * (from the validation helpers below) is returned as is. A 500 never echoes the internal error: the detail names an
 * id that the server log carries next to the real error.
 */
export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Response) return err;
    const code = (err as { code?: string }).code ?? "";
    if (UNAVAILABLE.has(code)) {
      console.error("[api]", err);
      return apiError(
        503,
        "STORE_UNAVAILABLE",
        "The platform's state store is unreachable",
        "Start Postgres (pnpm db:up) and retry; no state was changed",
      );
    }
    if (PG_BAD_TEXT.has(code)) {
      return apiError(422, "INVALID_FIELD", "A value contains bytes that cannot be stored", "Remove NUL (\\u0000) and other invalid characters from the request");
    }
    const errorId = randomUUID();
    console.error(`[api] internal error ${errorId}`, err);
    return apiError(500, "INTERNAL", "Unexpected server error", `internal error; see server log with id ${errorId}`, { errorId });
  }
}

/** Request bodies above this size are refused with 413 before they are parsed. */
export const MAX_BODY_BYTES = 1_000_000;
const MAX_DEPTH = 32;

async function readLimited(req: Request, max: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * Where a parsed body breaks the input rules: a NUL byte in any string or key, or nesting deeper than MAX_DEPTH.
 * Iterative, so a hostile body cannot overflow the stack.
 */
function badValue(root: unknown): { path: string; problem: "nul" | "depth" } | null {
  const stack: [unknown, string, number][] = [[root, "", 0]];
  while (stack.length) {
    const [v, path, depth] = stack.pop()!;
    if (typeof v === "string") {
      if (v.includes("\u0000")) return { path: path || "body", problem: "nul" };
    } else if (v !== null && typeof v === "object") {
      if (depth >= MAX_DEPTH) return { path: path || "body", problem: "depth" };
      if (Array.isArray(v)) v.forEach((x, i) => stack.push([x, `${path}[${i}]`, depth + 1]));
      else {
        for (const [k, x] of Object.entries(v)) {
          const p = path ? `${path}.${k}` : k;
          if (k.includes("\u0000")) return { path: p, problem: "nul" };
          stack.push([x, p, depth + 1]);
        }
      }
    }
  }
  return null;
}

/** `application/json`, optionally with parameters (`; charset=utf-8`). */
export function isJsonContentType(value: string): boolean {
  return value.split(";")[0].trim().toLowerCase() === "application/json";
}

const unsupportedMediaType = (got: string | null) =>
  apiError(
    415,
    "UNSUPPORTED_MEDIA_TYPE",
    got === null ? "A request body needs Content-Type: application/json" : `Content-Type "${got.slice(0, 100)}" is not accepted`,
    'Send the body as JSON with the header "Content-Type: application/json"',
    { contentType: got === null ? null : got.slice(0, 100) },
  );

/** host[:port] of the request as the client addressed it (Host, or the proxy's X-Forwarded-Host). */
function requestHosts(req: Request): string[] {
  const out: string[] = [];
  for (const h of [req.headers.get("host"), req.headers.get("x-forwarded-host")]) {
    for (const part of (h ?? "").split(",")) if (part.trim()) out.push(part.trim().toLowerCase());
  }
  try {
    out.push(new URL(req.url).host.toLowerCase());
  } catch {
    /* relative URL: Host only */
  }
  return out;
}

/**
 * Cross-site request forgery guard for state-changing requests. Identity is a body field (demo-grade; production
 * identity is out of scope), so a page on another site must not be able to submit one through a visitor's browser:
 * a browser always sends Origin on a cross-origin POST/PUT/PATCH, and it must name this host. Callers that send no
 * Origin (curl, the check scripts, demo-mesh, the worker) are not browsers and are unaffected.
 */
export function crossOriginProblem(req: Request): Response | null {
  const origin = req.headers.get("origin");
  const refuse = (why: string) =>
    apiError(403, "CROSS_ORIGIN", "Cross-origin requests may not change the platform's state", why, { origin: origin?.slice(0, 200) ?? null });
  if ((req.headers.get("sec-fetch-site") ?? "").toLowerCase() === "cross-site") return refuse("The browser marked this request cross-site; use the platform's own UI or a non-browser client");
  if (origin === null) return null;
  let o: URL;
  try {
    o = new URL(origin); // "null" (sandboxed frame, file://) is not a URL
  } catch {
    return refuse(`Origin "${origin.slice(0, 100)}" is not this platform`);
  }
  const hosts = requestHosts(req);
  // A proxy that forwards Host without the port (nginx `$host`) still names the same machine.
  const same = hosts.some((h) => h === o.host.toLowerCase() || (!/:\d+$/.test(h) && h === o.hostname.toLowerCase()));
  return same ? null : refuse(`Origin ${o.origin} does not match this host (${hosts[0] ?? "unknown"})`);
}

/**
 * Parses a JSON body: null for an empty body; a Response for a body that is too large (413), malformed (400), not an
 * object (400), nested too deeply or carrying a NUL byte (422 INVALID_FIELD naming the field). `maxBytes` defaults to
 * MAX_BODY_BYTES; only a bulk ingest route (a live telemetry snapshot) passes a larger limit.
 */
export async function readJson(req: Request, maxBytes: number = MAX_BODY_BYTES): Promise<Record<string, unknown> | null | Response> {
  const crossSite = crossOriginProblem(req);
  if (crossSite) return crossSite;
  const contentType = req.headers.get("content-type");
  if (contentType !== null && !isJsonContentType(contentType)) return unsupportedMediaType(contentType);
  const tooLarge = () =>
    apiError(413, "PAYLOAD_TOO_LARGE", `Request body is larger than ${maxBytes} bytes`, "Send only the fields the endpoint documents");
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) return tooLarge();
  const text = await readLimited(req, maxBytes);
  if (text === null) return tooLarge();
  if (!text.trim()) return null;
  // A body is read only when it is declared JSON (an empty body may come without a content type, e.g. curl -X POST).
  if (contentType === null) return unsupportedMediaType(null);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return apiError(400, "INVALID_JSON", "Request body is not valid JSON", "Check quoting and commas in the body");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return apiError(400, "INVALID_BODY", "Request body must be a JSON object", "Send an object such as {\"objective\": 0.999}");
  }
  const bad = badValue(body);
  if (bad?.problem === "nul") return apiError(422, "INVALID_FIELD", `${bad.path} contains a NUL byte`, "Remove \\u0000 from the value; it is never valid input", { field: bad.path });
  if (bad) return apiError(422, "INVALID_FIELD", `${bad.path} is nested too deeply`, `At most ${MAX_DEPTH} levels of objects and arrays`, { field: bad.path });
  return body as Record<string, unknown>;
}

/**
 * Throws a 422 Response (handled by handle()/respond()) when a route parameter or query value carries a NUL byte or
 * is absurdly long; such values are never valid identifiers and must not reach the store.
 */
export function assertCleanParams(values: Record<string, string | null | undefined> | URLSearchParams, kind = "parameter"): void {
  const entries = values instanceof URLSearchParams ? [...values.entries()] : Object.entries(values);
  for (const [k, v] of entries) {
    if (k.includes("\u0000")) throw apiError(422, "INVALID_FIELD", `A ${kind} name contains a NUL byte`, "Remove \\u0000 from the request", { field: k.replace(/\u0000/g, "\\u0000") });
    if (typeof v !== "string") continue;
    if (v.includes("\u0000")) throw apiError(422, "INVALID_FIELD", `${kind} "${k}" contains a NUL byte`, "Remove \\u0000 from the value; it is never a valid identifier", { field: k });
    if (v.length > 500) throw apiError(422, "INVALID_FIELD", `${kind} "${k}" is too long`, "At most 500 characters", { field: k });
  }
}

/** Throws 422 UNKNOWN_FIELD when a body carries fields outside the endpoint's contract. */
export function assertKnownFields(body: Record<string, unknown> | null, allowed: readonly string[]): void {
  if (!body) return;
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length) {
    throw apiError(422, "UNKNOWN_FIELD", `Unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`, `Allowed fields: ${allowed.join(", ")}`, { fields: unknown });
  }
}

export function intParam(value: string | null, fallback: number, min: number, max: number): number | null {
  if (value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}
