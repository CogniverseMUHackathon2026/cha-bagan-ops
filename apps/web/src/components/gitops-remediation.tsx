"use client";

// The GitOps remediation card on the incident page (ADR 0006): one card for the whole real-PR path — the PR and its
// diff, CI checks, the human merge approval (bound to the head SHA and diff digest), the merge, the controller's sync
// and the measured verification. The server decides every step; the card only shows it and asks.

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CircleCheck, CircleDashed, CircleX, GitBranch, GitMerge, GitPullRequestArrow, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import { ActorField, ErrorBox, ReasonField, actorForRole, apiError, callApi, type ApiErrorView } from "./incident-checkpoints";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Check {
  name: string;
  status: string;
  conclusion: string | null;
  source: string;
  summary?: string;
  detailsUrl?: string;
  headSha: string;
}
interface Change {
  field: string;
  from: string;
  to: string;
}
interface StepEvent {
  seq: number;
  at: string;
  from: string | null;
  to: string;
  trigger: string;
  actor: string;
  detail: string;
}
export interface RemediationView {
  id: string;
  state: string;
  strategy: string;
  compensates: string | null;
  causeCommit: string | null;
  baseSha: string;
  path: string;
  objectRef: string;
  changes: Change[];
  diffDigest: string;
  branch: string;
  title: string;
  pr: { number: number; url: string; branch: string; headSha: string; baseSha: string } | null;
  ci: { status: string; checks: Check[]; decidedAtMs?: number };
  approval: { decision: string; by: string; role: string; headSha: string; diffDigest: string; atMs: number; reason?: string } | null;
  merge: { sha: string; atMs: number; by: string | null; byKind: string | null } | null;
  sync: { controller: string; revision: string; syncedAtMs: number; confirmedAtMs: number; fields: { field: string; value: string }[] } | null;
  deadlines: { approvalBy?: number; ciBy?: number; syncWarnAt?: number; syncBy?: number };
  lastError: string | null;
  createdAtMs: number;
  stateSinceMs?: number;
  approverRole: string;
  terminal: boolean;
  connection: { id: string; provider: string; repositoryId: string; locator: string; targetBranch: string; controller: string; mergeMode: string } | null;
  controllerStatus: { revision: string | null; syncedAtMs: number | null; reportedAtMs: number; selfHeal: boolean; health: string; stale: boolean; syncWindow: { open: boolean; reason?: string } | null } | null;
  events: StepEvent[];
  commitAtMs?: number | null;
}

const short = (sha?: string | null) => (sha ? sha.slice(0, 10) : "—");
const time = (ms?: number | null) => (ms ? new Date(ms).toISOString().slice(11, 19) : "—");

const STATE_TEXT: Record<string, { text: string; tone: "ok" | "warn" | "crit" | "info" }> = {
  opening: { text: "opening the PR", tone: "info" },
  awaiting_approval_and_ci: { text: "awaiting merge approval and CI", tone: "warn" },
  merge_ready: { text: "approved, CI green: merging", tone: "info" },
  merging: { text: "merging", tone: "info" },
  awaiting_sync: { text: "merged, waiting for the controller to sync", tone: "info" },
  synced: { text: "synced; verifying on fresh telemetry", tone: "info" },
  verified: { text: "verified recovered", tone: "ok" },
  regressed: { text: "regressed after sync", tone: "crit" },
  verification_failed: { text: "verification failed", tone: "crit" },
  rejected: { text: "merge rejected", tone: "crit" },
  ci_failed: { text: "CI failed", tone: "crit" },
  conflict: { text: "merge conflict", tone: "crit" },
  merge_blocked: { text: "merge blocked by branch protection", tone: "crit" },
  closed_externally: { text: "PR closed outside the platform", tone: "crit" },
  approval_timeout: { text: "merge approval timed out (escalated)", tone: "crit" },
  sync_timeout: { text: "sync timed out (escalated)", tone: "crit" },
  cancelled: { text: "cancelled", tone: "crit" },
  open_failed: { text: "could not open the PR", tone: "crit" },
  compensating: { text: "compensating PR open", tone: "warn" },
  compensated: { text: "compensated", tone: "warn" },
  compensation_failed: { text: "compensation failed", tone: "crit" },
};

