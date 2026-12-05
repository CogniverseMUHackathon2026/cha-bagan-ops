// GitOps connections (design §7): the repository the platform opens remediation PRs on. A human platform-engineer (or
// engineering-manager) connects or selects it; the platform validates it (reachability, branch, managed paths,
// permissions, least privilege, path allowlist) before it can be enabled. A connection never holds a secret: auth names
// an environment variable (token_ref) or an encrypted GitHub App credential; a token-shaped value anywhere is refused.

import { execFile } from "node:child_process";
import { GITOPS_TERMINAL, validateConnectionInput, type ConnectionInputError, type ConnectionValidation, type GitOpsConnectionInput } from "@ops/core";
import { GitOpsConcurrencyError, GitOpsConnectionConflictError, type GitOpsConnection, type NewGitOpsConnection } from "@ops/adapters/src/db/gitopsStore";
import { createGitProvider } from "@ops/adapters/src/git/factory";
import { apiError, assertKnownFields } from "../http";
import type { IncidentCtx } from "../incidents/context";
import { parseActor, requireHuman } from "../incidents/actors";
import { HttpError, conflict, notFound, unprocessable } from "../incidents/errors";
import { repoPath } from "../paths";
import { appFlowAvailable, CONNECTION_ROLES } from "./githubApp";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** The environment the providers see: GITOPS_LOCAL_ROOT and the CI script default into the repository's demo-mesh. */
export function gitopsEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GITOPS_LOCAL_ROOT: process.env.GITOPS_LOCAL_ROOT || repoPath("demo-mesh/.gitops"),
    GITOPS_LOCAL_CI_SCRIPT: process.env.GITOPS_LOCAL_CI_SCRIPT || repoPath("demo-mesh/ci/validate-mesh.mjs"),
  };
}

let gitCli: Promise<{ ok: boolean; version: string | null }> | null = null;
function gitAvailable() {
  gitCli ??= new Promise((resolve) => {
    execFile("git", ["--version"], { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err ? { ok: false, version: null } : { ok: true, version: stdout.trim() }));
  });
  return gitCli;
}

/** GET /api/gitops/providers */
export async function listProviders() {
  const git = await gitAvailable();
  const app = appFlowAvailable();
  const github = process.env.GITOPS_GITHUB_ENABLED === "1";
  return [
    { kind: "local", available: git.ok, root: gitopsEnv().GITOPS_LOCAL_ROOT, git: git.version, ...(git.ok ? {} : { reason: "git CLI not found on the platform host" }) },
    {
      kind: "github",
      available: github,
      authModes: app.ok ? ["github_app", "token_ref"] : ["token_ref"],
      appFlow: app.ok,
      ...(github ? {} : { reason: "set GITOPS_GITHUB_ENABLED=1 to allow GitHub connections" }),
      ...(github && !app.ok ? { appFlowReason: app.reason } : {}),
    },
  ];
}

/** A connection as the API shows it: auth is only its kind and the env var NAME (or the App installation). */
export function connectionView(c: GitOpsConnection, activeRemediations?: number) {
  const auth =
    c.auth.kind === "token_ref" ? { kind: "token_ref", ref: c.auth.ref } : c.auth.kind === "github_app" ? { kind: "github_app", appCredentialId: c.auth.appCredentialId, installationId: c.auth.installationId } : { kind: "none" };
  return { ...c, auth, ...(activeRemediations !== undefined ? { activeRemediations } : {}) };
}

const ACTOR_FIELDS = ["actor", "role", "actor_kind", "reason"];
const INPUT_FIELDS = ["provider", "repository_id", "locator", "target_branch", "managed_paths", "controller", "auth", "probe_write"];
const CREATE_FIELDS = [...INPUT_FIELDS, "merge_mode", "required_checks", "ci_timeout_s", "sync_timeout_s", "enabled", "allow_platform_merge", ...ACTOR_FIELDS];
const PATCH_FIELDS = [...CREATE_FIELDS.filter((f) => f !== "provider" && f !== "repository_id"), "expected_version"];

