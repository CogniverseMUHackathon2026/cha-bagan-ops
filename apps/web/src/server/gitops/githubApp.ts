// GitHub App "provider flow" (design §2c, auth mode 1) without a CLI: the platform generates a manifest with exactly the
// minimum permissions, the user creates the App on github.com and installs it on ONE repository, and the callback
// exchanges the one-time code for the App's private key, stored AES-256-GCM-encrypted with OPS_SECRET_KEY. Disabled
// unless GITOPS_GITHUB_ENABLED=1 and OPS_SECRET_KEY is set. No secret is ever returned by these routes.

import { randomBytes } from "node:crypto";
import { GITHUB_MIN_PERMISSIONS, appJwt, decryptSecret, encryptSecret, redactSecrets as redact } from "@ops/adapters/src/git/githubAuth";
import type { IncidentCtx } from "../incidents/context";
import { parseActor, requireHuman } from "../incidents/actors";
import { HttpError, badRequest, conflict, forbidden, notFound } from "../incidents/errors";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const CONNECTION_ROLES = ["platform-engineer", "engineering-manager"];
// Same variable the provider factory reads (GITOPS_GITHUB_API_URL); GITOPS_GITHUB_API is the older name, still accepted.
const API = () => (process.env.GITOPS_GITHUB_API_URL || process.env.GITOPS_GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
const WEB = () => (process.env.GITOPS_GITHUB_WEB ?? "https://github.com").replace(/\/+$/, "");
const HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "cha-bagan-ops-gitops" };

export function appFlowAvailable(): { ok: boolean; reason?: string } {
  if (process.env.GITOPS_GITHUB_ENABLED !== "1") return { ok: false, reason: "GitHub is disabled (set GITOPS_GITHUB_ENABLED=1)" };
  if (!process.env.OPS_SECRET_KEY || process.env.OPS_SECRET_KEY.length < 16) return { ok: false, reason: "OPS_SECRET_KEY (>= 16 characters) is not set: App keys could not be stored encrypted" };
  return { ok: true };
}

function requireFlow() {
  const a = appFlowAvailable();
  if (!a.ok) throw new HttpError(409, "APP_FLOW_DISABLED", "The GitHub App flow is not available on this platform", a.reason ?? "", {});
}

const baseUrl = (req: Request) => (process.env.PUBLIC_BASE_URL ?? new URL(req.url).origin).replace(/\/+$/, "");

/** GET /api/gitops/github/app-manifest?actor= */
export async function appManifest(ctx: IncidentCtx, req: Request): Promise<Response> {
  requireFlow();
  const q = new URL(req.url).searchParams;
  const actor = parseActor({ actor: q.get("actor") ?? "" });
  requireHuman(actor, "Creating a GitHub App for the platform", CONNECTION_ROLES);
  const state = randomBytes(24).toString("hex");
  await ctx.sql`INSERT INTO gitops_flow_states (state, purpose, actor, expires_at) VALUES (${state}, 'github_app_manifest', ${actor.id}, now() + interval '15 minutes')`;
  const base = baseUrl(req);
  const manifest = {
    name: `cha-bagan-ops-${randomBytes(3).toString("hex")}`,
    url: base,
    redirect_url: `${base}/api/gitops/github/callback`,
    public: false,
    // Exactly the minimum: nothing else (no Administration, Workflows, Secrets, organisation permissions).
    default_permissions: { ...GITHUB_MIN_PERMISSIONS },
    default_events: [],
    hook_attributes: { url: `${base}/api/gitops/github/callback`, active: false },
  };
  await ctx.audit.append({ entityId: "gitops:github-app", eventType: "gitops_app_flow_started", actor: actor.id, payload: { permissions: manifest.default_permissions } });
  return Response.json({
    manifest,
    postUrl: `${WEB()}/settings/apps/new?state=${state}`,
    expiresInS: 900,
    instructions: "POST the manifest as the form field `manifest` to postUrl from your browser, create the App, then install it on exactly one repository.",
  });
}

