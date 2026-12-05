// Errors raised by the GitProvider adapters. `transient` tells the GitOps driver whether a bounded retry may help;
// everything else is a decision for the state machine (escalate, re-plan). Messages never contain a credential.

import { GitError, GitUnsafeInputError } from "./gitCli";

export type GitProviderErrorCode =
  | "not_found"
  | "precondition_failed"
  | "branch_in_use"
  | "no_change"
  | "unsafe_input"
  | "unsupported"
  | "auth"
  | "forbidden"
  | "conflict"
  | "rate_limited"
  | "unavailable"
  | "invalid";

export class GitProviderError extends Error {
  constructor(
    readonly code: GitProviderErrorCode,
    message: string,
    readonly transient = false,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GitProviderError";
  }
}

/** True when an error from a provider call may succeed on retry (timeouts, locks, 5xx, rate limits, network). */
export function isTransientGitError(e: unknown): boolean {
  if (e instanceof GitProviderError) return e.transient;
  if (e instanceof GitError) return e.transient;
  if (e instanceof GitUnsafeInputError) return false;
  const name = (e as { name?: string } | null)?.name;
  if (name === "AbortError" || name === "TimeoutError" || name === "BulkheadFullError") return true;
  const code = (e as { code?: string; cause?: { code?: string } } | null)?.cause?.code ?? (e as { code?: string } | null)?.code;
  return typeof code === "string" && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_)/.test(code);
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