function inputErrors(code: "SECRET_IN_BODY" | "INVALID_INPUT", errors: ConnectionInputError[]): HttpError {
  if (code === "SECRET_IN_BODY") {
    return unprocessable("SECRET_IN_BODY", `${errors[0]?.field ?? "A field"} holds a credential; the platform never stores one`, 'Put the token in an environment variable on the platform host and send auth {"kind": "token_ref", "ref": "env:GITOPS_GITHUB_TOKEN"}', {
      field: errors[0]?.field ?? null,
    });
  }
  const first = errors[0];
  return unprocessable(first?.code === "CONSENT_REQUIRED" ? "CONSENT_REQUIRED" : "INVALID_FIELD", first?.message ?? "Invalid connection", errors.map((e) => `${e.field}: ${e.message}`).join("; "), {
    field: first?.field ?? null,
    errors,
  });
}

function withoutActor(body: Record<string, unknown>): Record<string, unknown> {
  const { actor: _a, role: _r, actor_kind: _k, reason: _re, expected_version: _v, ...rest } = body;
  return rest;
}

function reasonOf(body: Record<string, unknown> | null): string {
  const r = body?.reason;
  if (typeof r !== "string" || !r.trim()) throw unprocessable("FIELD_REQUIRED", "reason is required", "Connection changes are audited with the reason");
  if (r.length > 2000) throw unprocessable("INVALID_FIELD", "reason is too long", "At most 2000 characters");
  return r.trim();
}

/** A transient connection object for validation (never persisted). */
function transientConnection(i: GitOpsConnectionInput, base?: Partial<GitOpsConnection>): GitOpsConnection {
  return {
    id: base?.id ?? "(unsaved)",
    provider: i.provider,
    repositoryId: i.repositoryId,
    locator: i.locator,
    targetBranch: i.targetBranch,
    managedPaths: i.managedPaths,
    controller: i.controller,
    auth: i.auth,
    mergeMode: i.mergeMode,
    requiredChecks: i.requiredChecks,
    ciTimeoutS: i.ciTimeoutS,
    syncTimeoutS: i.syncTimeoutS,
    enabled: i.enabled,
    validation: { ok: false, checkedAtMs: 0, checks: [] },
    validatedAt: null,
    createdBy: base?.createdBy ?? "",
    createdAt: base?.createdAt ?? new Date(0).toISOString(),
    updatedAt: base?.updatedAt ?? new Date(0).toISOString(),
    version: base?.version ?? 0,
  };
}

/** Runs the provider's validation; a provider that cannot even be built answers as a failed validation, never a 500. */
export async function runValidation(ctx: IncidentCtx, conn: GitOpsConnection, probeWrite = false): Promise<ConnectionValidation> {
  const checkedAtMs = Date.now();
  if (conn.provider === "github" && process.env.GITOPS_GITHUB_ENABLED !== "1") {
    return { ok: false, checkedAtMs, checks: [{ id: "reachable", ok: false, severity: "error", detail: "GitHub connections are disabled on this platform (GITOPS_GITHUB_ENABLED=1 enables them)" }] };
  }
  try {
    const provider = await createGitProvider(conn, { sql: ctx.sql, env: gitopsEnv() });
    return await provider.validate({ branch: conn.targetBranch, managedPaths: conn.managedPaths, probeWrite });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { ok: false, checkedAtMs, checks: [{ id: "reachable", ok: false, severity: "error", detail: detail.slice(0, 500) }] };
  }
}

async function activeCount(ctx: IncidentCtx, connectionId?: string): Promise<Map<string, number>> {
  const rows = connectionId
    ? await ctx.sql`SELECT connection_id, count(*)::int AS n FROM gitops_remediations WHERE connection_id = ${connectionId} AND state <> ALL(${[...GITOPS_TERMINAL] as string[]}) GROUP BY connection_id`
    : await ctx.sql`SELECT connection_id, count(*)::int AS n FROM gitops_remediations WHERE state <> ALL(${[...GITOPS_TERMINAL] as string[]}) GROUP BY connection_id`;
  return new Map(rows.map((r: any) => [String(r.connection_id), Number(r.n)]));
}