/** GET /api/gitops/github/callback?code&state */
export async function appCallback(ctx: IncidentCtx, req: Request): Promise<Response> {
  requireFlow();
  const q = new URL(req.url).searchParams;
  const code = q.get("code") ?? "";
  const state = q.get("state") ?? "";
  if (!/^[A-Za-z0-9_-]{4,200}$/.test(code) || !/^[0-9a-f]{48}$/.test(state)) throw badRequest("INVALID_CALLBACK", "code and state are required", "Start again from Settings → GitOps");
  const [flow] = await ctx.sql`
    UPDATE gitops_flow_states SET used_at = now()
    WHERE state = ${state} AND purpose = 'github_app_manifest' AND used_at IS NULL AND expires_at > now()
    RETURNING actor`;
  if (!flow) throw forbidden("STATE_INVALID", "The App flow state is unknown, used or expired", "Start again from Settings → GitOps (states are single-use, valid 15 minutes)");
  const res = await fetch(`${API()}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST", headers: HEADERS, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    const msg = await res.json().then((j: any) => String(j?.message ?? ""), () => "");
    throw new HttpError(502, "GITHUB_CONVERSION_FAILED", `GitHub refused the manifest code (${res.status})`, redact(msg).slice(0, 200), {});
  }
  const app = (await res.json()) as { id: number; slug: string; pem: string; webhook_secret?: string | null };
  const id = `GHA-${app.id}`;
  const key = process.env.OPS_SECRET_KEY;
  await ctx.sql`
    INSERT INTO github_app_credentials (id, app_id, slug, private_key_enc, webhook_secret_enc, created_by)
    VALUES (${id}, ${app.id}, ${app.slug}, ${encryptSecret(app.pem, key)}, ${app.webhook_secret ? encryptSecret(app.webhook_secret, key) : null}, ${String(flow.actor)})
    ON CONFLICT (id) DO UPDATE SET private_key_enc = EXCLUDED.private_key_enc, webhook_secret_enc = EXCLUDED.webhook_secret_enc, slug = EXCLUDED.slug`;
  await ctx.audit.append({ entityId: "gitops:github-app", eventType: "gitops_app_created", actor: String(flow.actor), payload: { credentialId: id, appId: app.id, slug: app.slug } });
  return Response.redirect(`${baseUrl(req)}/settings/gitops?app=${encodeURIComponent(id)}&install=${encodeURIComponent(`${WEB()}/apps/${app.slug}/installations/new`)}`, 303);
}

/** GET /api/gitops/github/installations?credential= */
export async function appInstallations(ctx: IncidentCtx, req: Request): Promise<Response> {
  requireFlow();
  const credential = new URL(req.url).searchParams.get("credential") ?? "";
  if (!/^GHA-\d{1,20}$/.test(credential)) throw badRequest("INVALID_FIELD", "credential must be an App credential id (GHA-<appId>)", "From the callback redirect", { field: "credential" });
  const [cred] = await ctx.sql`SELECT app_id, slug, private_key_enc FROM github_app_credentials WHERE id = ${credential}`;
  if (!cred) throw notFound("CREDENTIAL_NOT_FOUND", `No App credential ${credential}`, "Create the App first (GET /api/gitops/github/app-manifest)");
  const pem = decryptSecret(cred.private_key_enc, process.env.OPS_SECRET_KEY);
  const jwt = appJwt(Number(cred.app_id), pem, Date.now());
  const get = async (path: string, token: string) => {
    const r = await fetch(`${API()}${path}`, { headers: { ...HEADERS, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw conflict("GITHUB_REQUEST_FAILED", `GitHub answered ${r.status} for ${path}`, redact(await r.text().catch(() => "")).slice(0, 200));
    return r.json() as Promise<any>;
  };
  const installations: any[] = await get("/app/installations", jwt);
  const out = [];
  for (const inst of installations.slice(0, 20)) {
    // A metadata-only token, just to list what the installation can reach; nothing else is requested.
    const t = await fetch(`${API()}/app/installations/${Number(inst.id)}/access_tokens`, {
      method: "POST",
      headers: { ...HEADERS, Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ permissions: { metadata: "read" } }),
      signal: AbortSignal.timeout(15_000),
    });
    const tok = t.ok ? ((await t.json()) as { token: string }).token : null;
    const repos = tok ? ((await get("/installation/repositories?per_page=100", tok)).repositories ?? []) : [];
    out.push({
      installationId: inst.id,
      account: inst.account?.login ?? null,
      repositorySelection: inst.repository_selection ?? null,
      repositories: repos.map((r: any) => ({ id: r.id, fullName: r.full_name, defaultBranch: r.default_branch, private: r.private })),
      leastPrivilege: repos.length === 1 ? "ok: exactly one repository" : `warning: the installation reaches ${repos.length} repositories; install it on exactly one`,
    });
  }
  return Response.json({ credential, appSlug: cred.slug, installations: out });
}
