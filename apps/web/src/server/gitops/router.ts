// /api/gitops/* — one table of routes over the GitOps services. Every route is authenticated through handle() (the
// session names the user; every lookup is scoped to that user), except the GitHub webhook, which proves itself with
// its HMAC signature instead. Errors use the platform's body { error, message, detail }.

import { cookies } from "next/headers";
import {
  credentialKey,
  CredentialKeyError,
  decryptCredential,
  encryptCredential,
  exchangeGitHubCode,
  GitHubHost,
  githubAuthorizeUrl,
  newNonce,
  revokeGitHubGrant,
  signOAuthState,
  verifyGitHubSignature,
  verifyOAuthState,
} from "@ops/adapters";
import { stableId, TERMINAL_STATES } from "@ops/core";
import { currentPrincipal } from "../auth/principal";
import { apiError, handle, intParam, readJson } from "../http";
import { badRequest, conflict, forbidden, HttpError, notFound, unprocessable } from "../incidents/errors";
import { getGitOpsDeps } from "./context";
import * as svc from "./service";

/* eslint-disable @typescript-eslint/no-explicit-any */

type Body = Record<string, unknown> | null;
interface Call {
  req: Request;
  url: URL;
  params: Record<string, string>;
  body: Body;
  user: svc.GitOpsUser;
  d: Awaited<ReturnType<typeof getGitOpsDeps>>;
}
type Handler = (c: Call) => Promise<Response | unknown>;
interface Route {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  pattern: string;
  run: Handler;
}

const str = (b: Body, k: string, opts: { required?: boolean; max?: number } = {}): string | null => {
  const v = b?.[k];
  if (v === undefined || v === null || v === "") {
    if (opts.required) throw unprocessable("FIELD_REQUIRED", `${k} is required`, `Send {"${k}": "..."}`);
    return null;
  }
  if (typeof v !== "string") throw unprocessable("INVALID_FIELD", `${k} must be a string`, "");
  if (v.length > (opts.max ?? 2000) || v.includes("\u0000")) throw unprocessable("INVALID_FIELD", `${k} is too long or has invalid bytes`, `At most ${opts.max ?? 2000} characters`);
  return v;
};
const page = (u: URL) => ({ page: intParam(u.searchParams.get("page"), 1, 1, 1000) ?? 1, perPage: intParam(u.searchParams.get("per_page"), 50, 1, 100) ?? 50 });
const ref = (u: URL) => {
  const r = u.searchParams.get("ref");
  if (r && (r.length > 250 || !/^[\w./-]+$/.test(r) || r.includes(".."))) throw unprocessable("INVALID_REF", "Invalid ref", "Use a branch name or a commit sha");
  return r;
};
const path = (u: URL, k = "path") => {
  const p = u.searchParams.get(k) ?? "";
  if (p.length > 1000 || p.includes("..") || p.startsWith("/") || p.includes("\u0000") || p.includes("\\")) throw unprocessable("INVALID_PATH", "Invalid path", "A repository-relative path without ..");
  return p;
};
const admin = (u: svc.GitOpsUser) => {
  if (u.role !== "admin") throw forbidden("ADMIN_REQUIRED", "Only an admin can do this", "Ask an admin");
};

/** Overview numbers, all counted from the store (nothing hard-coded). */
async function overview(c: Call) {
  const [conns, repos, recs, rems, events] = await Promise.all([
    c.d.store.listConnections(c.user.id),
    c.d.store.listRepositories(c.user.id),
    c.d.store.listRecommendations(c.user.id, 200),
    c.d.store.listRemediations(c.user.id, 200),
    c.d.store.events(c.user.id, { limit: 15 }),
  ]);
  const latestScans = await Promise.all(repos.map((r) => (r.lastScanId ? c.d.store.getScan(c.user.id, r.lastScanId) : null)));
  const awaiting = c.user.role === "admin" ? await c.d.store.listAwaitingApproval(100) : [];
  const count = <T,>(xs: T[], f: (x: T) => string) => xs.reduce<Record<string, number>>((m, x) => ((m[f(x)] = (m[f(x)] ?? 0) + 1), m), {});
  return {
    connections: conns.map(svc.publicConnection),
    repositories: repos.map((r, i) => ({ ...r, lastScan: latestScans[i] })),
    findingsBySeverity: latestScans.reduce<Record<string, number>>((m, s) => {
      for (const [k, v] of Object.entries(s?.summary?.bySeverity ?? {})) m[k] = (m[k] ?? 0) + v;
      return m;
    }, {}),
    recommendations: count(recs, (r) => r.data.status),
    remediations: count(rems, (r) => r.state),
    openRemediations: rems.filter((r) => !TERMINAL_STATES.has(r.state)).length,
    awaitingMyApproval: awaiting.length,
    sync: { controller: c.d.env.argo ? "argocd" : "simulated", simulated: !c.d.env.argo },
    providers: { github: { oauth: !!c.d.env.github, pat: true }, local: !!c.d.env.localRoot, gitlab: false },
    recentEvents: events,
  };
}