const TONE_CLS = { ok: "bg-accent-soft text-accent-ink", warn: "bg-warn-soft text-warn-ink", crit: "bg-crit-soft text-crit-ink", info: "bg-surface-3 text-ink-2" } as const;

/** Polls GET /api/incidents/{id}/gitops and renders one card per remediation PR (nothing when the incident has none). */
export function GitOpsRemediationCard({ incidentId }: { incidentId: string }) {
  const [items, setItems] = useState<RemediationView[] | null>(null);
  const [error, setError] = useState<ApiErrorView | null>(null);
  const load = useCallback(async () => {
    const r = await callApi("GET", `/api/incidents/${encodeURIComponent(incidentId)}/gitops`);
    if (r.ok) {
      setItems(r.json?.remediations ?? []);
      setError(null);
    } else if (r.status !== 404) setError(apiError(r));
  }, [incidentId]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);
  if (error && !items) return <ErrorBox e={error} />;
  if (!items?.length) return null;
  return (
    <div className="flex flex-col gap-4">
      {items.map((r) => (
        <RemediationCard key={r.id} incidentId={incidentId} r={r} onChanged={load} />
      ))}
    </div>
  );
}

function RemediationCard({ incidentId, r, onChanged }: { incidentId: string; r: RemediationView; onChanged: () => Promise<void> }) {
  const st = STATE_TEXT[r.state] ?? { text: r.state, tone: "info" as const };
  const awaiting = r.state === "awaiting_approval_and_ci" || r.state === "approval_timeout";
  const approvedForHead = !!r.approval && r.approval.decision === "approved" && r.approval.headSha === r.pr?.headSha;
  const lateErrors = ["sync_timeout", "approval_timeout", "regressed"].includes(r.state);
  const syncDelayed = r.state === "awaiting_sync" && r.deadlines.syncWarnAt && Date.now() > r.deadlines.syncWarnAt;
  return (
    <section className="card overflow-hidden" aria-label={`GitOps remediation ${r.id}`}>
      <div className="border-b border-line bg-surface-2 px-5 py-3.5">
        <div className="eyebrow flex items-center gap-2">
          <GitPullRequestArrow size={13} /> GitOps remediation · {r.id}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-[14px] font-semibold tracking-[-0.01em] text-ink">
          {r.pr ? (
            <span>
              PR #{r.pr.number} on <span className="mono text-[12.5px]">{r.branch}</span>
            </span>
          ) : (
            <span>Opening a PR on {r.branch}</span>
          )}
          <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${TONE_CLS[st.tone]}`}>{st.text}</span>
        </div>
        <div className="mt-1 text-[12px] text-ink-3">
          {r.connection ? (
            <>
              {r.connection.repositoryId} ({r.connection.provider}) → <span className="mono">{r.connection.targetBranch}</span>, synced by <b className="font-semibold">{r.connection.controller}</b>
            </>
          ) : (
            "connection unavailable"
          )}
          {r.strategy === "field_forward_fix" ? " · field-level forward-fix" : r.strategy === "compensating" ? ` · compensates ${r.compensates}` : " · revert of the causing change"}
        </div>
      </div>

      {(lateErrors || syncDelayed || r.lastError) && (
        <div className={`flex gap-2.5 border-b border-line px-5 py-3 text-[12.5px] leading-snug ${lateErrors ? "bg-crit-soft text-crit-ink" : "bg-warn-soft text-warn-ink"}`} role="status">
          <AlertTriangle size={15} className="mt-[1px] flex-none" />
          <span>
            {syncDelayed && !lateErrors
              ? `Sync delayed: merged ${short(r.merge?.sha)} at ${time(r.merge?.atMs)}, ${r.connection?.controller ?? "the controller"} has not reported it yet${r.controllerStatus?.syncWindow && !r.controllerStatus.syncWindow.open ? ` (sync window closed${r.controllerStatus.syncWindow.reason ? `: ${r.controllerStatus.syncWindow.reason}` : ""})` : ""}.`
              : r.lastError ?? st.text}
          </span>
        </div>
      )}

      {/* Diff: exactly the fields the PR changes */}
      <div className="border-b border-line px-5 py-3">
        <div className="label flex items-center gap-1.5">
          <GitBranch size={12} /> {r.path} · {r.objectRef} · base <span className="mono">{short(r.baseSha)}</span>
        </div>
        {/* Field paths are long and the card sits in a narrow column: wrap each line (aligned past its -/+ marker)
            rather than clip it; overflow-x stays as a fallback. */}
        <pre className="mono mt-2 overflow-x-auto whitespace-pre-wrap rounded-lg bg-surface-2 px-3 py-2 text-[11.5px] leading-relaxed ring-1 ring-line [overflow-wrap:anywhere]">
          {r.changes.map((c) => (
            <span key={c.field} className="block">
              <span className="flex text-crit-ink">
                <span className="w-[2ch] flex-none select-none">-</span>
                <span className="min-w-0">
                  {c.field}: {c.from}
                </span>
              </span>
              <span className="flex text-accent-ink">
                <span className="w-[2ch] flex-none select-none">+</span>
                <span className="min-w-0">
                  {c.field}: {c.to}
                </span>
              </span>
            </span>
          ))}
        </pre>
        <div className="mt-1 text-[11px] text-ink-4">
          diff digest <span className="mono">{r.diffDigest.slice(0, 16)}</span>
          {r.pr && (
            <>
              {" "}
              · head <span className="mono">{short(r.pr.headSha)}</span>
              {/^https?:/.test(r.pr.url) && (
                <>
                  {" · "}
                  <a className="link" href={r.pr.url} target="_blank" rel="noreferrer">
                    open on the forge
                  </a>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {/* CI checks */}
      <div className="border-b border-line px-5 py-3">
        <div className="label">CI · {r.ci.status}</div>
        {r.ci.checks.length ? (
          <ul className="mt-1.5 flex flex-col gap-1 text-[12.5px]">
            {r.ci.checks.map((c) => (
              <li key={`${c.name}:${c.headSha}`} className="flex items-start gap-2">
                <CheckIcon c={c} />
                <span className="min-w-0">
                  <span className="font-medium text-ink">{c.name}</span> <span className="text-ink-3">({c.source}, {c.conclusion ?? c.status})</span>
                  {c.summary && <span className="block truncate text-[11.5px] text-ink-4">{c.summary}</span>}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="mt-1 text-[12px] text-ink-3">{r.pr ? "No check reported yet. No CI is never treated as green." : "Checks start once the PR is open."}</div>
        )}
      </div>

      {/* Merge approval */}
      {awaiting && r.pr && <MergeDecision incidentId={incidentId} r={r} approvedForHead={approvedForHead} onChanged={onChanged} />}
      {!awaiting && r.approval && (
        <div className="border-b border-line px-5 py-3 text-[12.5px] text-ink-2">
          <ShieldCheck size={13} className="mr-1 inline text-accent" />
          Merge {r.approval.decision} by <b className="font-semibold">{r.approval.by}</b> ({r.approval.role}) for head <span className="mono">{short(r.approval.headSha)}</span> at {time(r.approval.atMs)}
        </div>
      )}

      <Timeline r={r} />
      {!r.terminal && r.state !== "synced" && <CancelRemediation incidentId={incidentId} r={r} onChanged={onChanged} />}
    </section>
  );
}

function CheckIcon({ c }: { c: Check }) {
  if (c.status !== "completed") return <Loader2 size={14} className="mt-[2px] flex-none animate-spin text-ink-3" />;
  if (c.conclusion === "success" || c.conclusion === "neutral" || c.conclusion === "skipped") return <CircleCheck size={14} className="mt-[2px] flex-none text-accent" />;
  return <CircleX size={14} className="mt-[2px] flex-none text-crit" />;
}

/** opened → CI → approved → merged → synced → verified, with commit, merge and sync times kept apart (errata 10). */
function Timeline({ r }: { r: RemediationView }) {
  const ev = (to: string) => r.events.find((e) => e.to === to);
  const ciDone = r.ci.status === "passed" || r.ci.status === "failed" || r.ci.status === "missing";
  const steps: { label: string; done: boolean; failed?: boolean; detail: string }[] = [
    { label: "PR opened", done: !!r.pr, failed: r.state === "open_failed", detail: r.pr ? `#${r.pr.number} at ${time(Date.parse(ev("awaiting_approval_and_ci")?.at ?? "") || r.createdAtMs)}` : "—" },
    { label: "CI", done: r.ci.status === "passed", failed: r.ci.status === "failed" || r.ci.status === "missing", detail: ciDone ? `${r.ci.status} at ${time(r.ci.decidedAtMs)}` : r.ci.status },
    { label: "Merge approved", done: !!r.approval && r.approval.decision === "approved", failed: r.approval?.decision === "rejected", detail: r.approval ? `${r.approval.by} at ${time(r.approval.atMs)}` : "a human with the approver role" },
    { label: "Merged", done: !!r.merge, failed: r.state === "conflict" || r.state === "merge_blocked", detail: r.merge ? `${short(r.merge.sha)} at ${time(r.merge.atMs)}${r.merge.by ? ` by ${r.merge.by}` : ""}` : "—" },
    {
      label: "Synced",
      done: !!r.sync,
      failed: r.state === "sync_timeout",
      detail: r.sync ? `${r.sync.controller} applied ${short(r.sync.revision)} at ${time(r.sync.syncedAtMs)} (confirmed ${time(r.sync.confirmedAtMs)})` : r.controllerStatus ? `controller at ${short(r.controllerStatus.revision)}${r.controllerStatus.stale ? " (stale)" : ""}` : "—",
    },
    { label: "Verified", done: r.state === "verified", failed: r.state === "verification_failed" || r.state === "regressed", detail: r.state === "verified" ? "recovered on fresh telemetry" : r.sync ? "measured from telemetry after the sync" : "after the sync" },
  ];
  return (
    <ol className="flex flex-col gap-1.5 px-5 py-3 text-[12.5px]" aria-label="Remediation steps">
      {steps.map((s) => (
        <li key={s.label} className="flex items-start gap-2">
          {s.failed ? <CircleX size={14} className="mt-[2px] flex-none text-crit" /> : s.done ? <CircleCheck size={14} className="mt-[2px] flex-none text-accent" /> : <CircleDashed size={14} className="mt-[2px] flex-none text-ink-4" />}
          <span className="min-w-0">
            <span className={`font-medium ${s.failed ? "text-crit-ink" : "text-ink"}`}>{s.label}</span> <span className="text-ink-3">· {s.detail}</span>
          </span>
        </li>
      ))}
      {r.events.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer text-[11.5px] text-ink-3">Transition log ({r.events.length})</summary>
          <ul className="mt-1 flex flex-col gap-0.5 text-[11.5px] text-ink-3">
            {r.events.map((e) => (
              <li key={e.seq}>
                <span className="mono">{e.at.slice(11, 19)}</span> {e.from ?? "∅"} → <b className="font-semibold text-ink-2">{e.to}</b> ({e.trigger}, {e.actor}): {e.detail}
              </li>
            ))}
          </ul>
        </details>
      )}
    </ol>
  );
}

