"use client";

// Settings → GitOps: connect (or select) the repository the platform opens remediation PRs on, validate it, enable it,
// and see what each GitOps controller last reported. Credentials are never typed here: a connection names an
// environment variable (token_ref) or a GitHub App installation, and the server refuses anything token-shaped.

import { useCallback, useEffect, useId, useState } from "react";
import { CircleCheck, CircleX, GitBranch, Info, Loader2, Plug, Power, ShieldCheck, TriangleAlert } from "lucide-react";
import { ActorField, ErrorBox, ReasonField, apiError, callApi, type ApiErrorView } from "./incident-checkpoints";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface ProviderInfo {
  kind: "local" | "github";
  available: boolean;
  root?: string;
  authModes?: string[];
  appFlow?: boolean;
  reason?: string;
}
interface ValidationCheck {
  id: string;
  ok: boolean;
  severity: "error" | "warning" | "info";
  detail: string;
}
interface Validation {
  ok: boolean;
  checkedAtMs: number;
  checks: ValidationCheck[];
  headSha?: string;
  defaultBranch?: string;
  permissions?: Record<string, string>;
}
interface ConnectionView {
  id: string;
  provider: "local" | "github";
  repositoryId: string;
  locator: string;
  targetBranch: string;
  managedPaths: string[];
  controller: string;
  auth: { kind: string; ref?: string; installationId?: number };
  mergeMode: "platform" | "forge_human";
  requiredChecks: string[];
  ciTimeoutS: number;
  syncTimeoutS: number;
  enabled: boolean;
  validation: Validation;
  validatedAt: string | null;
  createdBy: string;
  updatedAt: string;
  version: number;
  activeRemediations?: number;
}
interface ControllerView {
  controller: string;
  repositoryId: string;
  branch: string;
  revision: string | null;
  syncedAtMs: number | null;
  reportedAtMs: number;
  kind: string;
  selfHeal: boolean;
  reconcileIntervalSeconds: number;
  syncWindow: { open: boolean; reason?: string; opensAtMs?: number } | null;
  /** Last reported health. */
  health: string;
  /** Health as of now: "unknown" once the controller is stale (older servers omit it; derive it from `stale`). */
  healthNow?: string;
  drift: unknown[];
  stale: boolean;
  ageS: number;
}

/** The minimum a connection needs, per provider (design §2c). Shown before anything is saved. */
const MIN_PERMISSIONS: Record<"local" | "github", { what: string; why: string }[]> = {
  local: [
    { what: "git CLI on the platform host", why: "branches, commits, merges and the revert dry-run run through git (no hooks run)" },
    { what: "a bare repository under GITOPS_LOCAL_ROOT", why: "the platform refuses any path outside that root" },
    { what: "CI script from GITOPS_LOCAL_CI_SCRIPT", why: "the CI command comes from the environment only, never from this form" },
  ],
  github: [
    { what: "Contents: read & write", why: "commit the fix to an ops/… branch" },
    { what: "Pull requests: read & write", why: "open, comment on, merge (platform mode) or close the PR" },
    { what: "Checks: read", why: "read check runs for the PR head" },
    { what: "Commit statuses: read", why: "read legacy statuses for the PR head" },
    { what: "Metadata: read", why: "implicit for any repository access" },
    { what: "One repository only", why: "a token that can reach more repositories is flagged least_privilege" },
  ],
};

const fieldCls =
  "w-full rounded-lg bg-surface px-3 py-2 text-[13px] text-ink shadow-[inset_0_0_0_1px_var(--line-strong)] outline-none transition-shadow placeholder:text-ink-4 focus:shadow-[inset_0_0_0_1px_var(--accent),var(--ring)] disabled:opacity-60";

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => React.ReactNode }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="text-[12px] font-semibold text-ink-2">
        {label}
      </label>
      <div className="mt-1.5">{children(id)}</div>
      {hint && <div className="mt-1 text-[11.5px] leading-snug text-ink-4">{hint}</div>}
    </div>
  );
}

const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 90 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
};

