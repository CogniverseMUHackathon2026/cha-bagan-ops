// Typed API failures for the incident routes. Services throw HttpError; routes turn it into the
// Section 12 body { error, message, detail, ...extra }. Anything else falls through to handle().

import { ConcurrencyError } from "@ops/adapters/src/db/incidentStore";
import { apiError, handle, readJson } from "../http";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly detail: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const badRequest = (code: string, message: string, detail: string, extra: Record<string, unknown> = {}) =>
  new HttpError(400, code, message, detail, extra);
export const unprocessable = (code: string, message: string, detail: string, extra: Record<string, unknown> = {}) =>
  new HttpError(422, code, message, detail, extra);
export const notFound = (code: string, message: string, detail: string, extra: Record<string, unknown> = {}) =>
  new HttpError(404, code, message, detail, extra);
export const forbidden = (code: string, message: string, detail: string, extra: Record<string, unknown> = {}) =>
  new HttpError(403, code, message, detail, extra);
export const conflict = (code: string, message: string, detail: string, extra: Record<string, unknown> = {}) =>
  new HttpError(409, code, message, detail, extra);

/**
 * handle() + HttpError mapping + retries on an optimistic-concurrency conflict. `fn` is re-run from the start on a
 * conflict, so it must not read the request body (a body can be read only once): routes with a body use respondJson.
 */
export function respond(fn: () => Promise<Response>): Promise<Response> {
  return handle(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof HttpError) return apiError(e.status, e.code, e.message, e.detail, e.extra);
        if (e instanceof ConcurrencyError) {
          if (attempt < 2) continue;
          return apiError(409, "CONCURRENT_UPDATE", e.message, "Another request changed this incident first; reload it and retry", { retryable: true });
        }
        throw e;
      }
    }
  });
}

/**
 * Parses the JSON body once (413 / 400 / 422 on bad input), then runs `fn` under respond(): a command retried after a
 * concurrent write sees the same parsed body instead of failing with "Body is unusable".
 */
export function respondJson(req: Request, fn: (body: Record<string, unknown> | null) => Promise<Response>): Promise<Response> {
  return handle(async () => {
    const body = await readJson(req);
    if (body instanceof Response) return body;
    return respond(() => fn(body));
  });
}
