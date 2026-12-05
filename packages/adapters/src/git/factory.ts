// Builds the GitProvider for a connection (reports/gitops-design.md §2, §10 WP2). Configuration only:
//
//   GITOPS_LOCAL_ROOT        root every local bare repository must live under (default <repo>/demo-mesh/.gitops)
//   GITOPS_LOCAL_CI_SCRIPT   CI script run on PR heads (default <repo>/demo-mesh/ci/validate-mesh.mjs); env only,
//                            never from the API (a configurable command would be remote code execution)
//   GITOPS_GITHUB_ENABLED=1  enables the GitHub provider (off by default)
//   GITOPS_GITHUB_API_URL    GitHub API base (default https://api.github.com; https only)
//   OPS_SECRET_KEY           decrypts stored GitHub App private keys (App flow disabled without it)
//   token_ref "env:NAME"     a fine-grained PAT is read from env NAME (GITOPS_* / GITHUB_* only) at use time

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { GitProvider } from "@ops/core";
import type { Sql } from "../db/client";
import type { GitOpsConnection } from "../db/gitopsStore";
import { Breaker } from "../resilience";
import { GitProviderError } from "./errors";
import { GitCli } from "./gitCli";
import { EnvTokenSource, GitHubAppTokenSource, decryptSecret, type GitHubTokenSource } from "./githubAuth";
import { GitHubProvider } from "./githubProvider";
import { LocalGitProvider } from "./localGitProvider";
import { PgLocalForgeStore, type LocalForgeStore } from "./localForgeStore";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** The monorepo root: GITOPS_REPO_ROOT, else the nearest ancestor of cwd holding pnpm-workspace.yaml. */
export function findRepoRoot(env: NodeJS.ProcessEnv = process.env, start = process.cwd()): string {
  if (env.GITOPS_REPO_ROOT) return resolve(env.GITOPS_REPO_ROOT);
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml")) || existsSync(join(dir, "demo-mesh", "ci", "validate-mesh.mjs"))) return dir;
    const up = dirname(dir);
    if (up === dir) return resolve(start);
    dir = up;
  }
}

export function gitopsLocalRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.GITOPS_LOCAL_ROOT || join(findRepoRoot(env), "demo-mesh", ".gitops"));
}

export function gitopsCiScript(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.GITOPS_LOCAL_CI_SCRIPT || join(findRepoRoot(env), "demo-mesh", "ci", "validate-mesh.mjs"));
}

export function githubEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GITOPS_GITHUB_ENABLED === "1";
}

function githubApiBase(env: NodeJS.ProcessEnv): string {
  const base = env.GITOPS_GITHUB_API_URL || "https://api.github.com";
  if (!/^https:\/\//.test(base)) throw new GitProviderError("invalid", "GITOPS_GITHUB_API_URL must be https");
  return base;
}

/** What GET /api/gitops/providers shows (no secrets). */
export async function describeGitProviders(env: NodeJS.ProcessEnv = process.env, git: GitCli = sharedGit()) {
  return [
    { kind: "local" as const, available: (await git.version()) !== null, root: gitopsLocalRoot(env) },
    { kind: "github" as const, available: githubEnabled(env), authModes: ["github_app", "token_ref"] as const, appFlow: !!env.OPS_SECRET_KEY },
  ];
}

let gitSingleton: GitCli | undefined;
function sharedGit(): GitCli {
  return (gitSingleton ??= new GitCli());
}

/** One breaker per GitHub repository, kept across provider instances so an outage is remembered. */
const breakers = new Map<string, Breaker>();

export interface GitProviderDeps {
  sql: Sql;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  clock?: () => number;
  /** Override the PR record store of the local provider (tests use InMemoryLocalForgeStore). */
  forgeStore?: LocalForgeStore;
  git?: GitCli;
}

async function githubTokens(conn: GitOpsConnection, deps: GitProviderDeps, f: typeof fetch, apiBase: string): Promise<GitHubTokenSource> {
  const auth = conn.auth;
  if (auth.kind === "token_ref") return new EnvTokenSource(auth.ref, deps.env);
  if (auth.kind === "github_app") {
    const [row] = await (deps.sql as any)`SELECT app_id, private_key_enc FROM github_app_credentials WHERE id = ${auth.appCredentialId}`;
    if (!row) throw new GitProviderError("auth", `GitHub App credential ${auth.appCredentialId} not found`);
    return new GitHubAppTokenSource({
      appId: Number(row.app_id),
      privateKeyPem: decryptSecret(row.private_key_enc, deps.env.OPS_SECRET_KEY),
      installationId: auth.installationId,
      repository: conn.locator,
      fetch: f,
      apiBase,
      clock: deps.clock,
    });
  }
  throw new GitProviderError("auth", "a GitHub connection needs auth token_ref or github_app");
}

export async function createGitProvider(conn: GitOpsConnection, deps: GitProviderDeps): Promise<GitProvider> {
  const repo = { provider: conn.provider, repositoryId: conn.repositoryId, locator: conn.locator };
  if (conn.provider === "local") {
    return new LocalGitProvider({
      repo,
      store: deps.forgeStore ?? new PgLocalForgeStore(deps.sql),
      root: gitopsLocalRoot(deps.env),
      ciScript: gitopsCiScript(deps.env),
      git: deps.git ?? sharedGit(),
      clock: deps.clock,
    });
  }
  if (conn.provider === "github") {
    if (!githubEnabled(deps.env)) throw new GitProviderError("unsupported", "the GitHub provider is disabled (set GITOPS_GITHUB_ENABLED=1)");
    const f = deps.fetch ?? globalThis.fetch;
    const apiBase = githubApiBase(deps.env);
    const tokens = await githubTokens(conn, deps, f, apiBase);
    const key = `${apiBase}|${conn.locator.toLowerCase()}`;
    let breaker = breakers.get(key);
    if (!breaker) breakers.set(key, (breaker = new Breaker(`github:${conn.locator}`, { now: deps.clock ?? (() => Date.now()) }, 5, 30_000)));
    return new GitHubProvider({ repo, tokens, fetch: f, apiBase, clock: deps.clock, breaker });
  }
  throw new GitProviderError("invalid", `unknown provider ${String((conn as { provider?: unknown }).provider)}`);
}
