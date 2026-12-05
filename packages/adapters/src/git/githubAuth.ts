// GitHub credentials for the GitOps provider (reports/gitops-design.md §2c). Two modes, both least-privilege:
//
// 1. Fine-grained personal access token BY REFERENCE: the connection stores `{kind:"token_ref", ref:"env:NAME"}` and
//    the token is read from that environment variable when a request is made. The token itself is never stored,
//    returned, logged or put in an error message. Only variables named GITOPS_* or GITHUB_* may be referenced, so a
//    connection cannot point the provider at another secret of the platform (e.g. DATABASE_URL).
// 2. GitHub App: the private key is stored AES-256-GCM-encrypted with OPS_SECRET_KEY (github_app_credentials). A
//    short-lived installation token is minted per provider, down-scoped to the ONE connected repository and to exactly
//    the permissions below.
//
// Minimum repository permissions (fine-grained PAT or App), one repository only:
//   Contents: read & write   (branches, blobs/trees/commits, read files)
//   Pull requests: read & write (open, read, merge, close, comment)
//   Checks: read             (check runs on the PR head)
//   Commit statuses: read    (legacy statuses on the PR head)
//   Metadata: read           (implicit)
// Nothing else: no Administration, no Workflows, no Secrets, no organisation permissions.

import { createCipheriv, createDecipheriv, createHash, createSign, randomBytes } from "node:crypto";
import type { GitOpsAuthRef } from "@ops/core";
import { GitProviderError } from "./errors";

export const GITHUB_MIN_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
  metadata: "read",
} as const;

/** WP2 contract name for the core GitOpsAuthRef: never a secret, only where the secret lives. */
export type GitAuthRef = GitOpsAuthRef;

/** Replaces anything credential-shaped in a text (error messages, logs) with [redacted]. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(ghp_|github_pat_|ghs_|gho_|ghu_|ghr_)[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/(authorization:\s*)(bearer|token)\s+\S+/gi, "$1$2 [redacted]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]");
}

const ENV_REF = /^env:((?:GITOPS|GITHUB)_[A-Z0-9_]{1,64})$/;

/** Validates a token reference without reading it. */
export function parseTokenRef(ref: string): { envName: string } {
  const m = ENV_REF.exec(ref ?? "");
  if (!m) throw new GitProviderError("invalid", 'token_ref must be "env:GITOPS_<NAME>" or "env:GITHUB_<NAME>"');
  return { envName: m[1] };
}

export interface GitHubToken {
  token: string;
  kind: "token_ref" | "github_app";
  expiresAtMs?: number;
}

export interface GitHubTokenSource {
  readonly kind: "token_ref" | "github_app";
  token(): Promise<GitHubToken>;
}

/** Fine-grained PAT read from an environment variable at use time (never cached or copied elsewhere). */
export class EnvTokenSource implements GitHubTokenSource {
  readonly kind = "token_ref" as const;
  private readonly envName: string;
  constructor(ref: string, private readonly env: NodeJS.ProcessEnv) {
    this.envName = parseTokenRef(ref).envName;
  }
  get variable() {
    return this.envName;
  }
  async token(): Promise<GitHubToken> {
    const t = this.env[this.envName]?.trim();
    if (!t) throw new GitProviderError("auth", `environment variable ${this.envName} is not set`);
    return { token: t, kind: "token_ref" };
  }
}

// ---------------------------------------------------------------- GitHub App

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** RS256 JWT for the App (valid 9 minutes, issued 60 s in the past for clock skew). */
export function appJwt(appId: number | string, privateKeyPem: string, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - 60;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: String(appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(privateKeyPem))}`;
}

export interface GitHubAppTokenOptions {
  appId: number | string;
  privateKeyPem: string;
  installationId: number;
  /** "owner/name": the token is down-scoped to this one repository. */
  repository: string;
  /** Numeric repository id when known (preferred by the API); else the repository name is used. */
  repositoryNumericId?: number;
  fetch: typeof fetch;
  apiBase?: string;
  clock?: () => number;
}

/** Mints installation tokens down-scoped to one repository and the minimum permissions; caches until 60 s before expiry. */
export class GitHubAppTokenSource implements GitHubTokenSource {
  readonly kind = "github_app" as const;
  private cached: GitHubToken | null = null;
  constructor(private readonly o: GitHubAppTokenOptions) {}

  /** The exact request body sent to POST /app/installations/{id}/access_tokens. */
  requestBody(): Record<string, unknown> {
    const { metadata: _m, ...perms } = GITHUB_MIN_PERMISSIONS;
    return this.o.repositoryNumericId
      ? { repository_ids: [this.o.repositoryNumericId], permissions: perms }
      : { repositories: [this.o.repository.split("/")[1]], permissions: perms };
  }

  async token(): Promise<GitHubToken> {
    const now = (this.o.clock ?? Date.now)();
    if (this.cached && (this.cached.expiresAtMs ?? 0) - 60_000 > now) return this.cached;
    const jwt = appJwt(this.o.appId, this.o.privateKeyPem, now);
    const base = (this.o.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    const res = await this.o.fetch(`${base}/app/installations/${Number(this.o.installationId)}/access_tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cha-bagan-ops-gitops",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(this.requestBody()),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const msg = await res.json().then((j: { message?: string }) => j?.message ?? "", () => "");
      throw new GitProviderError(res.status >= 500 ? "unavailable" : "auth", `installation token request failed (${res.status}): ${redactSecrets(String(msg)).slice(0, 200)}`, res.status >= 500, res.status);
    }
    const j = (await res.json()) as { token: string; expires_at?: string };
    this.cached = { token: j.token, kind: "github_app", expiresAtMs: j.expires_at ? Date.parse(j.expires_at) : now + 50 * 60_000 };
    return this.cached;
  }
}

// ---------------------------------------------------------------- secrets at rest (App private key)

/** AES-256-GCM with a key derived from OPS_SECRET_KEY. Layout: 0x01 | iv(12) | tag(16) | ciphertext. */
export function encryptSecret(plain: string, opsSecretKey: string | undefined): Buffer {
  if (!opsSecretKey || opsSecretKey.length < 16) throw new GitProviderError("invalid", "OPS_SECRET_KEY (>= 16 chars) is required to store App credentials");
  const key = createHash("sha256").update(opsSecretKey).digest();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), ct]);
}

export function decryptSecret(blob: Buffer | Uint8Array, opsSecretKey: string | undefined): string {
  if (!opsSecretKey) throw new GitProviderError("auth", "OPS_SECRET_KEY is not set; stored App credentials cannot be used");
  const b = Buffer.from(blob);
  if (b[0] !== 1 || b.length < 30) throw new GitProviderError("invalid", "unknown secret format");
  const key = createHash("sha256").update(opsSecretKey).digest();
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(1, 13));
  d.setAuthTag(b.subarray(13, 29));
  try {
    return Buffer.concat([d.update(b.subarray(29)), d.final()]).toString("utf8");
  } catch {
    throw new GitProviderError("auth", "stored App credential could not be decrypted (OPS_SECRET_KEY changed?)");
  }
}