async function mustGet(ctx: IncidentCtx, id: string): Promise<GitOpsConnection> {
  const c = await ctx.gitops.getConnection(id);
  if (!c) throw notFound("CONNECTION_NOT_FOUND", `GitOps connection "${id}" was not found`, "List connections with GET /api/gitops/connections");
  return c;
}

/** GET /api/gitops/connections */
export async function listConnections(ctx: IncidentCtx): Promise<Response> {
  const [list, active] = await Promise.all([ctx.gitops.listConnections(), activeCount(ctx)]);
  return Response.json({ count: list.length, connections: list.map((c) => connectionView(c, active.get(c.id) ?? 0)) });
}

/** GET /api/gitops/connections/{id} */
export async function getConnection(ctx: IncidentCtx, id: string): Promise<Response> {
  const c = await mustGet(ctx, id);
  const active = await activeCount(ctx, id);
  return Response.json({ connection: connectionView(c, active.get(id) ?? 0) });
}

/** POST /api/gitops/connections/validate */
export async function validateConnectionRequest(ctx: IncidentCtx, body: Record<string, unknown> | null): Promise<Response> {
  if (!body) throw unprocessable("FIELD_REQUIRED", "A connection body is required", '{"provider": "local", "repository_id": ..., "locator": ..., "target_branch": "main", "managed_paths": [...], "controller": ...} or {"connection_id": "GRC-0001"}');
  if (body.connection_id !== undefined) {
    assertKnownFields(body, ["connection_id", "probe_write"]);
    if (typeof body.connection_id !== "string" || !body.connection_id.trim()) throw unprocessable("INVALID_FIELD", "connection_id must be a connection id", 'e.g. "GRC-0001"', { field: "connection_id" });
    const c = await mustGet(ctx, body.connection_id.trim());
    const validation = await runValidation(ctx, c, body.probe_write === true);
    const saved = await ctx.gitops.updateConnection(c.id, { validation }, c.version).catch((e) => {
      if (e instanceof GitOpsConcurrencyError) return null;
      throw e;
    });
    await ctx.audit.append({ entityId: `gitops:${c.id}`, eventType: "gitops_connection_validated", actor: "platform", payload: { connectionId: c.id, ok: validation.ok, failed: validation.checks.filter((x) => !x.ok).map((x) => x.id) } });
    return Response.json({ validation, connection: saved ? connectionView(saved) : connectionView({ ...c, validation }) });
  }
  assertKnownFields(body, INPUT_FIELDS);
  const parsed = validateConnectionInput(body, { requireMergeConsent: false });
  if (!parsed.ok) throw inputErrors(parsed.code, parsed.errors);
  const validation = await runValidation(ctx, transientConnection(parsed.value), parsed.value.probeWrite);
  return Response.json({ validation });
}