export function GitOpsSettings() {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [connections, setConnections] = useState<ConnectionView[] | null>(null);
  const [controllers, setControllers] = useState<ControllerView[]>([]);
  const [loadErr, setLoadErr] = useState<ApiErrorView | null>(null);

  const load = useCallback(async () => {
    const [p, c, k] = await Promise.all([callApi("GET", "/api/gitops/providers"), callApi("GET", "/api/gitops/connections"), callApi("GET", "/api/gitops/controllers")]);
    if (!c.ok) {
      setLoadErr(apiError(c));
      return;
    }
    setLoadErr(null);
    setProviders(p.json?.providers ?? []);
    setConnections(c.json?.connections ?? []);
    setControllers(k.json?.controllers ?? []);
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 10_000);
    return () => clearInterval(t);
  }, [load]);

  return (
    <div className="mt-8 flex flex-col gap-6">
      {loadErr && <ErrorBox e={loadErr} />}
      <ConnectionsTable connections={connections} onChanged={load} />
      <ConnectForm providers={providers} onSaved={load} />
      <ControllersTable controllers={controllers} />
    </div>
  );
}

/* ---------------------------------------------------------------- connections */

function ConnectionsTable({ connections, onChanged }: { connections: ConnectionView[] | null; onChanged: () => Promise<void> }) {
  return (
    <section className="card overflow-hidden">
      <div className="border-b border-line bg-surface-2 px-5 py-3.5">
        <div className="eyebrow">Connected repositories</div>
        <div className="mt-1 text-[13px] text-ink-2">At most one enabled connection per repository. Only enabled, validated connections receive remediation PRs; everything else stays simulated.</div>
      </div>
      {connections === null ? (
        <div className="px-5 py-6 text-[13px] text-ink-3">
          <Loader2 size={14} className="mr-1 inline animate-spin" /> Loading…
        </div>
      ) : connections.length === 0 ? (
        <div className="px-5 py-6 text-[13px] text-ink-3">No repository connected yet. Connect one below; until then every Git remediation runs on the simulated adapter.</div>
      ) : (
        <ul className="divide-y divide-line">
          {/* Enabled first (the ones that receive PRs); disabled ones are kept for the audit trail and sink below. */}
          {[...connections]
            .sort((a, b) => Number(b.enabled) - Number(a.enabled))
            .map((c) => (
              <ConnectionRow
                key={c.id}
                c={c}
                activeForRepo={c.enabled ? null : (connections.find((o) => o.enabled && o.repositoryId === c.repositoryId)?.id ?? null)}
                onChanged={onChanged}
              />
            ))}
        </ul>
      )}
    </section>
  );
}

