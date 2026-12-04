// Typed API failures for the incident routes. Services throw HttpError; routes turn it into the
// Section 12 body { error, message, detail, ...extra }. Anything else falls through to handle().

import { ConcurrencyError } from "@ops/adapters/src/db/incidentStore";
import { apiError, handle } from "../http";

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

/** handle() + HttpError mapping + one retry on an optimistic-concurrency conflict. */
export function respond(fn: () => Promise<Response>): Promise<Response> {
  return handle(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof HttpError) return apiError(e.status, e.code, e.message, e.detail, e.extra);
        if (e instanceof ConcurrencyError) {
          if (attempt < 2) continue;
          return apiError(409, "CONCURRENT_UPDATE", e.message, "Another request changed this incident first; reload it and retry");
        }
        throw e;
      }
    }
  });
}