/** POST /api/gitops/connections */
export async function createConnection(ctx: IncidentCtx, body: Record<string, unknown> | null): Promise<Response> {
  if (!body) throw unprocessable("FIELD_REQUIRED", "A connection body is required", "See POST /api/gitops/connections/validate for the fields");
  assertKnownFields(body, CREATE_FIELDS);
  const parsed = validateConnectionInput(withoutActor(body));
  // A secret is refused before anything else, including the actor check: it must never be processed further.
  if (!parsed.ok && parsed.code === "SECRET_IN_BODY") throw inputErrors(parsed.code, parsed.errors);
  const actor = parseActor(body);
  requireHuman(actor, "Connecting a repository for GitOps remediation", CONNECTION_ROLES);
  const reason = reasonOf(body);
  if (!parsed.ok) throw inputErrors(parsed.code, parsed.errors);
  const i = parsed.value;
  const validation = await runValidation(ctx, transientConnection(i), i.probeWrite);
  if (!validation.ok) {
    return apiError(422, "VALIDATION_FAILED", `${i.repositoryId} did not validate; nothing was saved`, validation.checks.filter((c) => !c.ok && c.severity === "error").map((c) => `${c.id}: ${c.detail}`).join("; ") || "See validation.checks", { validation });
  }
  if (i.enabled) {
    const existing = await ctx.gitops.enabledConnectionFor(i.repositoryId);
    if (existing) throw conflict("CONNECTION_EXISTS", `${existing.id} is already the enabled connection for ${i.repositoryId}`, `Disable ${existing.id} first (PATCH {"enabled": false}) or save this one disabled`, { connectionId: existing.id });
  }
  const create: NewGitOpsConnection = {
    provider: i.provider,
    repositoryId: i.repositoryId,
    locator: i.locator,
    targetBranch: i.targetBranch,
    managedPaths: i.managedPaths,
    controller: i.controller,
    auth: i.auth,
    mergeMode: i.mergeMode,
    requiredChecks: i.requiredChecks,
    ciTimeoutS: i.ciTimeoutS,
    syncTimeoutS: i.syncTimeoutS,
    enabled: i.enabled,
    validation,
    createdBy: actor.id,
  };
  let c: GitOpsConnection;
  try {
    c = await ctx.gitops.createConnection(create);
  } catch (e) {
    if (e instanceof GitOpsConnectionConflictError) throw conflict("CONNECTION_EXISTS", `Another connection for ${i.repositoryId} was enabled at the same time`, "Reload and retry");
    throw e;
  }
  await ctx.audit.append({
    entityId: `gitops:${c.id}`,
    eventType: "gitops_connection_created",
    actor: actor.id,
    payload: { connectionId: c.id, reason, ...connectionView(c), allowPlatformMerge: i.allowPlatformMerge, validationOk: validation.ok },
  });
  return Response.json({ connection: connectionView(c, 0) }, { status: 201 });
}

