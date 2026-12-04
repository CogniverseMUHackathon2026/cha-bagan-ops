// Error bodies follow the statement's shape: { error, message, detail } (Section 12).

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

/** Runs a handler and turns unexpected failures into a readable error instead of a stack trace. */
export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    const code = (err as { code?: string }).code ?? "";
    console.error("[api]", err);
    if (UNAVAILABLE.has(code)) {
      return apiError(
        503,
        "STORE_UNAVAILABLE",
        "The platform's state store is unreachable",
        "Start Postgres (pnpm db:up) and retry; no state was changed",
      );
    }
    return apiError(500, "INTERNAL", "Unexpected server error", err instanceof Error ? err.message : String(err));
  }
}

/** Parses a JSON body; returns null for an empty body, or a 400 Response for malformed JSON. */
export async function readJson(req: Request): Promise<Record<string, unknown> | null | Response> {
  const text = await req.text();
  if (!text.trim()) return null;
  try {
    const body = JSON.parse(text);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return apiError(400, "INVALID_BODY", "Request body must be a JSON object", "Send an object such as {\"objective\": 0.999}");
    }
    return body as Record<string, unknown>;
  } catch {
    return apiError(400, "INVALID_JSON", "Request body is not valid JSON", "Check quoting and commas in the body");
  }
}

export function intParam(value: string | null, fallback: number, min: number, max: number): number | null {
  if (value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}
