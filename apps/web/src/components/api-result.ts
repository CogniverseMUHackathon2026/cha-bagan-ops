// The API response shape and how its errors read (pure: no React, importable from tests).

export interface ApiResult {
  status: number;
  ok: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
}

/** The server's error, word for word: status + code, message, detail. */
export interface ApiErrorView {
  head: string;
  message: string;
  detail?: string;
}
export function apiError(r: ApiResult): ApiErrorView {
  const j = (r.json ?? {}) as { error?: string; message?: string; detail?: string };
  // 403 is a permission decision, not a failure: say so plainly (the server's code stays visible).
  if (r.status === 403 && j.error !== "CROSS_SITE_REQUEST") {
    return {
      head: `403 Permission denied · ${j.error ?? "FORBIDDEN"}`,
      message: j.message ?? "Your account is not allowed to do this",
      detail: typeof j.detail === "string" ? j.detail : "Nothing was changed. Ask an admin, or escalate the incident to a human owner.",
    };
  }
  return {
    head: `${r.status || "—"} ${j.error ?? "ERROR"}`,
    message: j.message ?? "The request failed without a message",
    detail: typeof j.detail === "string" ? j.detail : undefined,
  };
}