/** PATCH /api/gitops/connections/{id} */
export async function patchConnection(ctx: IncidentCtx, id: string, body: Record<string, unknown> | null): Promise<Response> {
  if (!body) throw unprocessable("FIELD_REQUIRED", "A patch body is required", '{"enabled": true, "expected_version": 1, "actor": "platform-demo", "reason": "..."}');
  assertKnownFields(body, PATCH_FIELDS);
  const rest = withoutActor(body);
  const secret = validateConnectionInput(rest, { requireMergeConsent: false });
  if (!secret.ok && secret.code === "SECRET_IN_BODY") throw inputErrors(secret.code, secret.errors);
  const actor = parseActor(body);
  requireHuman(actor, "Changing a GitOps connection", CONNECTION_ROLES);
  const reason = reasonOf(body);
  const ev = body.expected_version;
  if (typeof ev !== "number" || !Number.isInteger(ev) || ev < 1) throw unprocessable("FIELD_REQUIRED", "expected_version is required", "Send the connection's current version (optimistic concurrency)", { field: "expected_version" });
  const c = await mustGet(ctx, id);
  if (c.version !== ev) throw conflict("VERSION_CONFLICT", `${id} is at version ${c.version}, not ${ev}`, "Reload the connection and retry with its current version", { currentVersion: c.version });

  const touched = Object.keys(rest).filter((k) => k !== "allow_platform_merge" && k !== "probe_write");
  if (!touched.length) throw unprocessable("FIELD_REQUIRED", "Nothing to change", `Send at least one of: ${PATCH_FIELDS.filter((f) => !ACTOR_FIELDS.includes(f) && f !== "expected_version").join(", ")}`);
  const merged = {
    provider: c.provider,
    repository_id: c.repositoryId,
    locator: c.locator,
    target_branch: c.targetBranch,
    managed_paths: c.managedPaths,
    controller: c.controller,
    auth: c.auth,
    merge_mode: c.mergeMode,
    required_checks: c.requiredChecks,
    ci_timeout_s: c.ciTimeoutS,
    sync_timeout_s: c.syncTimeoutS,
    enabled: c.enabled,
    ...rest,
  };
  // Consent to platform merges is asked whenever merge_mode becomes (or is enabled as) "platform".
  const enabling = merged.enabled === true && !c.enabled;
  const needsConsent = merged.merge_mode === "platform" && (body.merge_mode === "platform" || enabling);
  const parsed = validateConnectionInput(merged, { requireMergeConsent: needsConsent });
  if (!parsed.ok) throw inputErrors(parsed.code, parsed.errors);
  const i = parsed.value;

  const disabling = c.enabled && !i.enabled;
  if (disabling || i.targetBranch !== c.targetBranch || i.locator !== c.locator) {
    const active = (await activeCount(ctx, id)).get(id) ?? 0;
    if (active) throw conflict("CONNECTION_IN_USE", `${active} remediation PR(s) still use ${id}`, "Let them finish, or cancel them on their incidents first (POST /api/incidents/{id}/gitops/{rid}/cancel)", { activeRemediations: active });
  }
  const onlyEnabledChanged = touched.every((k) => k === "enabled");
  let validation = c.validation;
  if (!onlyEnabledChanged || enabling || i.probeWrite) validation = await runValidation(ctx, transientConnection(i, c), i.probeWrite);
  if (i.enabled && !validation.ok) {
    return apiError(422, "VALIDATION_FAILED", `${id} did not validate; it was not ${enabling ? "enabled" : "changed"}`, validation.checks.filter((x) => !x.ok && x.severity === "error").map((x) => `${x.id}: ${x.detail}`).join("; "), { validation });
  }
  if (enabling) {
    const other = await ctx.gitops.enabledConnectionFor(i.repositoryId);
    if (other && other.id !== id) throw conflict("CONNECTION_EXISTS", `${other.id} is already the enabled connection for ${i.repositoryId}`, `Disable ${other.id} first`, { connectionId: other.id });
  }
  const patch: Partial<NewGitOpsConnection> = {
    locator: i.locator,
    targetBranch: i.targetBranch,
    managedPaths: i.managedPaths,
    controller: i.controller,
    auth: i.auth,
    mergeMode: i.mergeMode,
    requiredChecks: i.requiredChecks,
    ciTimeoutS: i.ciTimeoutS,
    syncTimeoutS: i.syncTimeoutS,
    enabled: i.enabled,
    validation,
  };
  let saved: GitOpsConnection;
  try {
    saved = await ctx.gitops.updateConnection(id, patch, ev);
  } catch (e) {
    if (e instanceof GitOpsConnectionConflictError) throw conflict("CONNECTION_EXISTS", `Another connection for ${i.repositoryId} is enabled`, "Disable it first");
    if (e instanceof GitOpsConcurrencyError) throw conflict("VERSION_CONFLICT", `${id} changed while this request ran`, "Reload and retry", { currentVersion: e.actual });
    throw e;
  }
  await ctx.audit.append({
    entityId: `gitops:${id}`,
    eventType: disabling ? "gitops_connection_disabled" : enabling ? "gitops_connection_enabled" : "gitops_connection_updated",
    actor: actor.id,
    payload: { connectionId: id, reason, changed: touched, before: connectionView(c), after: connectionView(saved), allowPlatformMerge: i.allowPlatformMerge },
  });
  return Response.json({ connection: connectionView(saved) });
}

/** DELETE /api/gitops/connections/{id}: a soft disable (the row and its audit trail stay). */
export async function disableConnection(ctx: IncidentCtx, id: string, body: Record<string, unknown> | null): Promise<Response> {
  assertKnownFields(body, ACTOR_FIELDS);
  const actor = parseActor(body);
  requireHuman(actor, "Disconnecting a GitOps repository", CONNECTION_ROLES);
  const reason = reasonOf(body);
  const c = await mustGet(ctx, id);
  const active = (await activeCount(ctx, id)).get(id) ?? 0;
  if (active) throw conflict("CONNECTION_IN_USE", `${active} remediation PR(s) still use ${id}`, "Let them finish, or cancel them first", { activeRemediations: active });
  if (!c.enabled) return Response.json({ connection: connectionView(c, 0), changed: false });
  const saved = await ctx.gitops.updateConnection(id, { enabled: false }, c.version);
  await ctx.audit.append({ entityId: `gitops:${id}`, eventType: "gitops_connection_disabled", actor: actor.id, payload: { connectionId: id, reason } });
  return Response.json({ connection: connectionView(saved, 0), changed: true });
}
