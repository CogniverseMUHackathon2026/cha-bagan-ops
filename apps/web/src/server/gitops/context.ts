// Composition root for GitOps: the Postgres store, the Git host factory (GitHub with the owner's decrypted token, or
// a local bare repository when GITOPS_LOCAL_ROOT is set), the GitOps controller port (Argo CD when configured, else
// the labelled simulation), the platform settings and an incident run's telemetry.

import { resolve } from "node:path";
import {
  ArgoCdSync,
  credentialKey,
  decryptCredential,
  GitHubHost,
  LocalGitHost,
  PgGitOpsStore,
  SimulatedGitOpsSync,
  type GitConnection,
} from "@ops/adapters";
import { GitAccessError, searchChangeSources, type GitHost } from "@ops/core";
import { changeSourcesFor } from "../context";
import { getIncidentCtx } from "../incidents/context";
import { repoPath } from "../paths";
import { readRunTelemetry } from "../telemetry/read";
import type { GitOpsDeps } from "./service";

export interface GitOpsEnv {
  localRoot: string | null;
  githubApiUrl: string;
  github: { clientId: string; clientSecret: string; redirectUri: string } | null;
  webhookSecret: string | null;
  argo: { url: string; token: string } | null;
  simSyncFail: boolean;
  simSyncDelayMs: number;
}

export function gitopsEnv(env: Record<string, string | undefined> = process.env): GitOpsEnv {
  const gh = env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET ? { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET, redirectUri: env.GITHUB_OAUTH_REDIRECT_URI ?? "http://localhost:3000/api/gitops/connect/github/callback" } : null;
  return {
    localRoot: env.GITOPS_LOCAL_ROOT ? resolve(repoPath("."), env.GITOPS_LOCAL_ROOT) : null,
    githubApiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
    github: gh,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET || null,
    argo: env.ARGOCD_URL && env.ARGOCD_TOKEN ? { url: env.ARGOCD_URL, token: env.ARGOCD_TOKEN } : null,
    simSyncFail: env.GITOPS_SIM_SYNC_FAIL === "1",
    simSyncDelayMs: Number(env.GITOPS_SIM_SYNC_DELAY_MS ?? 5000) || 0,
  };
}

/** The Git host for a connection. Write is refused unless the owner granted it (PR creation only). */
export function hostFactory(env: GitOpsEnv) {
  return async (conn: GitConnection, need: "read" | "write"): Promise<GitHost> => {
    if (need === "write" && conn.access !== "write") {
      throw new GitAccessError(403, "WRITE_NOT_GRANTED", "This connection is read-only: grant write access (Connect Repository → Grant write) to open pull requests");
    }
    if (conn.provider === "local") {
      if (!env.localRoot) throw new GitAccessError(403, "LOCAL_PROVIDER_DISABLED", "Local repositories are disabled: set GITOPS_LOCAL_ROOT");
      return new LocalGitHost(env.localRoot, { committer: { name: "Cha-Bagan Ops", email: "gitops@cha-bagan-ops.local" } });
    }
    if (!conn.tokenCiphertext) throw new GitAccessError(401, "TOKEN_MISSING", "No credential stored for this connection; reconnect");
    const token = decryptCredential(conn.tokenCiphertext, credentialKey(), conn.ownerId);
    return new GitHubHost(token, { apiUrl: env.githubApiUrl });
  };
}

export async function getGitOpsDeps(): Promise<GitOpsDeps & { env: GitOpsEnv }> {
  const ctx = await getIncidentCtx();
  const env = gitopsEnv();
  const store = new PgGitOpsStore(ctx.sql);
  return {
    env,
    store,
    hostFor: hostFactory(env),
    syncFor: (repo, host) =>
      env.argo && repo.settings.argoApplication ? new ArgoCdSync(env.argo.url, env.argo.token) : new SimulatedGitOpsSync(host, repo.fullName, repo.branch, { delayMs: env.simSyncDelayMs, fail: env.simSyncFail }),
    now: () => Date.now(),
    async settings() {
      const [s, { config }, executed] = await Promise.all([ctx.settings.get(), ctx.config.current(), ctx.incidents.executedActionsSince(Date.now() - 3_600_000)]);
      return { autonomy: s.autonomy, killSwitch: s.killSwitch, executedActionsLastHour: executed, config };
    },
    async telemetry(runId) {
      const run = await ctx.scenarios.getRun(runId);
      if (!run) return null;
      const [requests, read, changes, { config }, incidents] = await Promise.all([
        ctx.observations.requests(run.id),
        readRunTelemetry(ctx, run),
        changeSourcesFor(ctx, run).then((s) => searchChangeSources(s, run.id)),
        ctx.config.current(),
        ctx.incidents.list({ runId: run.id, limit: 1 }),
      ]);
      return {
        incidentId: incidents[0]?.id ?? `RUN:${run.id}`,
        runId: run.id,
        input: { windowStartMs: run.windowStartMs, windowEndMs: run.windowEndMs, evaluationMs: run.evaluationMs, requests, metrics: read.metrics, logs: read.logs, spans: read.spans, context: run.context, config },
        // The connected repository is the Git source: the replay's own Git rows are replaced by what the repository holds.
        otherRevisions: changes.revisions.filter((r) => r.source !== "git" && r.source !== "gitops"),
        sourceLabel: read.source.label,
      };
    },
    // No post-change telemetry exists for a replayed run: verification reports the symptom as not measured.
    postChangeSnapshots: undefined,
  };
}