function MergeDecision({ incidentId, r, approvedForHead, onChanged }: { incidentId: string; r: RemediationView; approvedForHead: boolean; onChanged: () => Promise<void> }) {
  const [actor, setActor] = useState(actorForRole(r.approverRole));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [err, setErr] = useState<ApiErrorView | null>(null);
  const decide = async (decision: "approve" | "reject") => {
    if (!reason.trim()) {
      setErr({ head: "422 FIELD_REQUIRED", message: "A reason is required", detail: "It is recorded with the merge decision" });
      return;
    }
    setBusy(decision);
    setErr(null);
    const res = await callApi("POST", `/api/incidents/${encodeURIComponent(incidentId)}/gitops/${encodeURIComponent(r.id)}/decision`, {
      decision,
      head_sha: r.pr!.headSha,
      actor,
      reason: reason.trim(),
    });
    setBusy(null);
    if (!res.ok) setErr(apiError(res));
    else setReason("");
    await onChanged();
  };
  return (
    <div className="flex flex-col gap-3 border-b border-line px-5 py-3">
      <div className="text-[12.5px] leading-snug text-ink-2">
        <b className="font-semibold text-ink">Merge approval</b> (second human decision): approves exactly head <span className="mono">{short(r.pr!.headSha)}</span> and this diff. A new push clears it.
        {approvedForHead && <span className="text-accent-ink"> Approved; the platform merges once CI is green.</span>}
      </div>
      {!approvedForHead && (
        <>
          <ActorField value={actor} onChange={setActor} needs={r.approverRole} disabled={!!busy} />
          <ReasonField value={reason} onChange={setReason} disabled={!!busy} placeholder="e.g. diff restores maxConnections only; CI green" />
          <div className="flex gap-2">
            <button className="btn btn-primary" disabled={!!busy} onClick={() => void decide("approve")}>
              {busy === "approve" ? <Loader2 size={14} className="animate-spin" /> : <GitMerge size={14} />} Approve merge
            </button>
            <button className="btn btn-outline" disabled={!!busy} onClick={() => void decide("reject")}>
              {busy === "reject" ? <Loader2 size={14} className="animate-spin" /> : <CircleX size={14} />} Reject
            </button>
          </div>
        </>
      )}
      {err && <ErrorBox e={err} />}
    </div>
  );
}

