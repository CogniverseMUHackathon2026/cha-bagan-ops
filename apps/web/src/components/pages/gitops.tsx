"use client";

// GitOps console views. Every button calls the real /api/gitops endpoint named in its handler and shows the server's
// answer (or its error, word for word). Nothing here invents a result: empty lists say they are empty, a simulated
// controller says SIMULATED, an unmeasured symptom says "not measured".

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, Check, ChevronRight, File, FileCode2, Folder, GitPullRequest, Loader2, RefreshCw, Search, X } from "lucide-react";
import { apiError, type ApiResult } from "../api-result";
import { PrincipalBadge } from "./frame";
import { Sha, Tone, ValueChange } from "./badges";

/* eslint-disable @typescript-eslint/no-explicit-any */

// ------------------------------------------------------------------------------------------------------------
// plumbing
// ------------------------------------------------------------------------------------------------------------

async function call(method: string, url: string, body?: unknown): Promise<ApiResult> {
  try {
    const r = await fetch(url, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
    const json = await r.json().catch(() => null);
    return { status: r.status, ok: r.ok, json };
  } catch (e) {
    return { status: 0, ok: false, json: { error: "NETWORK", message: "The server could not be reached", detail: String((e as Error).message) } };
  }
}

function useApi<T = any>(url: string | null) {
  // Results are keyed by url + reload tick: "loading" is simply "no result for the current key yet".
  const [tick, setTick] = useState(0);
  const key = url ? `${url}#${tick}` : null;
  const [res, setRes] = useState<{ key: string; data: T | null; error: ApiResult | null } | null>(null);
  useEffect(() => {
    if (!url || !key) return;
    let live = true;
    void call("GET", url).then((r) => {
      if (live) setRes({ key, data: r.ok ? (r.json as T) : null, error: r.ok ? null : r });
    });
    return () => {
      live = false;
    };
  }, [url, key]);
  const current = res && res.key === key ? res : null;
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { loading: !!key && !current, data: current?.data ?? null, error: current?.error ?? null, reload };
}

/** A button that performs one API call; shows busy state and the server's error under it. */
function ActionButton({ label, onRun, kind = "outline", disabled, title, icon }: { label: string; onRun: () => Promise<ApiResult | void>; kind?: "primary" | "outline" | "ghost" | "danger"; disabled?: boolean; title?: string; icon?: React.ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiResult | null>(null);
  const cls = kind === "primary" ? "btn btn-primary" : kind === "ghost" ? "btn btn-ghost" : kind === "danger" ? "btn btn-outline !text-crit-ink" : "btn btn-outline";
  return (
    <span className="inline-flex flex-col items-start">
      <button
        className={`${cls} disabled:cursor-not-allowed disabled:opacity-50`}
        disabled={busy || disabled}
        title={title}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          const r = await onRun();
          setBusy(false);
          if (r && !r.ok) setErr(r);
        }}
      >
        {busy ? <Loader2 size={14} className="animate-spin" /> : icon}
        {label}
      </button>
      {err && <ErrorLine r={err} />}
    </span>
  );
}

function ErrorLine({ r }: { r: ApiResult }) {
  const e = apiError(r);
  return (
    <div className="mt-1.5 max-w-[520px] text-[12px] leading-snug text-crit-ink" role="alert">
      <span className="mono font-semibold">{e.head}</span> — {e.message}
      {e.detail && <div className="text-ink-3">{e.detail}</div>}
    </div>
  );
}

function ErrorBox({ r, onRetry }: { r: ApiResult; onRetry?: () => void }) {
  const e = apiError(r);
  return (
    <div className="card mt-6 flex items-start gap-3 p-5" role="alert">
      <span className="grid h-9 w-9 flex-none place-items-center rounded-xl bg-crit-soft text-crit-ink">
        <AlertTriangle size={16} />
      </span>
      <div className="min-w-0">
        <div className="mono text-[12px] font-semibold text-crit-ink">{e.head}</div>
        <div className="mt-0.5 text-[14px] font-semibold text-ink">{e.message}</div>
        {e.detail && <p className="mt-1 text-[13px] text-ink-2">{e.detail}</p>}
        {onRetry && (
          <button className="btn btn-outline mt-3" onClick={onRetry}>
            <RefreshCw size={13} /> Retry
          </button>
        )}
      </div>
    </div>
  );
}

function Loading({ label = "Loading" }: { label?: string }) {
  return (
    <div className="mt-6 flex items-center gap-2 text-[13px] text-ink-3" aria-busy="true">
      <Loader2 size={14} className="animate-spin" /> {label}…
    </div>
  );
}

function Empty({ title, children, href, cta }: { title: string; children?: React.ReactNode; href?: string; cta?: string }) {
  return (
    <div className="card mt-6 px-6 py-10 text-center">
      <div className="text-[14px] font-semibold text-ink">{title}</div>
      {children && <p className="mx-auto mt-1.5 max-w-[520px] text-[13px] text-ink-3">{children}</p>}
      {href && (
        <Link href={href} className="btn btn-outline mt-4">
          {cta ?? "Open"} <ChevronRight size={14} />
        </Link>
      )}
    </div>
  );
}

const ago = (ms: number | null | undefined) => {
  if (!ms) return "—";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
};

const SEV_TONE: Record<string, "crit" | "warn" | "info" | "mute" | "ok"> = { critical: "crit", high: "crit", medium: "warn", low: "info", info: "mute" };
const STATE_TONE: Record<string, "crit" | "warn" | "info" | "mute" | "ok"> = {
  pr_open: "info",
  changes_requested: "warn",
  approved: "info",
  ci_passed: "info",
  merged: "info",
  synced: "ok",
  verified: "ok",
  safety_refused: "crit",
  rejected: "mute",
  ci_failed: "crit",
  sync_failed: "crit",
  not_recovered: "crit",
  escalated: "warn",
  closed: "mute",
};
const STATUS_TONE: Record<string, "crit" | "warn" | "info" | "mute" | "ok"> = { ATTRIBUTED: "info", UNATTRIBUTED: "warn", INSUFFICIENT_EVIDENCE: "warn", NO_FAILURE: "ok" };

function useQueryState(key: string): [string | null, (v: string | null) => void] {
  const sp = useSearchParams();
  const router = useRouter();
  const path = usePathname();
  const value = sp.get(key);
  const set = useCallback(
    (v: string | null) => {
      const q = new URLSearchParams(sp.toString());
      if (v === null || v === "") q.delete(key);
      else q.set(key, v);
      router.replace(`${path}${q.toString() ? `?${q}` : ""}`);
    },
    [sp, router, path, key],
  );
  return [value, set];
}

