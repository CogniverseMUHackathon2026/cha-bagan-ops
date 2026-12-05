// GitOps connection input rules (pure). Adapters and the API call these before any git command or REST request,
// so a branch, path or locator can never smuggle an option ("-x"), escape a directory ("..") or carry a secret.
import type { GitProviderKind } from "./provider";

/** Never a secret: a reference to where the secret lives (env var name) or a stored, encrypted App credential id. */
export type GitOpsAuthRef =
  | { kind: "none" }
  | { kind: "token_ref"; ref: string }
  | { kind: "github_app"; appCredentialId: string; installationId: number };

export interface GitOpsConnectionInput {
  provider: GitProviderKind;
  repositoryId: string;
  locator: string;
  targetBranch: string;
  managedPaths: string[];
  controller: string;
  auth: GitOpsAuthRef;
  mergeMode: "platform" | "forge_human";
  requiredChecks: string[];
  ciTimeoutS: number;
  syncTimeoutS: number;
  enabled: boolean;
  allowPlatformMerge: boolean;
  probeWrite: boolean;
}

export interface ConnectionInputError {
  field: string;
  code: "REQUIRED" | "INVALID" | "OUT_OF_RANGE" | "SECRET_IN_BODY" | "CONSENT_REQUIRED";
  message: string;
}

export type ConnectionInputResult =
  | { ok: true; value: GitOpsConnectionInput }
  | { ok: false; code: "SECRET_IN_BODY" | "INVALID_INPUT"; errors: ConnectionInputError[] };

export const OPS_BRANCH_PREFIX = "ops/";
export const OPS_BRANCH_RE = /^ops\/[a-z0-9._/-]+$/;
export const CI_TIMEOUT_RANGE_S = { min: 30, max: 7200, default: 600 } as const;
export const SYNC_TIMEOUT_RANGE_S = { min: 30, max: 86400, default: 300 } as const;

const TOKEN_SHAPED = /^(ghp_|github_pat_|ghs_|gho_|ghu_|ghr_)/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A value shaped like a GitHub token (classic PAT, fine-grained PAT, App/OAuth/user/refresh tokens). */
export function looksLikeSecret(value: string): boolean {
  return TOKEN_SHAPED.test(value.trim());
}