function CancelRemediation({ incidentId, r, onChanged }: { incidentId: string; r: RemediationView; onChanged: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [actor, setActor] = useState(actorForRole(r.approverRole));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiErrorView | null>(null);
  if (!open)
    return (
      <div className="border-t border-line px-5 py-2.5">
        <button className="link flex items-center gap-1.5 text-[12px]" onClick={() => setOpen(true)}>
          <RefreshCw size={12} /> Cancel this remediation{r.merge ? " (proposes a compensating PR)" : " (closes the PR)"}
        </button>
      </div>
    );
  const cancel = async () => {
    if (!reason.trim()) {
      setErr({ head: "422 FIELD_REQUIRED", message: "A reason is required", detail: "It is recorded with the cancellation" });
      return;
    }
    setBusy(true);
    const res = await callApi("POST", `/api/incidents/${encodeURIComponent(incidentId)}/gitops/${encodeURIComponent(r.id)}/cancel`, { actor, reason: reason.trim() });
    setBusy(false);
    if (!res.ok) setErr(apiError(res));
    else setOpen(false);
    await onChanged();
  };
  return (
    <div className="flex flex-col gap-3 border-t border-line px-5 py-3">
      <ActorField value={actor} onChange={setActor} disabled={busy} />
      <ReasonField value={reason} onChange={setReason} disabled={busy} />
      <div className="flex gap-2">
        <button className="btn btn-outline" disabled={busy} onClick={() => void cancel()}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : <CircleX size={14} />} Cancel remediation
        </button>
        <button className="btn btn-ghost" disabled={busy} onClick={() => setOpen(false)}>
          Keep it
        </button>
      </div>
      {err && <ErrorBox e={err} />}
    </div>
  );
}