function ConnectionRow({
  c,
  activeForRepo,
  onChanged,
}: {
  c: ConnectionView;
  /** For a disabled connection: the enabled connection of the same repository, if there is one. */
  activeForRepo: string | null;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<ApiErrorView | null>(null);
  const [actor, setActor] = useState("platform-demo");
  const [reason, setReason] = useState("");
  const [open, setOpen] = useState(false);
  const act = async (what: "enable" | "disable" | "validate") => {
    setErr(null);
    if (what !== "validate" && !reason.trim()) {
      setOpen(true);
      setErr({ head: "422 FIELD_REQUIRED", message: "A reason is required", detail: "Connection changes are audited with their reason" });
      return;
    }
    setBusy(what);
    const res =
      what === "validate"
        ? await callApi("POST", "/api/gitops/connections/validate", { connection_id: c.id })
        : await callApi("PATCH", `/api/gitops/connections/${encodeURIComponent(c.id)}`, {
            enabled: what === "enable",
            expected_version: c.version,
            actor,
            reason: reason.trim(),
            ...(what === "enable" && c.mergeMode === "platform" ? { allow_platform_merge: true } : {}),
          });
    setBusy(null);
    if (!res.ok) setErr(apiError(res));
    else if (what !== "validate") setReason("");
    await onChanged();
  };
  return (
    <li className={`px-5 py-4 ${c.enabled ? "" : "bg-surface-2/60"}`} data-enabled={c.enabled}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className={`min-w-0 ${c.enabled ? "" : "opacity-75"}`}>
          <div className={`flex flex-wrap items-center gap-2 text-[14px] font-semibold ${c.enabled ? "text-ink" : "text-ink-3"}`}>
            <GitBranch size={14} /> {c.repositoryId}
            <span
              className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${c.enabled ? "bg-accent-soft text-accent-ink" : "bg-surface-3 text-ink-3 ring-1 ring-line"}`}
            >
              {c.enabled ? "enabled · receives PRs" : "disabled · receives no PRs"}
            </span>
            <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${c.validation.ok ? "bg-accent-soft text-accent-ink" : "bg-crit-soft text-crit-ink"}`}>{c.validation.ok ? "valid" : "invalid"}</span>
          </div>
          {activeForRepo && (
            <div className="mt-1 text-[12px] text-ink-3">
              Superseded: <span className="mono">{activeForRepo}</span> is the enabled connection for this repository (at most one is enabled).
            </div>
          )}
          <div className="mt-1 text-[12px] leading-relaxed text-ink-3">
            <span className="mono">{c.id}</span> · {c.provider} · <span className="mono">{c.locator}</span> → <span className="mono">{c.targetBranch}</span> · paths {c.managedPaths.join(", ")} · synced by {c.controller} · auth{" "}
            {c.auth.kind === "token_ref" ? <span className="mono">{c.auth.ref}</span> : c.auth.kind} · merge {c.mergeMode === "platform" ? "by the platform after human approval" : "by a human on the forge"}
            {c.activeRemediations ? ` · ${c.activeRemediations} remediation(s) in flight` : ""}
          </div>
        </div>
        <div className="flex flex-none gap-2">
          <button className="btn btn-outline" disabled={!!busy} onClick={() => void act("validate")}>
            {busy === "validate" ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />} Re-validate
          </button>
          <button className="btn btn-outline" disabled={!!busy} onClick={() => (open ? void act(c.enabled ? "disable" : "enable") : setOpen(true))}>
            {busy === "enable" || busy === "disable" ? <Loader2 size={14} className="animate-spin" /> : <Power size={14} />} {c.enabled ? "Disable" : "Enable"}
          </button>
        </div>
      </div>
      <ChecksList v={c.validation} />
      {open && (
        <div className="mt-3 grid grid-cols-2 gap-3">
          <ActorField value={actor} onChange={setActor} needs="platform-engineer" disabled={!!busy} />
          <ReasonField value={reason} onChange={setReason} disabled={!!busy} placeholder="why this connection changes" />
        </div>
      )}
      {err && <ErrorBox e={err} className="mt-3" />}
    </li>
  );
}