/** Repository selector bound to ?repo= (every view that works on one repository uses it). */
function RepoPicker({ onRepos }: { onRepos?: (repos: any[]) => void }) {
  const [repo, setRepo] = useQueryState("repo");
  const { data, loading, error, reload } = useApi<{ repositories: any[] }>("/api/gitops/repositories");
  useEffect(() => {
    if (data && onRepos) onRepos(data.repositories);
    if (data && !repo && data.repositories[0]) setRepo(data.repositories[0].id);
  }, [data, repo, setRepo, onRepos]);
  if (loading) return <Loading label="Loading repositories" />;
  if (error) return <ErrorBox r={error} onRetry={reload} />;
  if (!data?.repositories.length) return <Empty title="No repository connected yet" href="/gitops/connect" cta="Connect a repository">Connect GitHub or a local repository first.</Empty>;
  return (
    <label className="mt-6 flex items-center gap-2 text-[13px] text-ink-2">
      Repository
      <select className="h-8 rounded-lg border border-line bg-surface px-2 text-[13px] text-ink" value={repo ?? ""} onChange={(e) => setRepo(e.target.value)}>
        {data.repositories.map((r) => (
          <option key={r.id} value={r.id}>
            {r.fullName} ({r.provider}) · {r.branch}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Scenario runs (replays or live) a repository's history can be correlated with. */
function RunPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { data, loading, error } = useApi<{ runs: any[] }>("/api/scenarios");
  if (loading) return <span className="text-[12.5px] text-ink-3">loading runs…</span>;
  if (error) return <ErrorLine r={error} />;
  return (
    <select className="h-8 max-w-[360px] rounded-lg border border-line bg-surface px-2 text-[13px] text-ink" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">— no incident run —</option>
      {(data?.runs ?? []).map((r) => (
        <option key={r.id} value={r.id}>
          {r.scenarioId} · {r.title?.slice(0, 50)} · {r.id.slice(-12)}
        </option>
      ))}
    </select>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Overview
// ------------------------------------------------------------------------------------------------------------

export function GitOpsOverview() {
  const { data, loading, error, reload } = useApi<any>("/api/gitops/overview");
  if (loading) return <Loading />;
  if (error) return <ErrorBox r={error} onRetry={reload} />;
  if (!data) return null;
  const sev = data.findingsBySeverity as Record<string, number>;
  return (
    <>
      <div className="mt-8 grid grid-cols-4 gap-4">
        <Stat label="Connections" value={data.connections.length} sub={data.connections.map((c: any) => `${c.provider}:${c.accountLogin} (${c.access})`).join(", ") || "none"} href="/gitops/connect" />
        <Stat label="Repositories" value={data.repositories.length} sub={`${data.repositories.filter((r: any) => r.lastScan).length} scanned`} href="/gitops/repositories" />
        <Stat label="Open remediation PRs" value={data.openRemediations} sub={Object.entries(data.remediations).map(([k, v]) => `${k} ${v}`).join(" · ") || "none"} href="/gitops/pull-requests" />
        <Stat label="Awaiting your approval" value={data.awaitingMyApproval} sub="admins only" href="/gitops/pull-requests?tab=approvals" />
      </div>
      <div className="mt-4 grid grid-cols-3 gap-4">
        <div className="card p-5">
          <div className="label">Findings (latest scans)</div>
          <div className="mt-3 flex flex-wrap gap-2">
            {Object.keys(sev).length === 0 ? <span className="text-[13px] text-ink-3">No scan results yet</span> : ["critical", "high", "medium", "low", "info"].filter((k) => sev[k]).map((k) => <Tone key={k} tone={SEV_TONE[k]}>{`${k} ${sev[k]}`}</Tone>)}
          </div>
        </div>
        <div className="card p-5">
          <div className="label">Recommendations</div>
          <div className="mt-3 flex flex-wrap gap-2">
            {Object.keys(data.recommendations).length === 0 ? <span className="text-[13px] text-ink-3">None generated yet</span> : Object.entries(data.recommendations).map(([k, v]) => <Tone key={k} tone={STATUS_TONE[k] ?? "mute"}>{`${k} ${v}`}</Tone>)}
          </div>
        </div>
        <div className="card p-5">
          <div className="label">Providers & controller</div>
          <ul className="mt-2 space-y-1 text-[12.5px] text-ink-2">
            <li>GitHub OAuth: {data.providers.github.oauth ? <Tone tone="ok">configured</Tone> : <Tone tone="mute">not configured</Tone>} · token: <Tone tone="ok">available</Tone></li>
            <li>Local repositories: {data.providers.local ? <Tone tone="ok">enabled</Tone> : <Tone tone="mute">disabled</Tone>}</li>
            <li>GitLab: <Tone tone="mute">NOT IMPLEMENTED</Tone></li>
            <li>GitOps sync: {data.sync.simulated ? <Tone tone="warn">SIMULATED controller</Tone> : <Tone tone="ok">Argo CD</Tone>}</li>
          </ul>
        </div>
      </div>
      <div className="card mt-4">
        <div className="card-hd">
          <div className="card-title">Recent activity</div>
        </div>
        {data.recentEvents.length === 0 ? (
          <p className="px-5 pb-5 text-[13px] text-ink-3">Nothing has happened yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {data.recentEvents.map((e: any) => (
              <li key={e.id} className="flex items-center gap-3 px-5 py-2 text-[12.5px]">
                <span className="mono w-[120px] text-ink-3">{ago(e.atMs)}</span>
                <span className="mono font-semibold text-ink">{e.type}</span>
                <span className="text-ink-3">by {e.actor}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function Stat({ label, value, sub, href }: { label: string; value: number; sub: string; href: string }) {
  return (
    <Link href={href} className="card block p-5 transition-shadow hover:shadow-md">
      <div className="label">{label}</div>
      <div className="mt-1.5 text-[26px] font-semibold tracking-[-0.03em] text-ink">{value}</div>
      <div className="mt-1 truncate text-[12px] text-ink-3" title={sub}>
        {sub}
      </div>
    </Link>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Connect
// ------------------------------------------------------------------------------------------------------------

export function ConnectView() {
  const sp = useSearchParams();
  const { data, loading, error, reload } = useApi<any>("/api/gitops/connections");
  const [token, setToken] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const flash = sp.get("connected") ? `Connected ${sp.get("connected")}.` : null;
  const oauthErr = sp.get("error");
  if (loading) return <Loading />;
  if (error) return <ErrorBox r={error} onRetry={reload} />;
  const p = data.providers;
  return (
    <>
      {flash && <div className="card mt-6 p-4 text-[13px] text-ink"><Check size={14} className="mr-1 inline text-accent-ink" />{flash}</div>}
      {oauthErr && <div className="card mt-6 p-4 text-[13px] text-crit-ink" role="alert">GitHub connection failed: <span className="mono">{oauthErr}</span>. No credential was stored.</div>}
      <div className="mt-8 grid grid-cols-3 gap-4">
        <div className="card p-5">
          <div className="card-title">GitHub (OAuth)</div>
          <p className="mt-1 text-[12.5px] text-ink-3">Read access to repositories you choose. The token is encrypted on the server and never sent to the browser.</p>
          {p.githubOAuth ? (
            // A full-page navigation on purpose: the API answers with a redirect to GitHub (not a client-side route).
            // eslint-disable-next-line @next/next/no-html-link-for-pages
            <a className="btn btn-primary mt-4" href="/api/gitops/connect/github">
              Connect with GitHub
            </a>
          ) : (
            <p className="mt-4 text-[12.5px] text-warn-ink">Not configured on this server: set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and GITOPS_ENCRYPTION_KEY (see docs/gitops.md).</p>
          )}
        </div>
        <div className="card p-5">
          <div className="card-title">GitHub (fine-grained token)</div>
          <p className="mt-1 text-[12.5px] text-ink-3">Repository access: Contents read + Metadata read. Add Contents write + Pull requests write only to open fix PRs.</p>
          <input type="password" autoComplete="off" className="mt-3 h-8 w-full rounded-lg border border-line bg-surface px-2 text-[13px]" placeholder="github_pat_…" value={token} onChange={(e) => setToken(e.target.value)} />
          <div className="mt-3">
            <ActionButton
              label="Connect token"
              kind="primary"
              disabled={token.length < 20}
              onRun={async () => {
                const r = await call("POST", "/api/gitops/connections", { provider: "github", token });
                if (r.ok) {
                  setToken("");
                  setMsg(`Connected ${r.json.connection.accountLogin}`);
                  reload();
                }
                return r;
              }}
            />
          </div>
        </div>
        <div className="card p-5">
          <div className="card-title">Local repositories</div>
          <p className="mt-1 text-[12.5px] text-ink-3">Bare Git repositories under GITOPS_LOCAL_ROOT (e.g. the scenario demo repos from scripts/gitops/make-demo-repo.ts). Real Git; no forge.</p>
          {p.local ? (
            <div className="mt-4">
              <ActionButton
                label="Connect local"
                onRun={async () => {
                  const r = await call("POST", "/api/gitops/connections", { provider: "local" });
                  if (r.ok) reload();
                  return r;
                }}
              />
            </div>
          ) : (
            <p className="mt-4 text-[12.5px] text-warn-ink">Disabled: set GITOPS_LOCAL_ROOT.</p>
          )}
          <p className="mt-4 text-[12px] text-ink-4">GitLab: not implemented.</p>
        </div>
      </div>
      {msg && <p className="mt-3 text-[13px] text-accent-ink">{msg}</p>}
      <h2 className="mt-10 text-[15px] font-semibold text-ink">Your connections</h2>
      {data.connections.length === 0 ? (
        <Empty title="No connections yet">Use one of the options above.</Empty>
      ) : (
        <div className="mt-3 flex flex-col gap-3">
          {data.connections.map((c: any) => (
            <ConnectionCard key={c.id} c={c} onChange={reload} />
          ))}
        </div>
      )}
    </>
  );
}

function ConnectionCard({ c, onChange }: { c: any; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [pg, setPg] = useState(1);
  const remote = useApi<any>(open ? `/api/gitops/connections/${c.id}/remote-repositories?page=${pg}&per_page=30` : null);
  const [added, setAdded] = useState<Record<string, boolean>>({});
  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="mono text-[13px] font-semibold text-ink">
          {c.provider}:{c.accountLogin}
        </span>
        <Tone tone={c.status === "active" ? "ok" : "crit"}>{c.status}</Tone>
        <Tone tone={c.access === "write" ? "warn" : "info"}>{c.access === "write" ? "read + write (PRs)" : "read-only"}</Tone>
        {c.lastError && <span className="text-[12px] text-crit-ink">{c.lastError}</span>}
        <span className="ml-auto flex flex-wrap gap-2">
          <ActionButton label={open ? "Hide repositories" : "Choose repositories"} kind="ghost" onRun={async () => setOpen((o) => !o)} />
          {c.access === "read" ? (
            <ActionButton label="Grant write (for fix PRs)" onRun={async () => { const r = await call("PATCH", `/api/gitops/connections/${c.id}`, { access: "write" }); if (r.ok) onChange(); return r; }} />
          ) : (
            <ActionButton label="Drop to read-only" onRun={async () => { const r = await call("PATCH", `/api/gitops/connections/${c.id}`, { access: "read" }); if (r.ok) onChange(); return r; }} />
          )}
          <ActionButton label="Disconnect" kind="danger" onRun={async () => { if (!confirm("Disconnect and delete the stored credential?")) return; const r = await call("DELETE", `/api/gitops/connections/${c.id}`); if (r.ok) onChange(); return r; }} />
        </span>
      </div>
      {open && (
        <div className="mt-3 border-t border-line pt-3">
          {remote.loading && <Loading label="Asking the Git host" />}
          {remote.error && <ErrorBox r={remote.error} onRetry={remote.reload} />}
          {remote.data && remote.data.items.length === 0 && <p className="text-[13px] text-ink-3">This credential can see no repositories.</p>}
          {remote.data && (
            <ul className="divide-y divide-line">
              {remote.data.items.map((r: any) => (
                <li key={r.fullName} className="flex items-center gap-3 py-1.5 text-[13px]">
                  <span className="mono text-ink">{r.fullName}</span>
                  <span className="text-ink-3">{r.defaultBranch}</span>
                  {r.private && <Tone tone="mute">private</Tone>}
                  <span className="ml-auto">
                    {added[r.fullName] ? (
                      <Tone tone="ok">added</Tone>
                    ) : (
                      <ActionButton label="Add" onRun={async () => { const x = await call("POST", "/api/gitops/repositories", { connectionId: c.id, fullName: r.fullName }); if (x.ok) setAdded((a) => ({ ...a, [r.fullName]: true })); return x; }} />
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {remote.data && (
            <div className="mt-2 flex gap-2">
              <button className="btn btn-ghost" disabled={pg === 1} onClick={() => setPg((p) => p - 1)}>Previous</button>
              <button className="btn btn-ghost" disabled={!remote.data.hasMore} onClick={() => setPg((p) => p + 1)}>Next</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Repositories
// ------------------------------------------------------------------------------------------------------------

export function RepositoriesView() {
  const { data, loading, error, reload } = useApi<{ repositories: any[] }>("/api/gitops/repositories");
  if (loading) return <Loading />;
  if (error) return <ErrorBox r={error} onRetry={reload} />;
  if (!data?.repositories.length) return <Empty title="No repositories connected" href="/gitops/connect" cta="Connect a repository">Choose repositories from a connection to analyse them.</Empty>;
  return (
    <div className="mt-8 flex flex-col gap-3">
      {data.repositories.map((r) => (
        <RepoCard key={r.id} r={r} onChange={reload} />
      ))}
    </div>
  );
}

function RepoCard({ r, onChange }: { r: any; onChange: () => void }) {
  const br = useApi<any>(`/api/gitops/repositories/${r.id}/branches?per_page=100`);
  const scans = useApi<any>(`/api/gitops/repositories/${r.id}`);
  const last = scans.data?.scans?.[0];
  return (
    <div className="card p-5">
      <div className="flex flex-wrap items-center gap-3">
        <span className="mono text-[14px] font-semibold text-ink">{r.fullName}</span>
        <Tone tone="info">{r.provider}</Tone>
        {r.private && <Tone tone="mute">private</Tone>}
        <span className="text-[12px] text-ink-3">connected {ago(r.createdAtMs)}</span>
        <span className="ml-auto flex gap-2">
          <Link className="btn btn-ghost" href={`/gitops/explorer?repo=${r.id}`}>Explore</Link>
          <Link className="btn btn-ghost" href={`/gitops/analysis?repo=${r.id}`}>Analyse</Link>
          <ActionButton label="Remove" kind="danger" onRun={async () => { if (!confirm(`Remove ${r.fullName} from the platform? (Nothing is changed in Git.)`)) return; const x = await call("DELETE", `/api/gitops/repositories/${r.id}`); if (x.ok) onChange(); return x; }} />
        </span>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-4 text-[12.5px]">
        <div>
          <div className="label">Branch analysed</div>
          {br.error ? (
            <ErrorLine r={br.error} />
          ) : (
            <select
              className="mt-1 h-8 rounded-lg border border-line bg-surface px-2 text-[13px]"
              value={r.branch}
              onChange={async (e) => {
                const x = await call("PATCH", `/api/gitops/repositories/${r.id}`, { branch: e.target.value });
                if (x.ok) onChange();
                else alert(apiError(x).message);
              }}
            >
              {(br.data?.items ?? [{ name: r.branch }]).map((b: any) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                  {b.name === r.defaultBranch ? " (default)" : ""}
                </option>
              ))}
            </select>
          )}
        </div>
        <div>
          <div className="label">GitOps app roots</div>
          <div className="mono mt-1 text-ink-2">{r.settings.appRoots.length ? r.settings.appRoots.join(", ") : "not detected yet (scan)"}</div>
          <div className="mt-1 text-ink-3">Argo CD application: {r.settings.argoApplication ?? "—"}</div>
        </div>
        <div>
          <div className="label">Last scan</div>
          {last ? (
            <div className="mt-1 text-ink-2">
              <Tone tone={last.status === "done" ? "ok" : last.status === "failed" ? "crit" : "info"}>{last.status}</Tone> {ago(last.finishedAtMs ?? last.startedAtMs)}
              {last.commitSha && <> · <Sha sha={last.commitSha} /></>}
              {last.summary && <div className="text-ink-3">{last.summary.filesScanned} files · {Object.values(last.summary.bySeverity as Record<string, number>).reduce((a, b) => a + b, 0)} findings{last.summary.truncated ? " · truncated" : ""}</div>}
              {last.error && <div className="text-crit-ink">{last.error}</div>}
            </div>
          ) : (
            <div className="mt-1 text-ink-3">never</div>
          )}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Explorer
// ------------------------------------------------------------------------------------------------------------

export function ExplorerView() {
  const [repo] = useQueryState("repo");
  const [dir, setDir] = useQueryState("dir");
  const [file, setFile] = useQueryState("file");
  const [refQ, setRef] = useQueryState("ref");
  // The page number belongs to one listing (repo + ref + dir): another listing starts at page 1.
  const [pgState, setPgState] = useState<{ k: string; n: number }>({ k: "", n: 1 });
  const [q, setQ] = useState("");
  const [search, setSearch] = useState<string | null>(null);
  const repoInfo = useApi<any>(repo ? `/api/gitops/repositories/${repo}` : null);
  const branches = useApi<any>(repo ? `/api/gitops/repositories/${repo}/branches?per_page=100` : null);
  const ref = refQ ?? repoInfo.data?.repository?.branch ?? null;
  const listKey = `${repo}|${ref}|${dir ?? ""}`;
  const pg = pgState.k === listKey ? pgState.n : 1;
  const setPg = (f: (n: number) => number) => setPgState({ k: listKey, n: f(pg) });
  const tree = useApi<any>(repo && ref ? `/api/gitops/repositories/${repo}/tree?ref=${encodeURIComponent(ref)}&dir=${encodeURIComponent(dir ?? "")}&page=${pg}&per_page=100` : null);
  const found = useApi<any>(repo && ref && search ? `/api/gitops/repositories/${repo}/search?ref=${encodeURIComponent(ref)}&q=${encodeURIComponent(search)}` : null);
  const crumbs = (dir ?? "").split("/").filter(Boolean);
  return (
    <>
      <div className="flex flex-wrap items-end gap-4">
        <RepoPicker />
        {repo && (
          <label className="mt-6 flex items-center gap-2 text-[13px] text-ink-2">
            Branch
            <select className="h-8 rounded-lg border border-line bg-surface px-2 text-[13px]" value={ref ?? ""} onChange={(e) => setRef(e.target.value)}>
              {(branches.data?.items ?? (ref ? [{ name: ref }] : [])).map((b: any) => (
                <option key={b.name} value={b.name}>
                  {b.name} {b.sha ? `@${b.sha.slice(0, 7)}` : ""}
                </option>
              ))}
            </select>
          </label>
        )}
        {repo && (
          <form
            className="mt-6 flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              setSearch(q.trim().length >= 2 ? q.trim() : null);
            }}
          >
            <input className="h-8 w-[220px] rounded-lg border border-line bg-surface px-2 text-[13px]" placeholder="Search paths…" value={q} onChange={(e) => setQ(e.target.value)} />
            <button className="btn btn-outline" type="submit">
              <Search size={13} /> Search
            </button>
            {search && <button className="btn btn-ghost" type="button" onClick={() => { setSearch(null); setQ(""); }}>Clear</button>}
          </form>
        )}
      </div>
      {repo && (
        <div className="mt-5 grid grid-cols-[320px_minmax(0,1fr)] items-start gap-5">
          <div className="card overflow-hidden">
            {search ? (
              <>
                <div className="card-hd"><div className="card-title">Search “{search}”</div></div>
                {found.loading && <Loading />}
                {found.error && <ErrorBox r={found.error} />}
                {found.data && found.data.items.length === 0 && <p className="px-4 pb-4 text-[13px] text-ink-3">No path matches.</p>}
                <ul>
                  {found.data?.items.map((f: any) => (
                    <li key={f.path}>
                      <button className="flex w-full items-center gap-2 px-4 py-1.5 text-left text-[12.5px] hover:bg-surface-3" onClick={() => setFile(f.path)}>
                        <File size={13} className="text-ink-3" /> <span className="mono truncate">{f.path}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                {found.data?.truncated && <p className="px-4 py-2 text-[12px] text-ink-3">Showing the first {found.data.items.length} of {found.data.total}.</p>}
              </>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-1 border-b border-line px-3 py-2 text-[12.5px]">
                  <button className="mono text-accent-ink" onClick={() => setDir(null)}>/</button>
                  {crumbs.map((c, i) => (
                    <span key={i} className="flex items-center gap-1">
                      <ChevronRight size={12} className="text-ink-4" />
                      <button className="mono text-accent-ink" onClick={() => setDir(crumbs.slice(0, i + 1).join("/"))}>{c}</button>
                    </span>
                  ))}
                </div>
                {tree.loading && <Loading />}
                {tree.error && <ErrorBox r={tree.error} onRetry={tree.reload} />}
                {tree.data && tree.data.items.length === 0 && <p className="px-4 py-4 text-[13px] text-ink-3">Empty directory.</p>}
                <ul>
                  {dir && (
                    <li>
                      <button className="flex w-full items-center gap-2 px-4 py-1.5 text-left text-[12.5px] hover:bg-surface-3" onClick={() => setDir(crumbs.slice(0, -1).join("/") || null)}>
                        <ArrowLeft size={13} /> ..
                      </button>
                    </li>
                  )}
                  {tree.data?.items.map((e: any) => (
                    <li key={e.path}>
                      <button
                        data-on={file === e.path}
                        className="flex w-full items-center gap-2 px-4 py-1.5 text-left text-[12.5px] hover:bg-surface-3 data-[on=true]:bg-accent-soft"
                        onClick={() => (e.type === "dir" ? setDir(e.path) : setFile(e.path))}
                      >
                        {e.type === "dir" ? <Folder size={13} className="text-accent-ink" /> : /\.ya?ml$|\.json$/.test(e.name) ? <FileCode2 size={13} className="text-ink-3" /> : <File size={13} className="text-ink-3" />}
                        <span className="mono truncate">{e.name}</span>
                        {e.size !== null && e.type === "file" && <span className="ml-auto text-[11px] text-ink-4">{e.size} B</span>}
                      </button>
                    </li>
                  ))}
                </ul>
                {tree.data && (tree.data.hasMore || pg > 1) && (
                  <div className="flex gap-2 border-t border-line p-2">
                    <button className="btn btn-ghost" disabled={pg === 1} onClick={() => setPg((p) => p - 1)}>Previous</button>
                    <button className="btn btn-ghost" disabled={!tree.data.hasMore} onClick={() => setPg((p) => p + 1)}>Next</button>
                  </div>
                )}
              </>
            )}
          </div>
          <div className="min-w-0">{file ? <FilePane repo={repo} ref_={ref} path={file} /> : <Empty title="Select a file">Pick a file in the tree to see its content, objects and history.</Empty>}</div>
        </div>
      )}
    </>
  );
}

/** Minimal YAML highlighter (keys, comments, strings, numbers, booleans, document markers). Text only; no HTML from the file. */
function YamlLine({ text }: { text: string }) {
  const m = /^(\s*-?\s*)([^:#'"\s][^:#]*?|"[^"]*"|'[^']*')(:)(\s|$)(.*)$/.exec(text);
  const value = (v: string) => {
    const c = v.indexOf(" #");
    const body = c >= 0 ? v.slice(0, c) : v;
    const comment = c >= 0 ? v.slice(c) : "";
    const t = body.trim();
    const cls = /^(true|false|null|~)$/i.test(t) ? "text-violet" : /^-?\d+(\.\d+)?$/.test(t) ? "text-info-ink" : /^["']/.test(t) ? "text-accent-ink" : "text-ink";
    return (
      <>
        <span className={cls}>{body}</span>
        {comment && <span className="text-ink-4">{comment}</span>}
      </>
    );
  };
  if (/^\s*#/.test(text)) return <span className="text-ink-4">{text}</span>;
  if (/^(---|\.\.\.)\s*$/.test(text)) return <span className="text-warn-ink">{text}</span>;
  if (!m) return value(text);
  return (
    <>
      {m[1]}
      <span className="font-semibold text-ink-2">{m[2]}</span>
      {m[3]}
      {m[4]}
      {value(m[5])}
    </>
  );
}

function FilePane({ repo, ref_, path }: { repo: string; ref_: string | null; path: string }) {
  const f = useApi<any>(`/api/gitops/repositories/${repo}/file?path=${encodeURIComponent(path)}${ref_ ? `&ref=${encodeURIComponent(ref_)}` : ""}`);
  const hist = useApi<any>(`/api/gitops/repositories/${repo}/commits?path=${encodeURIComponent(path)}&per_page=15${ref_ ? `&ref=${encodeURIComponent(ref_)}` : ""}`);
  const [commit, setCommit] = useState<string | null>(null);
  if (f.loading) return <Loading label="Reading file" />;
  if (f.error) return <ErrorBox r={f.error} onRetry={f.reload} />;
  const v = f.data;
  const lines: string[] = v.text ? v.text.split(/\r?\n/) : [];
  return (
    <>
      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-2.5 text-[12.5px]">
          <span className="mono font-semibold text-ink">{v.path}</span>
          <span className="text-ink-3">{v.size} B · blob <span className="mono">{v.sha.slice(0, 7)}</span> · {v.ref}</span>
          {v.redacted && <Tone tone="warn">secrets redacted</Tone>}
          {v.truncated && <Tone tone="warn">over the preview limit</Tone>}
          {v.errors.length > 0 && <Tone tone="crit">{v.errors.length} parse error(s)</Tone>}
        </div>
        {v.objects.length > 0 && (
          <div className="flex flex-wrap gap-2 border-b border-line px-4 py-2 text-[12px]">
            {v.objects.map((o: any, i: number) => (
              <span key={i} className="mono rounded-md bg-surface-3 px-1.5 py-0.5 text-ink-2">
                {o.kind}/{o.name} <span className="text-ink-4">ns {o.namespace} · L{o.line}</span>
              </span>
            ))}
          </div>
        )}
        {v.errors.length > 0 && (
          <ul className="border-b border-line bg-crit-soft px-4 py-2 text-[12px] text-crit-ink">
            {v.errors.map((e: any, i: number) => (
              <li key={i}>L{e.line}: {e.message}</li>
            ))}
          </ul>
        )}
        {v.text === null ? (
          <p className="p-4 text-[13px] text-ink-3">{v.truncated ? "This file is larger than the preview limit (256 KB)." : "Binary file: no preview."}</p>
        ) : (
          <pre className="mono max-h-[560px] overflow-auto bg-sunken py-2 text-[12px] leading-[1.55]">
            {lines.map((l, i) => (
              <div key={i} className="flex">
                <span className="w-12 flex-none select-none pr-3 text-right text-ink-4">{i + 1}</span>
                <span className="whitespace-pre">{v.language === "yaml" ? <YamlLine text={l} /> : l}</span>
              </div>
            ))}
          </pre>
        )}
      </div>
      <div className="card mt-4">
        <div className="card-hd"><div className="card-title">File history</div></div>
        {hist.loading && <Loading />}
        {hist.error && <ErrorBox r={hist.error} />}
        {hist.data && hist.data.items.length === 0 && <p className="px-5 pb-4 text-[13px] text-ink-3">No commits touch this file on this ref.</p>}
        <ul className="divide-y divide-line">
          {hist.data?.items.map((c: any) => (
            <li key={c.sha}>
              <button className="flex w-full items-center gap-3 px-5 py-2 text-left text-[12.5px] hover:bg-surface-3" onClick={() => setCommit(commit === c.sha ? null : c.sha)}>
                <Sha sha={c.sha} />
                <span className="truncate text-ink">{c.message.split("\n")[0]}</span>
                <span className="ml-auto flex-none text-ink-3">{c.author.email || c.author.name} · {ago(c.committedAtMs)}</span>
              </button>
              {commit === c.sha && <CommitDetail repo={repo} sha={c.sha} />}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

function CommitDetail({ repo, sha }: { repo: string; sha: string }) {
  const d = useApi<any>(`/api/gitops/repositories/${repo}/commits/${sha}`);
  if (d.loading) return <div className="px-5 pb-3"><Loading /></div>;
  if (d.error) return <div className="px-5 pb-3"><ErrorBox r={d.error} /></div>;
  const v = d.data;
  return (
    <div className="border-t border-line bg-surface-2 px-5 py-3 text-[12.5px]">
      <div className="text-ink-2">
        Author <span className="mono">{v.commit.author.email}</span> · committer <span className="mono">{v.commit.committer.email}</span>
        {v.pullRequest && <> · PR #{v.pullRequest.number} merged by <span className="mono">{v.pullRequest.mergedBy ?? "?"}</span></>}
      </div>
      <pre className="mono mt-2 whitespace-pre-wrap text-ink-3">{v.commit.message}</pre>
      {v.fieldChanges.length > 0 && (
        <table className="mt-2 w-full text-[12px]">
          <tbody>
            {v.fieldChanges.map((f: any) => (
              <tr key={f.id} className="border-t border-line">
                <td className="mono py-1 pr-2">{f.objectKind}/{f.objectName}</td>
                <td className="mono py-1 pr-2 text-ink-3">{f.field}</td>
                <td className="py-1"><ValueChange from={f.before ?? "∅"} to={f.after ?? "∅"} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {v.diffs.map((x: any) => (
        <div key={x.path} className="mt-3">
          <div className="mono text-[12px] font-semibold text-ink">{x.path} <span className="font-normal text-ink-3">{x.status}</span></div>
          {x.diff ? <DiffBlock text={x.diff} /> : <p className="text-ink-3">{x.note}</p>}
        </div>
      ))}
    </div>
  );
}

function DiffBlock({ text }: { text: string }) {
  return (
    <pre className="mono mt-1 max-h-[360px] overflow-auto rounded-lg bg-sunken p-2 text-[11.5px] leading-[1.5]">
      {text.split("\n").map((l, i) => (
        <div key={i} className={l.startsWith("+") && !l.startsWith("+++") ? "bg-accent-soft text-accent-ink" : l.startsWith("-") && !l.startsWith("---") ? "bg-crit-soft text-crit-ink" : l.startsWith("@@") ? "text-info-ink" : "text-ink-2"}>
          {l || " "}
        </div>
      ))}
    </pre>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Configuration analysis
// ------------------------------------------------------------------------------------------------------------

export function AnalysisView() {
  const [repo] = useQueryState("repo");
  const [run, setRun] = useState("");
  const [sev, setSev] = useState("");
  const [cat, setCat] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const info = useApi<any>(repo ? `/api/gitops/repositories/${repo}` : null);
  const scanId = info.data?.repository?.lastScanId ?? null;
  const result = useApi<any>(scanId ? `/api/gitops/scans/${scanId}?${new URLSearchParams({ ...(sev ? { severity: sev } : {}), ...(cat ? { category: cat } : {}) })}` : null);
  const cats = useMemo(() => [...new Set((result.data?.findings ?? []).map((f: any) => f.category))] as string[], [result.data]);
  return (
    <>
      <div className="flex flex-wrap items-end gap-4">
        <RepoPicker />
        {repo && (
          <div className="mt-6 flex flex-wrap items-center gap-2 text-[13px] text-ink-2">
            Correlate with run <RunPicker value={run} onChange={setRun} />
            <ActionButton
              label="Run scan"
              kind="primary"
              onRun={async () => {
                const r = await call("POST", `/api/gitops/repositories/${repo}/scan`, run ? { runId: run } : {});
                if (r.ok) {
                  info.reload();
                  result.reload();
                }
                return r;
              }}
            />
          </div>
        )}
      </div>
      {repo && info.loading && <Loading />}
      {info.error && <ErrorBox r={info.error} onRetry={info.reload} />}
      {repo && info.data && !scanId && <Empty title="Not scanned yet">Run a scan to parse every manifest on the branch and check it (Kubernetes, Istio, Helm, Kustomize, GitOps, secrets).</Empty>}
      {result.loading && <Loading label="Loading findings" />}
      {result.error && <ErrorBox r={result.error} onRetry={result.reload} />}
      {result.data && (
        <>
          <div className="card mt-6 p-5 text-[12.5px]">
            <div className="flex flex-wrap items-center gap-3">
              <Tone tone={result.data.scan.status === "done" ? "ok" : "crit"}>{result.data.scan.status}</Tone>
              <span className="text-ink-2">
                {result.data.scan.branch} {result.data.scan.commitSha && <Sha sha={result.data.scan.commitSha} />} · {ago(result.data.scan.finishedAtMs)} · {result.data.scan.summary?.filesScanned ?? 0} files · {result.data.scan.summary?.objects ?? 0} objects · {result.data.scan.summary?.durationMs ?? 0} ms
              </span>
              {result.data.scan.summary?.truncated && <Tone tone="warn">truncated (limits)</Tone>}
            </div>
            {result.data.scan.summary?.notJudged?.length > 0 && (
              <ul className="mt-2 list-disc pl-5 text-ink-3">
                {result.data.scan.summary.notJudged.map((n: string, i: number) => <li key={i}>Not judged: {n}</li>)}
              </ul>
            )}
            {result.data.scan.summary?.skipped?.length > 0 && <div className="mt-2 text-ink-3">Skipped: {result.data.scan.summary.skipped.map((s: any) => `${s.path} (${s.reason})`).join("; ")}</div>}
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2 text-[12.5px]">
            Filter
            <select className="h-8 rounded-lg border border-line bg-surface px-2" value={sev} onChange={(e) => setSev(e.target.value)}>
              <option value="">all severities</option>
              {["critical", "high", "medium", "low", "info"].map((s) => <option key={s}>{s}</option>)}
            </select>
            <select className="h-8 rounded-lg border border-line bg-surface px-2" value={cat} onChange={(e) => setCat(e.target.value)}>
              <option value="">all categories</option>
              {cats.map((s) => <option key={s}>{s}</option>)}
            </select>
            <span className="text-ink-3">{result.data.findings.length} finding(s)</span>
          </div>
          {result.data.findings.length === 0 ? (
            <Empty title="No findings">No rule found a problem{sev || cat ? " matching this filter" : ""}. This is not proof the configuration is right: see “Not judged” above.</Empty>
          ) : (
            <div className="card mt-3 divide-y divide-line">
              {result.data.findings.map((f: any) => (
                <div key={f.id}>
                  <button className="flex w-full items-center gap-3 px-5 py-2.5 text-left text-[12.5px] hover:bg-surface-3" onClick={() => setOpen(open === f.id ? null : f.id)}>
                    <Tone tone={SEV_TONE[f.severity]}>{f.severity}</Tone>
                    <span className="mono text-ink-3">{f.rule}</span>
                    <span className="truncate text-ink">{f.objectKind ? `${f.objectKind}/${f.objectName}` : ""} {f.field}</span>
                    <span className="mono ml-auto flex-none text-ink-3">{f.path}:{f.line}</span>
                  </button>
                  {open === f.id && (
                    <div className="bg-surface-2 px-5 py-3 text-[12.5px] leading-relaxed text-ink-2">
                      <p>{f.explanation}</p>
                      <div className="mt-2 grid grid-cols-2 gap-3">
                        <div>
                          <div className="label">Current</div>
                          <div className="mono">{f.currentValue ?? "—"}</div>
                        </div>
                        <div>
                          <div className="label">Suggested</div>
                          <div className="mono">{f.suggestedValue ?? "none (no evidence-backed value)"}</div>
                        </div>
                      </div>
                      <p className="mt-2"><span className="font-semibold">Fix:</span> {f.suggestedFix}</p>
                      <p className="mt-1"><span className="font-semibold">Risk:</span> {f.risk} · <span className="font-semibold">Confidence:</span> {f.confidence}{f.uncertainty ? ` — ${f.uncertainty}` : ""}</p>
                      {f.evidence.length > 0 && (
                        <ul className="mt-2 list-disc pl-5">
                          {f.evidence.map((e: any, i: number) => (
                            <li key={i}><span className="mono">{e.kind}:{e.ref}</span> — {e.detail}</li>
                          ))}
                        </ul>
                      )}
                      <Link className="btn btn-ghost mt-2" href={`/gitops/explorer?repo=${repo}&file=${encodeURIComponent(f.path)}`}>Open file</Link>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Change history
// ------------------------------------------------------------------------------------------------------------

export function ChangeHistoryView() {
  const [repo] = useQueryState("repo");
  const h = useApi<any>(repo ? `/api/gitops/repositories/${repo}/history?max_commits=100` : null);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <>
      <RepoPicker />
      {h.loading && <Loading label="Reading Git history" />}
      {h.error && <ErrorBox r={h.error} onRetry={h.reload} />}
      {h.data && h.data.changes.length === 0 && <Empty title="No field changes in the history read">No commit changed a manifest field in the last 100 commits of this branch.</Empty>}
      {h.data && h.data.changes.length > 0 && (
        <>
          <p className="mt-4 text-[12.5px] text-ink-3">
            {h.data.changes.length} field change(s) in {h.data.commits.length} commit(s){h.data.truncated ? " (history truncated at the limit)" : ""}. Merge commits are not counted as authors: a change belongs to the commit that wrote it; the merger is shown separately.
          </p>
          <div className="card mt-3 divide-y divide-line">
            {h.data.changes.map((c: any) => (
              <div key={c.id}>
                <button className="flex w-full items-center gap-3 px-5 py-2 text-left text-[12.5px] hover:bg-surface-3" onClick={() => setOpen(open === c.commitSha + c.id ? null : c.commitSha + c.id)}>
                  <span className="mono w-[130px] flex-none text-ink-3">{ago(c.committedAtMs)}</span>
                  <Sha sha={c.commitSha} />
                  <span className="mono truncate text-ink">{c.objectKind}/{c.objectName}</span>
                  <span className="mono truncate text-ink-3">{c.field}</span>
                  <ValueChange from={c.before ?? "∅"} to={c.after ?? "∅"} />
                  <span className="ml-auto flex flex-none items-center gap-1.5">
                    <PrincipalBadge kind={c.authorKind} />
                    <span className="mono text-ink-2">{c.author}</span>
                    {c.mergedBy && <span className="text-ink-3">· merged by <span className="mono">{c.mergedBy}</span></span>}
                    {c.trailers?.Emergency && <Tone tone="warn">emergency</Tone>}
                  </span>
                </button>
                {open === c.commitSha + c.id && <CommitDetail repo={repo!} sha={c.commitSha} />}
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Recommendations
// ------------------------------------------------------------------------------------------------------------

export function RecommendationsView() {
  const [repo] = useQueryState("repo");
  const [sel, setSel] = useQueryState("rec");
  const [run, setRun] = useState("");
  const list = useApi<any>("/api/gitops/recommendations");
  return (
    <>
      <div className="flex flex-wrap items-end gap-4">
        <RepoPicker />
        {repo && (
          <div className="mt-6 flex flex-wrap items-center gap-2 text-[13px] text-ink-2">
            Incident run <RunPicker value={run} onChange={setRun} />
            <ActionButton
              label="Analyse incident against this repository"
              kind="primary"
              disabled={!run}
              title={run ? undefined : "Pick an incident run first"}
              onRun={async () => {
                const r = await call("POST", `/api/gitops/repositories/${repo}/analyze`, { runId: run });
                if (r.ok) {
                  list.reload();
                  setSel(r.json.recommendation.id);
                }
                return r;
              }}
            />
          </div>
        )}
      </div>
      <div className="mt-6 grid grid-cols-[340px_minmax(0,1fr)] items-start gap-5">
        <div className="card overflow-hidden">
          <div className="card-hd"><div className="card-title">Recommendations</div></div>
          {list.loading && <div className="px-4"><Loading /></div>}
          {list.error && <ErrorBox r={list.error} onRetry={list.reload} />}
          {list.data && list.data.recommendations.length === 0 && <p className="px-4 pb-4 text-[13px] text-ink-3">None yet. Pick a repository and an incident run, then analyse.</p>}
          <ul className="divide-y divide-line">
            {list.data?.recommendations.map((r: any) => (
              <li key={r.id}>
                <button data-on={sel === r.id} className="w-full px-4 py-2.5 text-left text-[12.5px] hover:bg-surface-3 data-[on=true]:bg-accent-soft" onClick={() => setSel(r.id)}>
                  <div className="flex items-center gap-2">
                    <Tone tone={STATUS_TONE[r.data.status] ?? "mute"}>{r.data.status}</Tone>
                    <span className="text-ink-3">{r.decision}</span>
                    {r.validation.length > 0 && <Tone tone="crit">invalid</Tone>}
                  </div>
                  <div className="mt-1 line-clamp-2 text-ink">{r.data.summary}</div>
                  <div className="mt-0.5 text-[11.5px] text-ink-4">{r.incidentId} · {ago(r.createdAtMs)}</div>
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="min-w-0">{sel ? <RecommendationDetail id={sel} onChange={list.reload} /> : <Empty title="Select a recommendation" />}</div>
      </div>
    </>
  );
}

function RecommendationDetail({ id, onChange }: { id: string; onChange: () => void }) {
  const d = useApi<any>(`/api/gitops/recommendations/${id}`);
  const [reason, setReason] = useState("");
  const router = useRouter();
  if (d.loading) return <Loading />;
  if (d.error) return <ErrorBox r={d.error} onRetry={d.reload} />;
  const { recommendation: rec, analysis, remediations } = d.data;
  const r = rec.data;
  const att = analysis?.result?.attribution;
  const decide = async (decision: string) => {
    const x = await call("POST", `/api/gitops/recommendations/${id}/decision`, { decision, reason });
    if (x.ok) {
      d.reload();
      onChange();
    }
    return x;
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="card p-5">
        <div className="flex flex-wrap items-center gap-2">
          <Tone tone={STATUS_TONE[r.status] ?? "mute"}>{r.status}</Tone>
          <span className="text-[12.5px] text-ink-3">confidence {r.confidence} · decision {rec.decision}{rec.decidedBy ? ` by ${rec.decidedBy}` : ""}</span>
          <span className="ml-auto text-[12px] text-ink-4">telemetry: {analysis?.result?.telemetrySource ?? "?"}</span>
        </div>
        <h3 className="mt-2 text-[16px] font-semibold text-ink">{r.summary}</h3>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-2">{r.explanation}</p>
        {r.uncertainty && <p className="mt-2 text-[12.5px] text-warn-ink">Uncertainty: {r.uncertainty}</p>}
        <div className="mt-3 grid grid-cols-3 gap-3 text-[12.5px]">
          <div><div className="label">Failing service (symptom)</div><div className="mono">{r.failingService ?? "—"}</div></div>
          <div><div className="label">Faulty dependency / cause object</div><div className="mono">{r.affectedService ?? "—"}</div></div>
          <div><div className="label">Change</div><div className="mono">{r.commitSha ? <Sha sha={r.commitSha} /> : "—"} {r.path ?? ""}</div></div>
        </div>
        {r.untrustedInputFlags.length > 0 && (
          <div className="mt-3 rounded-lg bg-warn-soft p-3 text-[12px] text-warn-ink">
            Untrusted input ignored: {r.untrustedInputFlags.join(" · ")}
          </div>
        )}
        {rec.validation.length > 0 && (
          <div className="mt-3 rounded-lg bg-crit-soft p-3 text-[12px] text-crit-ink">
            Rejected by validation: {rec.validation.map((v: any) => `${v.guard}: ${v.message}`).join(" · ")}
          </div>
        )}
      </div>

      {r.remediation.patch.length > 0 && (
        <div className="card p-5">
          <div className="card-title">Suggested diff ({r.remediation.kind})</div>
          <p className="mt-1 text-[12.5px] text-ink-3">{r.remediation.description}</p>
          <table className="mt-3 w-full text-[12.5px]">
            <thead>
              <tr className="text-left text-ink-3"><th className="py-1">File</th><th>Object</th><th>Field</th><th>Change</th><th>Value from</th></tr>
            </thead>
            <tbody>
              {r.remediation.patch.map((p: any, i: number) => (
                <tr key={i} className="border-t border-line">
                  <td className="mono py-1.5 pr-2">{p.path}</td>
                  <td className="mono pr-2">{p.objectKind}/{p.objectName}</td>
                  <td className="mono pr-2 text-ink-3">{p.field}</td>
                  <td><ValueChange from={p.from} to={p.to} /></td>
                  <td className="mono text-ink-3">{p.basis.kind} <Sha sha={p.basis.commitSha} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <DiffBlock text={r.remediation.patch.map((p: any) => `@@ ${p.path} · ${p.objectKind}/${p.objectName}\n-  ${p.field.split(".").at(-1)}: ${p.from}\n+  ${p.field.split(".").at(-1)}: ${p.to}`).join("\n")} />
          <p className="mt-2 text-[12px] text-ink-3">Rollback: {r.rollback}</p>
          {r.approval.autoRevertBlocked && <p className="mt-1 text-[12px] text-warn-ink">Never automatic: {r.approval.autoRevertBlocked}</p>}
          <p className="mt-1 text-[12px] text-ink-3">Merging needs approval by {r.approval.role} (an admin).</p>
        </div>
      )}

      {att && (
        <div className="card p-5 text-[12.5px]">
          <div className="card-title">Evidence</div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {r.evidenceIds.length === 0 ? <span className="text-ink-3">none</span> : r.evidenceIds.map((e: string) => <span key={e} className="mono rounded bg-surface-3 px-1.5 py-0.5">{e}</span>)}
          </div>
          {att.discriminators?.length > 0 && (
            <ul className="mt-3 list-disc pl-5 text-ink-2">
              {att.discriminators.map((x: any, i: number) => <li key={i}><span className="font-semibold">{x.name}</span>: {String(x.observed)} → {x.implies}</li>)}
            </ul>
          )}
          {r.ruledOut?.length > 0 && <p className="mt-3 text-ink-2"><span className="font-semibold">Ruled out:</span> {r.ruledOut.map((x: any) => (typeof x === "string" ? x : `${x.id ?? x.revisionId ?? ""} ${x.reason ?? ""}`)).join(" · ")}</p>}
          {r.missingEvidence?.length > 0 && <p className="mt-2 text-warn-ink"><span className="font-semibold">Missing evidence:</span> {r.missingEvidence.join(" · ")}</p>}
          {att.sourcesSearched?.length > 0 && (
            <p className="mt-2 text-ink-3">Sources searched: {att.sourcesSearched.map((s: any) => `${s.name} (${s.reachable ? `${s.returned} rows` : "UNREACHABLE"})`).join(", ")}</p>
          )}
        </div>
      )}

      <div className="card p-5">
        <div className="card-title">Decision</div>
        <textarea className="mt-2 h-16 w-full rounded-lg border border-line bg-surface p-2 text-[13px]" placeholder="Reason (kept in the audit trail)" value={reason} onChange={(e) => setReason(e.target.value)} />
        <div className="mt-2 flex flex-wrap gap-2">
          <ActionButton label="Accept" kind="primary" disabled={rec.decision === "accepted"} onRun={() => decide("accepted")} icon={<Check size={13} />} />
          <ActionButton label="Request changes" onRun={() => decide("changes_requested")} />
          <ActionButton label="Reject" kind="danger" onRun={() => decide("rejected")} icon={<X size={13} />} />
          {rec.decision === "accepted" && r.remediation.patch.length > 0 && (
            <ActionButton
              label="Create fix branch + pull request"
              kind="primary"
              icon={<GitPullRequest size={13} />}
              onRun={async () => {
                const x = await call("POST", `/api/gitops/recommendations/${id}/pull-request`, { idempotencyKey: `ui:${id}` });
                if (x.ok) router.push(`/gitops/pull-requests?pr=${x.json.remediation.id}`);
                return x;
              }}
            />
          )}
        </div>
        {remediations.length > 0 && (
          <div className="mt-3 text-[12.5px] text-ink-2">
            Pull requests:{" "}
            {remediations.map((m: any) => (
              <Link key={m.id} href={`/gitops/pull-requests?pr=${m.id}`} className="mr-2 text-accent-ink underline">
                {m.data.prNumber ? `#${m.data.prNumber}` : m.id} ({m.state})
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Pull requests, approval center, sync status
// ------------------------------------------------------------------------------------------------------------

export function PullRequestsView({ isAdmin }: { isAdmin: boolean }) {
  const [tab, setTab] = useQueryState("tab");
  const [sel, setSel] = useQueryState("pr");
  const mine = useApi<any>(tab === "approvals" ? null : "/api/gitops/pull-requests");
  const queue = useApi<any>(tab === "approvals" && isAdmin ? "/api/gitops/approvals" : null);
  const items: any[] = tab === "approvals" ? (queue.data?.awaiting ?? []) : (mine.data?.pullRequests ?? []);
  const st = tab === "approvals" ? queue : mine;
  return (
    <>
      <div className="mt-6 flex gap-2">
        <button className={`btn ${tab !== "approvals" ? "btn-primary" : "btn-outline"}`} onClick={() => setTab(null)}>My remediation PRs</button>
        <button className={`btn ${tab === "approvals" ? "btn-primary" : "btn-outline"}`} onClick={() => setTab("approvals")}>Approval center {isAdmin ? "" : "(admins)"}</button>
      </div>
      {tab === "approvals" && !isAdmin ? (
        <Empty title="Admins only">Approving, rejecting or requesting changes on a remediation PR needs the admin role. You can open PRs and merge approved ones.</Empty>
      ) : (
        <div className="mt-4 grid grid-cols-[340px_minmax(0,1fr)] items-start gap-5">
          <div className="card overflow-hidden">
            {st.loading && <div className="px-4"><Loading /></div>}
            {st.error && <ErrorBox r={st.error} onRetry={st.reload} />}
            {!st.loading && !st.error && items.length === 0 && <p className="p-4 text-[13px] text-ink-3">{tab === "approvals" ? "Nothing is waiting for approval." : "No remediation PRs yet. Accept a recommendation and create its PR."}</p>}
            <ul className="divide-y divide-line">
              {items.map((m) => (
                <li key={m.id}>
                  <button data-on={sel === m.id} className="w-full px-4 py-2.5 text-left text-[12.5px] hover:bg-surface-3 data-[on=true]:bg-accent-soft" onClick={() => setSel(m.id)}>
                    <div className="flex items-center gap-2">
                      <Tone tone={STATE_TONE[m.state] ?? "mute"}>{m.state}</Tone>
                      <span className="mono text-ink-3">{m.data.prNumber ? `#${m.data.prNumber}` : "no PR"}</span>
                    </div>
                    <div className="mono mt-1 truncate text-ink">{m.data.repository}</div>
                    <div className="mt-0.5 text-[11.5px] text-ink-4">{m.incidentId} · {ago(m.createdAtMs)}</div>
                  </button>
                </li>
              ))}
            </ul>
          </div>
          <div className="min-w-0">{sel ? <RemediationDetail id={sel} isAdmin={isAdmin} asApprover={tab === "approvals"} onChange={st.reload} /> : <Empty title="Select a pull request" />}</div>
        </div>
      )}
    </>
  );
}

function RemediationDetail({ id, isAdmin, asApprover, onChange }: { id: string; isAdmin: boolean; asApprover: boolean; onChange: () => void }) {
  const d = useApi<any>(asApprover ? `/api/gitops/approvals/${id}` : `/api/gitops/pull-requests/${id}`);
  const [reason, setReason] = useState("");
  if (d.loading) return <Loading />;
  if (d.error) return <ErrorBox r={d.error} onRetry={d.reload} />;
  const { remediation: m, recommendation: rec, approvals, events, canDecide } = d.data;
  const v = m.data;
  const act = (path: string, body?: unknown) => async () => {
    const x = await call("POST", `/api/gitops/pull-requests/${id}/${path}`, body ?? {});
    if (x.ok) {
      d.reload();
      onChange();
    }
    return x;
  };
  const decide = (decision: string) => act("decision", { decision, reason, digest: v.argsDigest });
  const mine = !asApprover;
  return (
    <div className="flex flex-col gap-4">
      <div className="card p-5">
        <div className="flex flex-wrap items-center gap-2">
          <Tone tone={STATE_TONE[m.state] ?? "mute"}>{m.state}</Tone>
          {v.prUrl && (v.prUrl.startsWith("http") ? <a className="text-[13px] text-accent-ink underline" href={v.prUrl} target="_blank" rel="noreferrer">PR #{v.prNumber}</a> : <span className="mono text-[13px]">{v.prUrl}</span>)}
          <span className="mono text-[12px] text-ink-3">{v.branch ?? "—"} → {v.baseBranch}</span>
          <span className="ml-auto mono text-[11.5px] text-ink-4" title="digest of the exact patch the approval covers">digest {v.argsDigest.slice(0, 12)}</span>
        </div>
        {rec && <h3 className="mt-2 text-[15px] font-semibold text-ink">{rec.data.summary}</h3>}
        {v.stopReason && <p className="mt-2 rounded-lg bg-warn-soft p-2.5 text-[12.5px] text-warn-ink">Stopped: {v.stopReason}</p>}
        <table className="mt-3 w-full text-[12.5px]">
          <tbody>
            {v.patch.map((p: any, i: number) => (
              <tr key={i} className="border-t border-line">
                <td className="mono py-1.5 pr-2">{p.path}</td>
                <td className="mono pr-2">{p.objectKind}/{p.objectName}</td>
                <td className="mono pr-2 text-ink-3">{p.field}</td>
                <td><ValueChange from={p.from} to={p.to} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card p-5">
        <div className="card-title">Actions</div>
        <div className="mt-3 flex flex-wrap gap-2">
          {canDecide && isAdmin && (
            <div className="w-full">
              <textarea className="h-16 w-full rounded-lg border border-line bg-surface p-2 text-[13px]" placeholder="Reason for your decision (required, audited)" value={reason} onChange={(e) => setReason(e.target.value)} />
              <div className="mt-2 flex flex-wrap gap-2">
                {m.state === "pr_open" && <ActionButton label="Approve" kind="primary" disabled={!reason.trim()} onRun={decide("approve")} icon={<Check size={13} />} />}
                <ActionButton label="Request changes" disabled={!reason.trim()} onRun={decide("request_changes")} />
                <ActionButton label="Reject" kind="danger" disabled={!reason.trim()} onRun={decide("reject")} icon={<X size={13} />} />
              </div>
            </div>
          )}
          {mine && ["pr_open", "approved"].includes(m.state) && <ActionButton label="Run CI checks" onRun={act("checks")} />}
          {mine && m.state === "ci_passed" && <ActionButton label="Merge (approved + CI green)" kind="primary" onRun={act("merge")} />}
          {mine && m.state === "merged" && <ActionButton label="Check GitOps sync" onRun={act("sync")} />}
          {mine && m.state === "synced" && <ActionButton label="Verify runtime" onRun={act("verify")} />}
          {mine && ["pr_open", "changes_requested", "approved", "ci_failed", "ci_passed"].includes(m.state) && (
            <ActionButton label="Close PR" kind="danger" onRun={async () => { const why = prompt("Why close this PR?"); if (!why) return; return act("close", { reason: why })(); }} />
          )}
          {mine && !["verified", "rejected", "escalated", "closed", "safety_refused"].includes(m.state) && (
            <ActionButton label="Escalate to a human owner" onRun={async () => { const why = prompt("Escalation reason"); if (!why) return; return act("escalate", { reason: why })(); }} />
          )}
          {m.state === "pr_open" && !isAdmin && <span className="text-[12.5px] text-ink-3">Waiting for an admin&apos;s approval.</span>}
        </div>
      </div>

      <div className="grid grid-cols-3 gap-4 text-[12.5px]">
        <div className="card p-4">
          <div className="label">CI</div>
          {!v.ci ? (
            <p className="mt-1 text-ink-3">not run</p>
          ) : (
            <>
              <Tone tone={v.ci.state === "success" ? "ok" : v.ci.state === "failure" ? "crit" : "info"}>{v.ci.state}</Tone>
              <ul className="mt-2 space-y-1">
                {v.ci.platform.map((c: any, i: number) => <li key={i} className={c.ok ? "text-ink-2" : "text-crit-ink"}>{c.ok ? "✓" : "✗"} {c.name}: {c.detail}</li>)}
                <li className="text-ink-3">host checks: {v.ci.host?.state ?? "—"} {v.ci.host?.checks?.map((c: any) => `${c.name}=${c.conclusion ?? c.status}`).join(", ")}</li>
              </ul>
            </>
          )}
        </div>
        <div className="card p-4">
          <div className="label">GitOps sync</div>
          {!v.sync ? (
            <p className="mt-1 text-ink-3">not checked</p>
          ) : (
            <>
              {v.sync.simulated && <Tone tone="warn">SIMULATED — not a real deployment</Tone>}
              <p className="mt-1 text-ink-2">{v.sync.application}: {v.sync.sync} / {v.sync.health} / {v.sync.operation}</p>
              <p className="text-ink-3">revision {v.sync.revision?.slice(0, 7) ?? "—"} · {ago(v.sync.checkedAtMs)}</p>
              {v.sync.message && <p className="text-ink-3">{v.sync.message}</p>}
            </>
          )}
        </div>
        <div className="card p-4">
          <div className="label">Verification</div>
          {!v.verification ? (
            <p className="mt-1 text-ink-3">not run</p>
          ) : (
            <>
              <p className="text-ink-2">Cause removed: {v.verification.causeRemoved === null ? "unknown" : v.verification.causeRemoved ? "yes" : "NO"}</p>
              <p className="text-ink-2">Symptom resolved: {v.verification.measured ? (v.verification.symptomResolved ? "yes" : "no") : <Tone tone="warn">not measured</Tone>}</p>
              <p className="mt-1 text-ink-3">{v.verification.reason}</p>
            </>
          )}
        </div>
      </div>

      {v.conflicts.length > 0 && (
        <div className="card p-4 text-[12.5px]">
          <div className="label">Conflicts</div>
          <ul className="mt-1 list-disc pl-5">
            {v.conflicts.map((c: any, i: number) => <li key={i} className={c.blocking ? "text-crit-ink" : "text-ink-2"}><span className="mono">{c.kind}</span>: {c.detail}</li>)}
          </ul>
        </div>
      )}

      {v.gate && (
        <details className="card p-4 text-[12.5px]">
          <summary className="cursor-pointer font-semibold text-ink">Safety chain: {v.gate.outcome} — {v.gate.summary.slice(0, 160)}</summary>
          <ul className="mt-2 space-y-1">
            {v.gate.trace.map((t: any) => <li key={t.guardId} className={t.outcome === "block" ? "text-crit-ink" : t.outcome === "hold" ? "text-warn-ink" : "text-ink-2"}>{t.order}. {t.guardName}: <span className="mono">{t.outcome}</span> — {t.reason}</li>)}
          </ul>
        </details>
      )}

      <div className="card p-4 text-[12.5px]">
        <div className="label">Saga steps</div>
        <ol className="mt-2 space-y-1">
          {v.steps.map((s: any, i: number) => (
            <li key={i} className={s.ok ? "text-ink-2" : "text-crit-ink"}>
              <span className="mono text-ink-4">{new Date(s.atMs).toISOString().slice(11, 19)}</span> {s.ok ? "✓" : "✗"} <span className="font-semibold">{s.step}</span> — {s.detail}
            </li>
          ))}
        </ol>
        {approvals.length > 0 && (
          <>
            <div className="label mt-3">Approvals</div>
            <ul className="mt-1">
              {approvals.map((a: any) => <li key={a.id} className="text-ink-2">{a.decision} by <span className="mono">{a.actorId}</span> ({a.actorRole} as {a.approverRole}) — {a.reason}</li>)}
            </ul>
          </>
        )}
        <div className="label mt-3">Audit</div>
        <ul className="mt-1">
          {events.map((e: any) => <li key={e.id} className="text-ink-3"><span className="mono">{ago(e.atMs)}</span> {e.type} by {e.actor}</li>)}
        </ul>
      </div>
    </div>
  );
}