/** What an admin needs to decide: the PR, its patch and diff, the recommendation's evidence. Never repository secrets. */
async function remediationDetail(c: Call, remId: string, asAdmin: boolean) {
  const rem = await c.d.store.getRemediation(asAdmin ? null : c.user.id, remId);
  if (!rem) throw notFound("REMEDIATION_NOT_FOUND", `Remediation "${remId}" was not found`, "List them with GET /api/gitops/pull-requests");
  const rec = await c.d.store.getRecommendation(rem.ownerId, rem.recommendationId);
  const approvals = await c.d.store.approvals(rem.id);
  const events = await c.d.store.events(rem.ownerId, { remediationId: rem.id, limit: 100 });
  return { remediation: rem, recommendation: rec, approvals, events, canDecide: c.user.role === "admin" && ["pr_open", "approved"].includes(rem.state) };
}

const ROUTES: Route[] = [
  { method: "GET", pattern: "overview", run: overview },

  // ---- connections ----
  { method: "GET", pattern: "connections", run: async (c) => ({ connections: (await c.d.store.listConnections(c.user.id)).map(svc.publicConnection), providers: { githubOAuth: !!c.d.env.github, githubToken: true, local: !!c.d.env.localRoot, gitlab: false } }) },
  {
    method: "POST",
    pattern: "connections",
    run: async (c) => {
      const provider = str(c.body, "provider", { required: true });
      if (provider === "gitlab") throw new HttpError(501, "PROVIDER_NOT_IMPLEMENTED", "GitLab is not implemented", "The provider interface (GitHost) is ready for it; only GitHub and local repositories work today");
      if (provider === "local") {
        if (!c.d.env.localRoot) throw forbidden("LOCAL_PROVIDER_DISABLED", "Local repositories are disabled", "Set GITOPS_LOCAL_ROOT and create repositories with scripts/gitops/make-demo-repo.ts");
        const id = stableId("CONN", c.user.id, "local", c.d.now());
        const conn = await c.d.store.createConnection({ id, ownerId: c.user.id, provider: "local", accountLogin: "local", access: "read", scopes: ["read"], tokenCiphertext: null, tokenExpiresAtMs: null, status: "active", lastError: null });
        await c.d.store.addEvent({ ownerId: c.user.id, repositoryId: null, remediationId: null, type: "connection_created", actor: c.user.id, payload: { provider: "local", access: "read" }, atMs: c.d.now() });
        return new Response(JSON.stringify({ connection: svc.publicConnection(conn) }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (provider !== "github") throw unprocessable("INVALID_PROVIDER", `Unknown provider ${provider}`, "Use github or local");
      // A fine-grained personal access token (read-only "Contents" + "Metadata"; add "Pull requests: write" + "Contents: write" to open PRs).
      const token = str(c.body, "token", { required: true, max: 400 })!;
      const key = (() => {
        try {
          return credentialKey();
        } catch (e) {
          throw new HttpError(503, "ENCRYPTION_KEY_MISSING", "Credentials cannot be stored safely", (e as Error).message);
        }
      })();
      const h = new GitHubHost(token, { apiUrl: c.d.env.githubApiUrl });
      const me = await h.whoAmI().catch((e) => {
        throw svc.hostError(e);
      });
      const id = stableId("CONN", c.user.id, "github", me.login, c.d.now());
      const conn = await c.d.store.createConnection({ id, ownerId: c.user.id, provider: "github", accountLogin: me.login, access: "read", scopes: me.scopes, tokenCiphertext: encryptCredential(token, key, c.user.id), tokenExpiresAtMs: null, status: "active", lastError: null });
      await c.d.store.addEvent({ ownerId: c.user.id, repositoryId: null, remediationId: null, type: "connection_created", actor: c.user.id, payload: { provider: "github", login: me.login, method: "token", access: "read" }, atMs: c.d.now() });
      return new Response(JSON.stringify({ connection: svc.publicConnection(conn) }), { status: 201, headers: { "content-type": "application/json" } });
    },
  },
  {
    method: "PATCH",
    pattern: "connections/:id",
    run: async (c) => {
      const access = str(c.body, "access", { required: true });
      if (access !== "read" && access !== "write") throw unprocessable("INVALID_FIELD", "access must be read or write", "");
      const conn = await svc.requireConnection(c.d, c.user, c.params.id);
      const out = await c.d.store.updateConnection(c.user.id, conn.id, { access });
      await c.d.store.addEvent({ ownerId: c.user.id, repositoryId: null, remediationId: null, type: access === "write" ? "write_access_granted" : "write_access_dropped", actor: c.user.id, payload: { connectionId: conn.id }, atMs: c.d.now() });
      return { connection: svc.publicConnection(out!) };
    },
  },
  {
    method: "DELETE",
    pattern: "connections/:id",
    run: async (c) => {
      const conn = await c.d.store.getConnection(c.user.id, c.params.id);
      if (!conn) throw notFound("CONNECTION_NOT_FOUND", "Connection not found", "");
      let revoked: boolean | null = null;
      if (conn.provider === "github" && conn.tokenCiphertext && c.d.env.github) {
        try {
          revoked = await revokeGitHubGrant(c.d.env.github, decryptCredential(conn.tokenCiphertext, credentialKey(), c.user.id));
        } catch {
          revoked = false;
        }
      }
      await c.d.store.deleteConnection(c.user.id, conn.id);
      await c.d.store.addEvent({ ownerId: c.user.id, repositoryId: null, remediationId: null, type: "connection_revoked", actor: c.user.id, payload: { provider: conn.provider, hostGrantRevoked: revoked }, atMs: c.d.now() });
      return { deleted: true, hostGrantRevoked: revoked, note: revoked === null ? "Stored credential deleted. A personal access token must also be revoked on GitHub by you." : undefined };
    },
  },
  {
    method: "GET",
    pattern: "connections/:id/remote-repositories",
    run: async (c) => {
      const conn = await svc.requireConnection(c.d, c.user, c.params.id);
      const h = await c.d.hostFor(conn, "read").catch((e) => {
        throw svc.hostError(e);
      });
      const p = page(c.url);
      return h.listRepositories(p.page, p.perPage).catch((e) => {
        throw svc.hostError(e);
      });
    },
  },

  // ---- GitHub OAuth (the browser is redirected; no token ever reaches it) ----
  {
    method: "GET",
    pattern: "connect/github",
    run: async (c) => {
      if (!c.d.env.github) throw new HttpError(503, "GITHUB_OAUTH_NOT_CONFIGURED", "GitHub OAuth is not configured", "Set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and GITHUB_OAUTH_REDIRECT_URI (docs/gitops.md), or connect with a fine-grained token");
      let key: Buffer;
      try {
        key = credentialKey();
      } catch (e) {
        throw new HttpError(503, "ENCRYPTION_KEY_MISSING", "Credentials cannot be stored safely", (e as Error).message);
      }
      const nonce = newNonce();
      const state = signOAuthState(key, c.user.id, nonce, Date.now() + 10 * 60_000);
      (await cookies()).set("cbo_gh_oauth", nonce, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/api/gitops/connect/github", maxAge: 600 });
      return Response.redirect(githubAuthorizeUrl(c.d.env.github, state), 302);
    },
  },
  {
    method: "GET",
    pattern: "connect/github/callback",
    run: async (c) => {
      const back = (q: string) => Response.redirect(new URL(`/gitops/connect?${q}`, c.url.origin).toString(), 302);
      if (!c.d.env.github) return back("error=GITHUB_OAUTH_NOT_CONFIGURED");
      const jar = await cookies();
      const nonce = jar.get("cbo_gh_oauth")?.value ?? null;
      jar.delete({ name: "cbo_gh_oauth", path: "/api/gitops/connect/github" });
      const code = c.url.searchParams.get("code");
      const state = c.url.searchParams.get("state") ?? "";
      if (c.url.searchParams.get("error")) return back(`error=${encodeURIComponent(c.url.searchParams.get("error")!)}`);
      let key: Buffer;
      try {
        key = credentialKey();
      } catch {
        return back("error=ENCRYPTION_KEY_MISSING");
      }
      if (!code || !verifyOAuthState(key, c.user.id, state, nonce)) {
        await c.d.store.addEvent({ ownerId: c.user.id, repositoryId: null, remediationId: null, type: "oauth_state_rejected", actor: c.user.id, payload: { hasCode: !!code, hasCookie: !!nonce }, atMs: c.d.now() });
        return back("error=OAUTH_STATE_INVALID");
      }
      try {
        const t = await exchangeGitHubCode(c.d.env.github, code);
        const me = await new GitHubHost(t.accessToken, { apiUrl: c.d.env.githubApiUrl }).whoAmI();
        const id = stableId("CONN", c.user.id, "github", me.login, c.d.now());
        await c.d.store.createConnection({ id, ownerId: c.user.id, provider: "github", accountLogin: me.login, access: "read", scopes: t.scopes, tokenCiphertext: encryptCredential(t.accessToken, key, c.user.id), tokenExpiresAtMs: t.expiresAtMs, status: "active", lastError: null });
        await c.d.store.addEvent({ ownerId: c.user.id, repositoryId: null, remediationId: null, type: "connection_created", actor: c.user.id, payload: { provider: "github", login: me.login, method: "oauth", scopes: t.scopes }, atMs: c.d.now() });
        return back("connected=github");
      } catch (e) {
        return back(`error=${encodeURIComponent((e as any)?.code ?? "OAUTH_FAILED")}`);
      }
    },
  },

  // ---- repositories ----
  { method: "GET", pattern: "repositories", run: async (c) => ({ repositories: await c.d.store.listRepositories(c.user.id) }) },
  {
    method: "POST",
    pattern: "repositories",
    run: async (c) => {
      const fullName = str(c.body, "fullName", { required: true, max: 200 })!;
      if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) throw unprocessable("INVALID_REPOSITORY", "fullName must be owner/name", "");
      const r = await svc.addRepository(c.d, c.user, str(c.body, "connectionId", { required: true })!, fullName, str(c.body, "branch") ?? undefined);
      return new Response(JSON.stringify({ repository: r }), { status: 201, headers: { "content-type": "application/json" } });
    },
  },
  { method: "GET", pattern: "repositories/:id", run: async (c) => ({ repository: await svc.requireRepository(c.d, c.user, c.params.id), scans: await c.d.store.listScans(c.user.id, c.params.id, 10) }) },
  {
    method: "PATCH",
    pattern: "repositories/:id",
    run: async (c) => {
      const repo = await svc.requireRepository(c.d, c.user, c.params.id);
      const branch = str(c.body, "branch", { max: 250 });
      if (branch && !/^[\w./-]+$/.test(branch)) throw unprocessable("INVALID_REF", "Invalid branch", "");
      const roots = c.body?.appRoots;
      if (roots !== undefined && (!Array.isArray(roots) || roots.length > 50 || roots.some((r) => typeof r !== "string" || r.includes("..")))) throw unprocessable("INVALID_FIELD", "appRoots must be a list of repository paths", "");
      const sa = c.body?.serviceAccounts;
      if (sa !== undefined && (!Array.isArray(sa) || sa.length > 100 || sa.some((r) => typeof r !== "string"))) throw unprocessable("INVALID_FIELD", "serviceAccounts must be a list of names", "");
      const argo = str(c.body, "argoApplication", { max: 200 });
      const out = await c.d.store.updateRepository(c.user.id, repo.id, {
        branch: branch ?? undefined,
        settings: { ...repo.settings, ...(roots ? { appRoots: roots as string[] } : {}), ...(sa ? { serviceAccounts: sa as string[] } : {}), ...(argo !== null ? { argoApplication: argo } : {}) },
      });
      return { repository: out };
    },
  },
  {
    method: "DELETE",
    pattern: "repositories/:id",
    run: async (c) => {
      await svc.requireRepository(c.d, c.user, c.params.id);
      await c.d.store.deleteRepository(c.user.id, c.params.id);
      return { deleted: true };
    },
  },
  { method: "GET", pattern: "repositories/:id/branches", run: async (c) => svc.branches(c.d, c.user, c.params.id, page(c.url).page, page(c.url).perPage) },
  { method: "GET", pattern: "repositories/:id/tree", run: async (c) => svc.browse(c.d, c.user, c.params.id, ref(c.url), path(c.url, "dir"), page(c.url).page, intParam(c.url.searchParams.get("per_page"), 100, 1, 200) ?? 100) },
  {
    method: "GET",
    pattern: "repositories/:id/file",
    run: async (c) => {
      const p = path(c.url);
      if (!p) throw badRequest("PATH_REQUIRED", "path is required", "?path=infra/mesh/...");
      return svc.fileView(c.d, c.user, c.params.id, ref(c.url), p);
    },
  },
  {
    method: "GET",
    pattern: "repositories/:id/search",
    run: async (c) => {
      const q = (c.url.searchParams.get("q") ?? "").trim();
      if (q.length < 2 || q.length > 200) throw unprocessable("INVALID_QUERY", "Search needs 2 to 200 characters", "");
      return svc.searchFiles(c.d, c.user, c.params.id, ref(c.url), q);
    },
  },
  { method: "GET", pattern: "repositories/:id/commits", run: async (c) => svc.commits(c.d, c.user, c.params.id, { ref: ref(c.url), path: path(c.url) || undefined, ...page(c.url) }) },
  {
    method: "GET",
    pattern: "repositories/:id/commits/:sha",
    run: async (c) => {
      if (!/^[0-9a-f]{7,40}$/i.test(c.params.sha)) throw unprocessable("INVALID_SHA", "Invalid commit sha", "");
      return svc.commitDetail(c.d, c.user, c.params.id, c.params.sha);
    },
  },
  { method: "GET", pattern: "repositories/:id/history", run: async (c) => svc.changeHistory(c.d, c.user, c.params.id, { maxCommits: intParam(c.url.searchParams.get("max_commits"), 100, 1, 200) ?? 100 }) },
  { method: "POST", pattern: "repositories/:id/scan", run: async (c) => svc.scanRepository(c.d, c.user, c.params.id, { runId: str(c.body, "runId", { max: 200 }) }) },
  { method: "GET", pattern: "repositories/:id/scans", run: async (c) => ({ scans: await c.d.store.listScans(c.user.id, c.params.id, 20) }) },
  {
    method: "GET",
    pattern: "scans/:id",
    run: async (c) => {
      const scan = await c.d.store.getScan(c.user.id, c.params.id);
      if (!scan) throw notFound("SCAN_NOT_FOUND", "Scan not found", "");
      const q = c.url.searchParams;
      const findings = await c.d.store.findings(c.user.id, scan.id, { severity: q.get("severity") ?? undefined, category: q.get("category") ?? undefined, path: path(c.url) || undefined });
      return { scan, findings };
    },
  },
  {
    method: "POST",
    pattern: "repositories/:id/analyze",
    run: async (c) => {
      const out = await svc.analyzeIncident(c.d, c.user, c.params.id, str(c.body, "runId", { required: true, max: 200 })!);
      return new Response(JSON.stringify(out), { status: 201, headers: { "content-type": "application/json" } });
    },
  },
  { method: "GET", pattern: "analyses", run: async (c) => ({ analyses: await c.d.store.listAnalyses(c.user.id, 50) }) },
  {
    method: "GET",
    pattern: "analyses/:id",
    run: async (c) => {
      const a = await c.d.store.getAnalysis(c.user.id, c.params.id);
      if (!a) throw notFound("ANALYSIS_NOT_FOUND", "Analysis not found", "");
      return { analysis: a };
    },
  },

  // ---- recommendations ----
  { method: "GET", pattern: "recommendations", run: async (c) => ({ recommendations: await c.d.store.listRecommendations(c.user.id, 100) }) },
  {
    method: "GET",
    pattern: "recommendations/:id",
    run: async (c) => {
      const rec = await c.d.store.getRecommendation(c.user.id, c.params.id);
      if (!rec) throw notFound("RECOMMENDATION_NOT_FOUND", "Recommendation not found", "");
      const [analysis, repo] = await Promise.all([c.d.store.getAnalysis(c.user.id, rec.analysisId), c.d.store.getRepository(c.user.id, rec.repositoryId)]);
      const rems = (await c.d.store.listRemediations(c.user.id, 200)).filter((r) => r.recommendationId === rec.id);
      return { recommendation: rec, analysis, repository: repo, remediations: rems };
    },
  },
  {
    method: "POST",
    pattern: "recommendations/:id/decision",
    run: async (c) => {
      const decision = str(c.body, "decision", { required: true });
      if (decision !== "accepted" && decision !== "rejected" && decision !== "changes_requested") throw unprocessable("INVALID_FIELD", "decision must be accepted, rejected or changes_requested", "");
      return { recommendation: await svc.decideRecommendation(c.d, c.user, c.params.id, decision, str(c.body, "reason") ?? "") };
    },
  },
  {
    method: "POST",
    pattern: "recommendations/:id/pull-request",
    run: async (c) => {
      const r = await svc.createPullRequest(c.d, c.user, c.params.id, str(c.body, "idempotencyKey", { max: 200 }) ?? c.req.headers.get("idempotency-key"));
      return new Response(JSON.stringify(r), { status: r.created ? 201 : 200, headers: { "content-type": "application/json" } });
    },
  },

  // ---- pull requests (remediations) ----
  { method: "GET", pattern: "pull-requests", run: async (c) => ({ pullRequests: await c.d.store.listRemediations(c.user.id, 100) }) },
  { method: "GET", pattern: "pull-requests/:id", run: async (c) => remediationDetail(c, c.params.id, false) },
  {
    method: "POST",
    pattern: "pull-requests/:id/decision",
    run: async (c) => {
      const decision = str(c.body, "decision", { required: true });
      if (decision !== "approve" && decision !== "reject" && decision !== "request_changes") throw unprocessable("INVALID_FIELD", "decision must be approve, reject or request_changes", "");
      return { remediation: await svc.decidePullRequest(c.d, c.user, c.params.id, decision, str(c.body, "reason") ?? "", str(c.body, "digest")) };
    },
  },
  { method: "POST", pattern: "pull-requests/:id/checks", run: async (c) => ({ remediation: await svc.runChecks(c.d, c.user, c.params.id) }) },
  { method: "POST", pattern: "pull-requests/:id/merge", run: async (c) => ({ remediation: await svc.mergePullRequest(c.d, c.user, c.params.id) }) },
  { method: "POST", pattern: "pull-requests/:id/sync", run: async (c) => ({ remediation: await svc.checkSync(c.d, c.user, c.params.id) }) },
  { method: "POST", pattern: "pull-requests/:id/verify", run: async (c) => ({ remediation: await svc.verify(c.d, c.user, c.params.id) }) },
  { method: "POST", pattern: "pull-requests/:id/escalate", run: async (c) => ({ remediation: await svc.escalate(c.d, c.user, c.params.id, str(c.body, "reason", { required: true })!) }) },
  { method: "POST", pattern: "pull-requests/:id/close", run: async (c) => ({ remediation: await svc.closeRemediation(c.d, c.user, c.params.id, str(c.body, "reason", { required: true })!) }) },

  // ---- admin approval queue (cross-owner, metadata + patch only) ----
  {
    method: "GET",
    pattern: "approvals",
    run: async (c) => {
      admin(c.user);
      return { awaiting: await c.d.store.listAwaitingApproval(100) };
    },
  },
  {
    method: "GET",
    pattern: "approvals/:id",
    run: async (c) => {
      admin(c.user);
      return remediationDetail(c, c.params.id, true);
    },
  },

  // ---- audit ----
  {
    method: "GET",
    pattern: "audit",
    run: async (c) => ({ events: await c.d.store.events(c.user.id, { repositoryId: c.url.searchParams.get("repository") ?? undefined, remediationId: c.url.searchParams.get("remediation") ?? undefined, limit: intParam(c.url.searchParams.get("limit"), 100, 1, 500) ?? 100 }) }),
  },
];

function match(pattern: string, parts: string[]): Record<string, string> | null {
  const p = pattern.split("/");
  if (p.length !== parts.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) {
      if (!/^[\w.-]{1,200}$/.test(parts[i])) return null;
      out[p[i].slice(1)] = parts[i];
    } else if (p[i] !== parts[i]) return null;
  }
  return out;
}

const toResponse = (v: unknown) => (v instanceof Response ? v : Response.json(v));

/** The GitHub webhook: signature first, then only a recorded event (it never triggers an action by itself). */
async function webhook(req: Request): Promise<Response> {
  const d = await getGitOpsDeps();
  if (!d.env.webhookSecret) return apiError(503, "WEBHOOK_NOT_CONFIGURED", "GITHUB_WEBHOOK_SECRET is not set", "Webhooks are refused until a secret is configured");
  const raw = await req.text();
  if (raw.length > 5_000_000) return apiError(413, "PAYLOAD_TOO_LARGE", "Webhook payload too large", "");
  if (!verifyGitHubSignature(d.env.webhookSecret, raw, req.headers.get("x-hub-signature-256"))) return apiError(401, "INVALID_SIGNATURE", "Webhook signature does not match", "X-Hub-Signature-256 must be the HMAC-SHA256 of the raw body");
  let j: any;
  try {
    j = JSON.parse(raw);
  } catch {
    return apiError(400, "INVALID_JSON", "Webhook body is not JSON", "");
  }
  const full = String(j?.repository?.full_name ?? "");
  const event = req.headers.get("x-github-event") ?? "unknown";
  const delivery = req.headers.get("x-github-delivery") ?? "";
  const repos = full ? await d.store.repositoriesByFullName("github", full) : [];
  for (const r of repos) {
    await d.store.addEvent({ ownerId: r.ownerId, repositoryId: r.id, remediationId: null, type: `webhook_${event}`, actor: "github", payload: { delivery, ref: j?.ref ?? null, after: j?.after ?? null, action: j?.action ?? null, pr: j?.pull_request?.number ?? null }, atMs: d.now() });
  }
  return Response.json({ received: true, matchedRepositories: repos.length });
}

export async function dispatch(req: Request, segments: string[]): Promise<Response> {
  const parts = segments.map((s) => decodeURIComponent(s));
  if (req.method === "POST" && parts.join("/") === "webhooks/github") {
    return handle(() => webhook(req).catch((e) => apiError(500, "INTERNAL", "Webhook failed", (e as Error).message.slice(0, 200))), { public: true });
  }
  return handle(async () => {
    const p = currentPrincipal()!;
    const user: svc.GitOpsUser = { id: p.id, displayName: p.displayName, role: p.role as "engineer" | "admin" };
    const routes = ROUTES.filter((r) => match(r.pattern, parts));
    if (!routes.length) return apiError(404, "NOT_FOUND", `No GitOps endpoint /api/gitops/${parts.join("/")}`, "See docs/gitops.md for the API");
    const route = routes.find((r) => r.method === req.method);
    if (!route) return apiError(405, "METHOD_NOT_ALLOWED", `${req.method} is not allowed here`, `Allowed: ${routes.map((r) => r.method).join(", ")}`);
    let body: Body = null;
    if (req.method !== "GET" && req.method !== "DELETE") {
      const b = await readJson(req);
      if (b instanceof Response) return b;
      body = b;
    }
    try {
      const d = await getGitOpsDeps();
      return toResponse(await route.run({ req, url: new URL(req.url), params: match(route.pattern, parts)!, body, user, d }));
    } catch (e) {
      if (e instanceof HttpError) return apiError(e.status, e.code, e.message, e.detail, e.extra);
      if (e instanceof CredentialKeyError) return apiError(503, "ENCRYPTION_KEY_MISSING", "Credentials cannot be used", e.message);
      throw e;
    }
  });
}

export { conflict };