function ChecksList({ v }: { v: Validation | null }) {
  if (!v) return null;
  return (
    <ul className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1 text-[12px]">
      {v.checks.map((x) => (
        <li key={x.id} className="flex items-start gap-1.5">
          {x.ok ? (
            <CircleCheck size={13} className="mt-[2px] flex-none text-accent" />
          ) : x.severity === "error" ? (
            <CircleX size={13} className="mt-[2px] flex-none text-crit" />
          ) : x.severity === "warning" ? (
            <TriangleAlert size={13} className="mt-[2px] flex-none text-warn" />
          ) : (
            <Info size={13} className="mt-[2px] flex-none text-ink-3" />
          )}
          <span className="min-w-0">
            <span className="mono font-medium text-ink-2">{x.id}</span> <span className="text-ink-3">{x.detail}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/* ---------------------------------------------------------------- connect form */

function ConnectForm({ providers, onSaved }: { providers: ProviderInfo[]; onSaved: () => Promise<void> }) {
  const local = providers.find((p) => p.kind === "local");
  const github = providers.find((p) => p.kind === "github");
  const [provider, setProvider] = useState<"local" | "github">("local");
  const [repositoryId, setRepositoryId] = useState("local/demo-mesh-mesh");
  const [locator, setLocator] = useState("");
  const [branch, setBranch] = useState("main");
  // Every folder demo-mesh-sync manages (demo-mesh/runtime/PROTOCOL.md), as scripts/check-gitops-loop.ts sends them:
  // with only two, an EnvoyFilter or ConfigMap fix would not route through a PR.
  const [paths, setPaths] = useState("destinationrules, virtualservices, envoyfilters, configmaps");
  const [controller, setController] = useState("demo-mesh-sync");
  const [authKind, setAuthKind] = useState<"none" | "token_ref">("none");
  const [authRef, setAuthRef] = useState("GITOPS_GITHUB_TOKEN");
  const [mergeMode, setMergeMode] = useState<"platform" | "forge_human">("platform");
  const [requiredChecks, setRequiredChecks] = useState("");
  const [enable, setEnable] = useState(true);
  const [allowMerge, setAllowMerge] = useState(true);
  const [actor, setActor] = useState("platform-demo");
  const [reason, setReason] = useState("");
  const [validation, setValidation] = useState<Validation | null>(null);
  const [busy, setBusy] = useState<"validate" | "save" | null>(null);
  const [err, setErr] = useState<ApiErrorView | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    if (!locator && local?.root) setLocator(`${local.root.replace(/[\\/]+$/, "")}/mesh.git`);
  }, [local?.root, locator]);
  useEffect(() => {
    if (provider === "github") {
      setAuthKind("token_ref");
      setMergeMode("forge_human");
      if (repositoryId.startsWith("local/")) setRepositoryId("");
      if (locator.includes("/") && locator.includes(".git")) setLocator("");
    } else {
      setAuthKind("none");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider]);

  const body = () => ({
    provider,
    repository_id: repositoryId.trim(),
    locator: locator.trim(),
    target_branch: branch.trim(),
    managed_paths: paths
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    controller: controller.trim(),
    auth: authKind === "token_ref" ? { kind: "token_ref", ref: `env:${authRef.trim().replace(/^env:/, "")}` } : { kind: "none" },
  });

  const validate = async () => {
    setBusy("validate");
    setErr(null);
    setSaved(null);
    const r = await callApi("POST", "/api/gitops/connections/validate", body());
    setBusy(null);
    if (r.ok) setValidation(r.json?.validation ?? r.json);
    else setErr(apiError(r));
  };
  const save = async () => {
    if (!reason.trim()) {
      setErr({ head: "422 FIELD_REQUIRED", message: "A reason is required", detail: "Connecting a repository is audited with its reason" });
      return;
    }
    setBusy("save");
    setErr(null);
    setSaved(null);
    const r = await callApi("POST", "/api/gitops/connections", {
      ...body(),
      merge_mode: mergeMode,
      required_checks: requiredChecks
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
      enabled: enable,
      ...(mergeMode === "platform" ? { allow_platform_merge: allowMerge } : {}),
      actor,
      reason: reason.trim(),
    });
    setBusy(null);
    if (r.ok) {
      setSaved(`${r.json?.connection?.id ?? "connection"} saved${r.json?.connection?.enabled ? " and enabled" : ""}`);
      setValidation(r.json?.connection?.validation ?? null);
      setReason("");
      await onSaved();
    } else {
      setErr(apiError(r));
      if (r.json?.validation) setValidation(r.json.validation);
    }
  };

  const perms = MIN_PERMISSIONS[provider];
  return (
    <section className="card overflow-hidden">
      <div className="border-b border-line bg-surface-2 px-5 py-3.5">
        <div className="eyebrow flex items-center gap-2">
          <Plug size={13} /> Connect a repository
        </div>
        <div className="mt-1 text-[13px] text-ink-2">Validate first: nothing is saved until you press Save, and an invalid connection is never enabled.</div>
      </div>
      <div className="grid grid-cols-[1fr_300px] gap-6 px-5 py-4">
        <div className="flex flex-col gap-3">
          <div className="flex gap-2" role="radiogroup" aria-label="Provider">
            {(["local", "github"] as const).map((k) => {
              const p = providers.find((x) => x.kind === k);
              return (
                <button
                  key={k}
                  role="radio"
                  aria-checked={provider === k}
                  className={`btn ${provider === k ? "btn-primary" : "btn-outline"}`}
                  disabled={p ? !p.available : false}
                  title={p && !p.available ? p.reason ?? "not available on this platform" : undefined}
                  onClick={() => setProvider(k)}
                >
                  {k === "local" ? "Local bare repository" : "GitHub"}
                  {p && !p.available ? " (unavailable)" : ""}
                </button>
              );
            })}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Repository id" hint="Must equal the repository the controller reports and the revisions name.">
              {(id) => <input id={id} className={`${fieldCls} mono`} value={repositoryId} onChange={(e) => setRepositoryId(e.target.value)} />}
            </Field>
            <Field label={provider === "local" ? "Bare repository path" : "owner/name"} hint={provider === "local" ? `Under ${local?.root ?? "GITOPS_LOCAL_ROOT"}` : "Exactly one repository"}>
              {(id) => <input id={id} className={`${fieldCls} mono`} value={locator} onChange={(e) => setLocator(e.target.value)} />}
            </Field>
            <Field label="Target branch">{(id) => <input id={id} className={`${fieldCls} mono`} value={branch} onChange={(e) => setBranch(e.target.value)} />}</Field>
            <Field label="Controller" hint="The GitOps controller expected to report sync.">
              {(id) => <input id={id} className={`${fieldCls} mono`} value={controller} onChange={(e) => setController(e.target.value)} />}
            </Field>
            <Field label="Managed paths" hint="Comma-separated, relative to the repository root. PRs touch only these.">
              {(id) => <input id={id} className={`${fieldCls} mono`} value={paths} onChange={(e) => setPaths(e.target.value)} />}
            </Field>
            <Field label="Credentials" hint={authKind === "token_ref" ? "The NAME of an environment variable on the platform host. Never paste the token." : "No credentials: local file access only."}>
              {(id) => (
                <div className="flex gap-2">
                  <select id={id} className={`${fieldCls} w-[130px]`} value={authKind} onChange={(e) => setAuthKind(e.target.value as "none" | "token_ref")}>
                    <option value="none">none</option>
                    <option value="token_ref">env var</option>
                  </select>
                  {authKind === "token_ref" && <input aria-label="Environment variable name" className={`${fieldCls} mono`} value={authRef} onChange={(e) => setAuthRef(e.target.value)} />}
                </div>
              )}
            </Field>
            <Field label="Merge" hint={mergeMode === "platform" ? "The platform merges after a human approves the exact head." : "A human merges on the forge; the platform records who."}>
              {(id) => (
                <select id={id} className={fieldCls} value={mergeMode} onChange={(e) => setMergeMode(e.target.value as "platform" | "forge_human")}>
                  <option value="platform">platform (after human approval)</option>
                  <option value="forge_human">human on the forge</option>
                </select>
              )}
            </Field>
            <Field label="Required checks" hint="Empty: every reported check must pass. No check at all is never green.">
              {(id) => <input id={id} className={`${fieldCls} mono`} value={requiredChecks} onChange={(e) => setRequiredChecks(e.target.value)} placeholder="validate-mesh" />}
            </Field>
          </div>
          <div className="flex flex-wrap gap-5 text-[12.5px] text-ink-2">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={enable} onChange={(e) => setEnable(e.target.checked)} /> Enable after saving
            </label>
            {mergeMode === "platform" && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={allowMerge} onChange={(e) => setAllowMerge(e.target.checked)} /> Allow the platform to merge (after a human approval)
              </label>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <ActorField value={actor} onChange={setActor} needs="platform-engineer" disabled={!!busy} />
            <ReasonField value={reason} onChange={setReason} disabled={!!busy} placeholder="e.g. demo-mesh GitOps mode: fix mesh config through PRs" />
          </div>
          <div className="flex gap-2">
            <button className="btn btn-outline" disabled={!!busy} onClick={() => void validate()}>
              {busy === "validate" ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />} Validate
            </button>
            <button className="btn btn-primary" disabled={!!busy} onClick={() => void save()}>
              {busy === "save" ? <Loader2 size={14} className="animate-spin" /> : <Plug size={14} />} Save connection
            </button>
          </div>
          {saved && (
            <div className="text-[12.5px] text-accent-ink" role="status">
              <CircleCheck size={13} className="mr-1 inline" /> {saved}
            </div>
          )}
          {err && <ErrorBox e={err} />}
          {validation && (
            <div className="rounded-xl bg-surface-2 px-4 py-3 ring-1 ring-line">
              <div className={`text-[12.5px] font-semibold ${validation.ok ? "text-accent-ink" : "text-crit-ink"}`}>
                {validation.ok ? "Validation passed" : "Validation failed"}
                {validation.headSha && <span className="font-normal text-ink-3"> · head {validation.headSha.slice(0, 10)}</span>}
              </div>
              <ChecksList v={validation} />
            </div>
          )}
        </div>
        <aside className="flex flex-col gap-3">
          <div className="rounded-xl bg-surface-2 px-4 py-3 ring-1 ring-line">
            <div className="label">Minimum permissions</div>
            <ul className="mt-2 flex flex-col gap-1.5 text-[12px] leading-snug">
              {perms.map((p) => (
                <li key={p.what}>
                  <b className="font-semibold text-ink">{p.what}</b> <span className="text-ink-3">— {p.why}</span>
                </li>
              ))}
            </ul>
          </div>
          {provider === "github" && (
            <div className="rounded-xl bg-surface-2 px-4 py-3 text-[12px] leading-snug text-ink-3 ring-1 ring-line">
              {github?.available ? (
                github.appFlow ? (
                  <>A GitHub App (recommended) gets exactly these permissions on one repository. The App flow needs OPS_SECRET_KEY on the platform; use an env-var token otherwise.</>
                ) : (
                  <>GitHub App flow is off (OPS_SECRET_KEY unset): use a fine-grained token for one repository, stored in an environment variable on the platform host.</>
                )
              ) : (
                <>GitHub is disabled on this platform (set GITOPS_GITHUB_ENABLED=1).</>
              )}
            </div>
          )}
          <div className="rounded-xl bg-surface-2 px-4 py-3 text-[12px] leading-snug text-ink-3 ring-1 ring-line">
            The platform writes only <span className="mono">ops/…</span> branches, never the target branch directly, and never the live system for a GitOps-owned object.
          </div>
        </aside>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- controllers */

function ControllersTable({ controllers }: { controllers: ControllerView[] }) {
  return (
    <section className="card overflow-hidden">
      <div className="border-b border-line bg-surface-2 px-5 py-3.5">
        <div className="eyebrow">GitOps controllers</div>
        <div className="mt-1 text-[13px] text-ink-2">What each controller last reported (POST /api/gitops/controllers/status). A sync is confirmed only from these reports.</div>
      </div>
      {controllers.length === 0 ? (
        <div className="px-5 py-6 text-[13px] text-ink-3">
          No controller has reported yet. Start demo-mesh in GitOps mode: <span className="mono">pnpm mesh --gitops demo-mesh/.gitops/mesh.git --self-heal</span>
        </div>
      ) : (
        <table className="w-full text-left text-[12.5px]">
          <thead className="text-[11px] uppercase tracking-wide text-ink-4">
            <tr className="border-b border-line">
              <th className="px-5 py-2 font-semibold">Controller</th>
              <th className="px-3 py-2 font-semibold">Repository · branch</th>
              <th className="px-3 py-2 font-semibold">Revision</th>
              <th className="px-3 py-2 font-semibold">Self-heal</th>
              <th className="px-3 py-2 font-semibold">Window</th>
              <th className="px-3 py-2 font-semibold">Health</th>
              <th className="px-5 py-2 font-semibold">Reported</th>
            </tr>
          </thead>
          <tbody>
            {controllers.map((c) => (
              <tr key={`${c.controller}:${c.repositoryId}:${c.branch}`} className="border-b border-line last:border-0">
                <td className="px-5 py-2 font-medium text-ink">
                  {c.controller} <span className="text-ink-4">({c.kind}, every {c.reconcileIntervalSeconds} s)</span>
                </td>
                <td className="px-3 py-2 text-ink-2">
                  {c.repositoryId} · <span className="mono">{c.branch}</span>
                </td>
                <td className="mono px-3 py-2 text-ink-2">{c.revision ? c.revision.slice(0, 10) : "—"}</td>
                <td className="px-3 py-2">{c.selfHeal ? "on" : "off"}</td>
                <td className="px-3 py-2">{c.syncWindow ? (c.syncWindow.open ? "open" : `closed${c.syncWindow.reason ? `: ${c.syncWindow.reason}` : ""}`) : "—"}</td>
                {(() => {
                  // A stale controller's last "healthy" says nothing about now: show unknown, with what it last said.
                  const now = c.healthNow ?? (c.stale ? "unknown" : c.health);
                  const cls = now === "healthy" ? "text-accent-ink" : now === "unknown" ? "text-warn-ink" : "text-crit-ink";
                  return (
                    <td className={`px-3 py-2 ${cls}`} title={now === "unknown" ? `No report for ${ago(c.reportedAtMs)}; last reported ${c.health}` : undefined}>
                      {now}
                      {now === "unknown" && <span className="text-ink-4"> (last: {c.health})</span>}
                      {c.drift.length ? ` · ${c.drift.length} drift` : ""}
                    </td>
                  );
                })()}
                <td className={`px-5 py-2 ${c.stale ? "text-crit-ink" : "text-ink-3"}`}>
                  {ago(c.reportedAtMs)}
                  {c.stale ? " (stale)" : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