/** Dotted key path of the first token-shaped string anywhere in `raw`, or null. */
export function findSecretInBody(raw: unknown, at = ""): string | null {
  if (typeof raw === "string") return looksLikeSecret(raw) ? at || "(body)" : null;
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) {
      const hit = findSecretInBody(raw[i], `${at}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const hit = findSecretInBody(v, at ? `${at}.${k}` : k);
      if (hit) return hit;
    }
  }
  return null;
}

/** A git branch name safe to pass as an argument: no option prefix, no "..", no ref-name specials. */
export function isSafeBranchName(name: string): boolean {
  if (typeof name !== "string" || name.length === 0 || name.length > 200) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) return false;
  if (name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock")) return false;
  if (name.split("/").some((seg) => seg.startsWith(".") || seg.length === 0)) return false;
  return true;
}

/** A branch the platform may write or delete: only under `ops/`. */
export function isOpsBranch(name: string): boolean {
  return isSafeBranchName(name) && OPS_BRANCH_RE.test(name);
}

/** A repository-relative path: forward slashes, no leading "/" or "-", no "." or ".." segments, no control chars. */
export function isSafeRepoPath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) return false;
  if (CONTROL.test(path) || path.includes("\\") || path.includes(":")) return false;
  if (path.startsWith("/") || path.startsWith("-")) return false;
  const segs = path.replace(/\/+$/, "").split("/");
  return segs.every((s) => s.length > 0 && s !== "." && s !== ".." && !s.startsWith("-"));
}

function normManaged(p: string): string {
  return p.replace(/\/+$/, "");
}

/** True when `path` equals a managed path or sits under a managed directory. Unsafe paths are never managed. */
export function pathManaged(path: string, managedPaths: string[]): boolean {
  if (!isSafeRepoPath(path)) return false;
  return managedPaths.some((raw) => {
    if (!isSafeRepoPath(raw)) return false;
    const mp = normManaged(raw);
    return path === mp || path.startsWith(mp + "/");
  });
}

/** Lexically normalise an absolute path (either separator, optional drive letter); null if it is not absolute. */
export function normaliseAbsolutePath(p: string): string | null {
  if (typeof p !== "string" || CONTROL.test(p)) return null;
  const s = p.replace(/\\/g, "/");
  const m = /^([A-Za-z]:)?\//.exec(s);
  if (!m) return null;
  const drive = m[1] ? m[1].toLowerCase() : "";
  const out: string[] = [];
  for (const seg of s.slice(m[0].length).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return `${drive}/${out.join("/")}`;
}

/** Lexical containment check for the `path_allowlist` validation (the adapter also resolves symlinks). */
export function isUnderRoot(locator: string, root: string): boolean {
  const a = normaliseAbsolutePath(locator);
  const r = normaliseAbsolutePath(root);
  if (!a || !r) return false;
  const ci = /^[a-z]:\//.test(r);
  const A = ci ? a.toLowerCase() : a;
  const R = (ci ? r.toLowerCase() : r).replace(/\/$/, "");
  return A === R || A.startsWith(R + "/");
}

export function isSafeLocator(provider: GitProviderKind, locator: string): boolean {
  if (typeof locator !== "string" || locator.length === 0 || locator.length > 1024 || CONTROL.test(locator)) return false;
  if (provider === "github") return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(locator) && !locator.endsWith("/..") && !locator.endsWith("/.");
  if (locator.startsWith("-")) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(locator)) return false;
  return normaliseAbsolutePath(locator) !== null;
}

/** Deterministic `ops/` branch for one remediation; safe by construction. */
export function remediationBranchName(i: { incidentId: string; actionId: string; strategy: "commit_revert" | "field_forward_fix" | "compensating"; diffDigest: string }): string {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/\.{2,}/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 40) || "x";
  const kind = i.strategy === "commit_revert" ? "revert" : i.strategy === "field_forward_fix" ? "fix" : "compensate";
  return `${OPS_BRANCH_PREFIX}${kind}/${slug(i.incidentId)}/${slug(i.actionId)}-${slug(i.diffDigest).slice(0, 12)}`;
}

function pick(o: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined) return o[k];
  return undefined;
}

/**
 * Validate a connection create/validate body (snake_case as sent by the API, camelCase also accepted).
 * A token-shaped value anywhere refuses the whole body with SECRET_IN_BODY (the API answers 422).
 * `requireMergeConsent` (default true): merge_mode "platform" needs an explicit allow_platform_merge: true.
 */
export function validateConnectionInput(raw: unknown, opts: { requireMergeConsent?: boolean } = {}): ConnectionInputResult {
  const secretAt = findSecretInBody(raw);
  if (secretAt) {
    return {
      ok: false,
      code: "SECRET_IN_BODY",
      errors: [{ field: secretAt, code: "SECRET_IN_BODY", message: `"${secretAt}" holds a token-shaped value; store it in an env var and send auth {kind:"token_ref", ref:"env:NAME"}` }],
    };
  }
  const errors: ConnectionInputError[] = [];
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const err = (field: string, code: ConnectionInputError["code"], message: string) => errors.push({ field, code, message });
  const str = (field: string, ...keys: string[]): string => {
    const v = pick(o, ...keys);
    if (v === undefined || v === null || v === "") {
      err(field, "REQUIRED", `${field} is required`);
      return "";
    }
    if (typeof v !== "string") {
      err(field, "INVALID", `${field} must be a string`);
      return "";
    }
    return v.trim();
  };

  const providerRaw = str("provider", "provider");
  const provider: GitProviderKind = providerRaw === "github" ? "github" : "local";
  if (providerRaw && providerRaw !== "local" && providerRaw !== "github") err("provider", "INVALID", 'provider must be "local" or "github"');

  const repositoryId = str("repository_id", "repository_id", "repositoryId");
  if (repositoryId && !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(repositoryId)) err("repository_id", "INVALID", "repository_id must be slash-separated [A-Za-z0-9._-] segments");
  if (repositoryId.length > 200) err("repository_id", "INVALID", "repository_id is too long");

  const locator = str("locator", "locator");
  if (locator && !isSafeLocator(provider, locator)) {
    err("locator", "INVALID", provider === "github" ? 'github locator must be "owner/name"' : "local locator must be an absolute path without '..' segments");
  }

  const targetBranch = str("target_branch", "target_branch", "targetBranch");
  if (targetBranch && !isSafeBranchName(targetBranch)) err("target_branch", "INVALID", "target_branch is not a safe git branch name");
  if (targetBranch.startsWith(OPS_BRANCH_PREFIX)) err("target_branch", "INVALID", "target_branch must not be under ops/ (reserved for remediation branches)");

  const mpRaw = pick(o, "managed_paths", "managedPaths");
  const managedPaths: string[] = [];
  if (!Array.isArray(mpRaw) || mpRaw.length === 0) err("managed_paths", "REQUIRED", "managed_paths must be a non-empty array");
  else {
    for (const p of mpRaw) {
      if (typeof p !== "string" || !isSafeRepoPath(p.trim())) err("managed_paths", "INVALID", `managed path ${JSON.stringify(p)} must be repository-relative, without '..' or a leading '/' or '-'`);
      else managedPaths.push(normManaged(p.trim()));
    }
    if (mpRaw.length > 50) err("managed_paths", "OUT_OF_RANGE", "at most 50 managed paths");
  }

  const controller = str("controller", "controller");
  if (controller && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(controller)) err("controller", "INVALID", "controller must be [A-Za-z0-9._-], at most 63 chars");

  let auth: GitOpsAuthRef = { kind: "none" };
  const a = pick(o, "auth");
  if (a !== undefined && a !== null) {
    const ao = typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>) : null;
    const kind = ao?.kind;
    if (kind === "none") auth = { kind: "none" };
    else if (kind === "token_ref") {
      const ref = ao?.ref;
      if (typeof ref !== "string" || !/^env:[A-Z_][A-Z0-9_]{0,63}$/.test(ref)) err("auth.ref", "INVALID", 'token_ref must be "env:NAME" (an environment variable name, never the token)');
      else auth = { kind: "token_ref", ref };
    } else if (kind === "github_app") {
      const appCredentialId = pick(ao!, "appCredentialId", "app_credential_id");
      const installationId = pick(ao!, "installationId", "installation_id");
      if (typeof appCredentialId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(appCredentialId)) err("auth.appCredentialId", "INVALID", "appCredentialId is required");
      else if (typeof installationId !== "number" || !Number.isSafeInteger(installationId) || installationId <= 0) err("auth.installationId", "INVALID", "installationId must be a positive integer");
      else auth = { kind: "github_app", appCredentialId, installationId };
    } else err("auth.kind", "INVALID", 'auth.kind must be "none", "token_ref" or "github_app"');
  }
  if (provider === "github" && auth.kind === "none" && !errors.some((e) => e.field.startsWith("auth"))) err("auth", "REQUIRED", "a github connection needs token_ref or github_app auth");
  if (provider === "local" && auth.kind === "github_app") err("auth.kind", "INVALID", "github_app auth applies to github connections only");

  const mm = pick(o, "merge_mode", "mergeMode") ?? "platform";
  const mergeMode = mm === "forge_human" ? "forge_human" : "platform";
  if (mm !== "platform" && mm !== "forge_human") err("merge_mode", "INVALID", 'merge_mode must be "platform" or "forge_human"');
  const allowPlatformMerge = pick(o, "allow_platform_merge", "allowPlatformMerge") === true;
  if (mergeMode === "platform" && (opts.requireMergeConsent ?? true) && !allowPlatformMerge) {
    err("allow_platform_merge", "CONSENT_REQUIRED", 'merge_mode "platform" lets the platform merge after human approval; send allow_platform_merge: true to confirm');
  }

  const rcRaw = pick(o, "required_checks", "requiredChecks") ?? [];
  const requiredChecks: string[] = [];
  if (!Array.isArray(rcRaw)) err("required_checks", "INVALID", "required_checks must be an array of check names");
  else
    for (const c of rcRaw) {
      if (typeof c !== "string" || c.trim().length === 0 || c.length > 100 || CONTROL.test(c)) err("required_checks", "INVALID", `check name ${JSON.stringify(c)} is invalid`);
      else requiredChecks.push(c.trim());
    }

  const int = (field: string, keys: string[], range: { min: number; max: number; default: number }): number => {
    const v = pick(o, ...keys);
    if (v === undefined || v === null) return range.default;
    if (typeof v !== "number" || !Number.isInteger(v)) {
      err(field, "INVALID", `${field} must be an integer`);
      return range.default;
    }
    if (v < range.min || v > range.max) err(field, "OUT_OF_RANGE", `${field} must be between ${range.min} and ${range.max}`);
    return v;
  };
  const ciTimeoutS = int("ci_timeout_s", ["ci_timeout_s", "ciTimeoutS"], CI_TIMEOUT_RANGE_S);
  const syncTimeoutS = int("sync_timeout_s", ["sync_timeout_s", "syncTimeoutS"], SYNC_TIMEOUT_RANGE_S);

  const enabled = pick(o, "enabled") === true;
  const probeWrite = pick(o, "probe_write", "probeWrite") === true;

  if (errors.length) return { ok: false, code: "INVALID_INPUT", errors };
  return {
    ok: true,
    value: { provider, repositoryId, locator, targetBranch, managedPaths, controller, auth, mergeMode, requiredChecks, ciTimeoutS, syncTimeoutS, enabled, allowPlatformMerge, probeWrite },
  };
}
