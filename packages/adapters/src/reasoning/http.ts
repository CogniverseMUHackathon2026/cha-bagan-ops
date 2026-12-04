// Shared HTTP plumbing for the LLM adapters: timeout, typed errors, and key redaction.
// API keys travel only in request headers and are never placed in errors, logs or results.

export class ReasoningHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    /** 408/429/5xx and network failures are worth a retry; 4xx (bad key, bad request) are not. */
    public readonly retryable: boolean,
  ) {
    super(message);
  }
}

export function redact(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  return out;
}

export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  secrets: (string | undefined)[],
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const name = (e as Error)?.name;
    const msg = name === "TimeoutError" || name === "AbortError" ? `timed out after ${timeoutMs} ms` : `network error: ${(e as Error)?.message ?? e}`;
    throw new ReasoningHttpError(redact(msg, secrets), null, true);
  }
  const text = await res.text();
  if (!res.ok) {
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    throw new ReasoningHttpError(redact(`HTTP ${res.status}: ${text.slice(0, 300)}`, secrets), res.status, retryable);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ReasoningHttpError("response body is not JSON", res.status, true);
  }
}

/** Placeholder values from .env.example ("your-…-key-here") count as no key. */
export function usableKey(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v || /^your[-_]|key[-_]?here|changeme|placeholder|^x+$/i.test(v)) return undefined;
  return v;
}
