"use client";

// Human checkpoints on the incident page (Section 9 / 11): every one names a directory person, carries a
// reason, and shows the server's answer verbatim. The server decides; the console only asks.

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, CircleCheck, ChevronDown, Loader2, MoreHorizontal } from "lucide-react";

/* ================================================================ */
/* Directory actors + API helpers                                    */
/* ================================================================ */

/** The demo directory (server/incidents/actors.ts): the role comes from the directory, never from the request. */
export const DIRECTORY_ACTORS = [
  { id: "sre-demo", role: "sre-on-call" },
  { id: "platform-demo", role: "platform-engineer" },
  { id: "owner-demo", role: "service-owner" },
  { id: "manager-demo", role: "engineering-manager" },
] as const;

export function actorForRole(role?: string | null): string {
  return DIRECTORY_ACTORS.find((a) => a.role === role)?.id ?? "sre-demo";
}
export function roleOf(actor: string): string {
  return DIRECTORY_ACTORS.find((a) => a.id === actor)?.role ?? "unknown";
}

export interface ApiResult {
  status: number;
  ok: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
}

export async function callApi(method: "POST" | "PATCH" | "GET", path: string, body?: Record<string, unknown>): Promise<ApiResult> {
  try {
    const r = await fetch(path, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const json = await r.json().catch(() => null);
    return { status: r.status, ok: r.ok, json };
  } catch (e) {
    return { status: 0, ok: false, json: { error: "NETWORK_ERROR", message: (e as Error).message } };
  }
}

/** The server's error, word for word: status + code, message, detail. */
export interface ApiErrorView {
  head: string;
  message: string;
  detail?: string;
}
export function apiError(r: ApiResult): ApiErrorView {
  const j = (r.json ?? {}) as { error?: string; message?: string; detail?: string };
  return {
    head: `${r.status || "—"} ${j.error ?? "ERROR"}`,
    message: j.message ?? "The request failed without a message",
    detail: typeof j.detail === "string" ? j.detail : undefined,
  };
}

export function ErrorBox({ e, className = "" }: { e: ApiErrorView; className?: string }) {
  return (
    <div className={`rounded-xl bg-crit-soft px-3.5 py-3 text-crit-ink ring-1 ring-crit/30 [overflow-wrap:anywhere] ${className}`} role="alert">
      <div className="mono text-[11.5px] font-bold">{e.head}</div>
      <div className="mt-0.5 text-[12.5px] leading-snug">{e.message}</div>
      {e.detail && <div className="mt-1 text-[12px] leading-snug opacity-85">{e.detail}</div>}
    </div>
  );
}

/* ================================================================ */
/* Accessible primitives: dialog shell, reason + actor fields, menu  */
/* ================================================================ */

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Modal shell: focus moves inside, Tab is trapped, Esc cancels (not while busy), focus returns to the opener. */
export function DialogShell({
  labelledBy,
  busy,
  onClose,
  width = 480,
  children,
}: {
  labelledBy: string;
  busy: boolean;
  onClose: () => void;
  width?: number;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const el = box.current;
    (el?.querySelector<HTMLElement>("[data-autofocus]") ?? el?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
    return () => before?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        onClose();
      }
      if (e.key === "Tab" && box.current) {
        const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  // A portal: an opener inside an animated (transformed) ancestor must not trap the fixed overlay.
  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center bg-[rgb(6_20_14/0.4)] backdrop-blur-[3px]" onMouseDown={() => !busy && onClose()}>
      <div
        ref={box}
        className="rise max-h-[calc(100vh-48px)] overflow-y-auto rounded-2xl bg-surface shadow-float"
        style={{ width }}
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

const fieldCls =
  "w-full rounded-lg bg-surface px-3 py-2 text-[13px] text-ink shadow-[inset_0_0_0_1px_var(--line-strong)] outline-none transition-shadow placeholder:text-ink-4 focus:shadow-[inset_0_0_0_1px_var(--accent),var(--ring)] disabled:opacity-60";

/** Required reason: the API records it with the decision (and refuses a checkpoint without one). */
export function ReasonField({
  value,
  onChange,
  label = "Reason",
  hint,
  placeholder,
  disabled,
  autoFocus,
  invalid,
}: {
  value: string;
  onChange: (v: string) => void;
  label?: string;
  hint?: ReactNode;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  invalid?: boolean;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="flex items-baseline justify-between text-[12px] font-semibold text-ink-2">
        <span>
          {label} <span className="text-crit-ink" aria-hidden="true">*</span>
          <span className="sr-only"> (required)</span>
        </span>
        <span className="text-[11px] font-normal text-ink-4">recorded in the audit log</span>
      </label>
      <textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={2}
        required
        aria-required="true"
        aria-invalid={invalid || undefined}
        placeholder={placeholder}
        disabled={disabled}
        data-autofocus={autoFocus ? "" : undefined}
        className={`${fieldCls} mt-1.5 resize-none leading-snug ${invalid ? "shadow-[inset_0_0_0_1px_var(--crit)]" : ""}`}
      />
      {hint && <div className="mt-1 text-[11.5px] leading-snug text-ink-3">{hint}</div>}
    </div>
  );
}

/** Who signs the decision. Directory people only; the role shown is the directory's, never sent by the console. */
export function ActorField({ value, onChange, needs, disabled }: { value: string; onChange: (v: string) => void; needs?: string | null; disabled?: boolean }) {
  const id = useId();
  const mismatch = !!needs && roleOf(value) !== needs;
  return (
    <div>
      <label htmlFor={id} className="text-[12px] font-semibold text-ink-2">
        Acting as
      </label>
      <div className="relative mt-1.5">
        <select id={id} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={`${fieldCls} mono h-9 appearance-none py-0 pr-8 text-[12.5px]`}>
          {DIRECTORY_ACTORS.map((a) => (
            <option key={a.id} value={a.id}>
              {a.id} · {a.role}
            </option>
          ))}
        </select>
        <ChevronDown size={14} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-3" />
      </div>
      <div className={`mt-1 text-[11.5px] leading-snug ${mismatch ? "text-warn-ink" : "text-ink-4"}`}>
        {needs ? (mismatch ? `This needs a ${needs}; the server will refuse ${value} (${roleOf(value)}).` : `Needs a ${needs}. Role from the directory.`) : "Role from the directory, not from the request."}
      </div>
    </div>
  );
}

export interface MenuItem {
  key: string;
  label: string;
  hint?: string;
  disabled?: boolean;
  danger?: boolean;
  onSelect: () => void;
}

/** Overflow / action menu: arrow keys, Home/End, Esc returns focus to the trigger, click outside closes. */
export function Menu({ label, items, trigger, align = "right" }: { label: string; items: MenuItem[]; trigger?: ReactNode; align?: "left" | "right" }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menuId = useId();
  // Rendered in a portal at a fixed position: the page header clips overflow, a menu must not be clipped.
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btn.current?.getBoundingClientRect();
      if (!r) return;
      const w = 264;
      setPos({ top: r.bottom + 6, left: align === "right" ? Math.max(8, r.right - w) : Math.min(r.left, window.innerWidth - w - 8) });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, align]);
  const focusItem = (i: number) => {
    const els = [...(list.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    if (!els.length) return;
    els[(i + els.length) % els.length].focus();
  };
  useEffect(() => {
    if (!open) return;
    const t = requestAnimationFrame(() => focusItem(0));
    const onDown = (e: MouseEvent) => {
      if (!list.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      cancelAnimationFrame(t);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);
  const onKey = (e: React.KeyboardEvent) => {
    const els = [...(list.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const i = els.indexOf(document.activeElement as HTMLButtonElement);
    const to = e.key === "ArrowDown" ? i + 1 : e.key === "ArrowUp" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? els.length - 1 : null;
    if (to !== null) {
      e.preventDefault();
      focusItem(to);
    } else if (e.key === "Escape" || e.key === "Tab") {
      if (e.key === "Escape") e.preventDefault();
      setOpen(false);
      btn.current?.focus();
    }
  };
  return (
    <div className="relative">
      <button
        ref={btn}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={trigger ? undefined : label}
        title={trigger ? undefined : label}
        onClick={() => setOpen((x) => !x)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={trigger ? "btn btn-outline !h-8 !px-2.5 !text-[12.5px]" : "btn btn-outline !h-8 !w-8 !px-0"}
      >
        {trigger ?? <MoreHorizontal size={16} />}
      </button>
      {open && pos && createPortal(
        <div
          ref={list}
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={onKey}
          style={{ top: pos.top, left: pos.left }}
          className="rise fixed z-[60] w-[264px] rounded-xl bg-surface p-1.5 shadow-pop"
        >
          {items.map((it) => (
            <button
              key={it.key}
              type="button"
              role="menuitem"
              aria-disabled={it.disabled || undefined}
              tabIndex={-1}
              onClick={() => {
                if (it.disabled) return;
                setOpen(false);
                it.onSelect();
              }}
              className={`block w-full rounded-lg px-2.5 py-2 text-left outline-none transition-colors focus:bg-surface-3 ${it.disabled ? "cursor-not-allowed" : "hover:bg-surface-3"}`}
            >
              <span className={`block text-[12.5px] font-semibold ${it.disabled ? "text-ink-4" : it.danger ? "text-crit-ink" : "text-ink"}`}>{it.label}</span>
              {it.hint && <span className={`mt-0.5 block text-[11.5px] leading-snug ${it.disabled ? "text-ink-4" : "text-ink-3"}`}>{it.hint}</span>}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

/* ================================================================ */
/* One checkpoint dialog: fields + reason + actor → one API call     */
/* ================================================================ */

export interface CheckpointSpec {
  eyebrow: string;
  title: string;
  description: ReactNode;
  /** The exact request, shown before it is sent. */
  request: (actor: string, reason: string) => { method: "POST" | "PATCH"; path: string; body: Record<string, unknown> };
  submitLabel: string;
  danger?: boolean;
  defaultReason?: string;
  reasonPlaceholder?: string;
  reasonHint?: ReactNode;
  /** Role the server will check (the gate's approverRole); preselects the matching directory person. */
  needsRole?: string | null;
  defaultActor?: string;
  /** Extra fields above the reason (severity choice, argument inputs). */
  fields?: ReactNode;
  /** Blocks submit with a message (client-side shape checks only; the server is the authority). */
  invalid?: string | null;
  success: (json: ApiResult["json"]) => ReactNode;
  /** Called with the server's error (e.g. to place a 422 inline under a field). */
  onError?: (e: ApiErrorView, r: ApiResult) => void;
  warning?: ReactNode;
}

export function CheckpointDialog({ spec, onClose }: { spec: CheckpointSpec; onClose: () => void }) {
  const router = useRouter();
  const titleId = useId();
  const [reason, setReason] = useState(spec.defaultReason ?? "");
  const [actor, setActor] = useState(spec.defaultActor ?? actorForRole(spec.needsRole));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiErrorView | null>(null);
  const [done, setDone] = useState<ReactNode | null>(null);
  const [touched, setTouched] = useState(false);
  const reasonMissing = !reason.trim();
  const req = spec.request(actor, reason.trim());

  const submit = async () => {
    setTouched(true);
    if (reasonMissing || spec.invalid) return;
    setBusy(true);
    setErr(null);
    const r = await callApi(req.method, req.path, req.body);
    setBusy(false);
    if (!r.ok) {
      const e = apiError(r);
      setErr(e);
      spec.onError?.(e, r);
      return;
    }
    setDone(spec.success(r.json));
    router.refresh();
  };
  const close = useCallback(() => onClose(), [onClose]);

  return (
    <DialogShell labelledBy={titleId} busy={busy} onClose={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!done) void submit();
        }}
      >
        <div className="px-6 pt-6">
          <div className="eyebrow">{spec.eyebrow}</div>
          <h3 id={titleId} className="display mt-2 text-[21px] leading-tight text-ink">
            {spec.title}
          </h3>
          <div className="mt-2 text-[13px] leading-relaxed text-ink-2">{spec.description}</div>
          {spec.warning && (
            <div className="mt-3 flex gap-2.5 rounded-xl bg-warn-soft px-3.5 py-2.5 text-[12.5px] leading-snug text-warn-ink ring-1 ring-warn/25">
              <AlertTriangle size={15} className="mt-[1px] flex-none" />
              <div>{spec.warning}</div>
            </div>
          )}
          {!done && (
            <div className="mt-4 flex flex-col gap-3.5">
              {spec.fields}
              <ReasonField
                value={reason}
                onChange={setReason}
                placeholder={spec.reasonPlaceholder}
                hint={touched && reasonMissing ? <span className="text-crit-ink">A reason is required for every human checkpoint.</span> : spec.reasonHint}
                disabled={busy}
                autoFocus={!spec.fields}
                invalid={touched && reasonMissing}
              />
              <ActorField value={actor} onChange={setActor} needs={spec.needsRole} disabled={busy} />
              <details className="group rounded-lg bg-surface-2 ring-1 ring-line">
                <summary className="mono flex cursor-pointer list-none items-center gap-2 px-3 py-1.5 text-[11px] text-ink-3 [&::-webkit-details-marker]:hidden">
                  <span className="transition-transform group-open:rotate-90">›</span>
                  {req.method} {req.path}
                </summary>
                <pre className="mono max-h-[180px] overflow-auto border-t border-line px-3 py-2 text-[11px] leading-relaxed text-ink-2">{JSON.stringify(req.body, null, 2)}</pre>
              </details>
            </div>
          )}
          {touched && spec.invalid && !done && <div className="mt-3 text-[12px] text-crit-ink" role="alert">{spec.invalid}</div>}
          {err && <ErrorBox e={err} className="mt-4" />}
          {done && (
            <div className="mt-4 flex gap-2.5 rounded-xl bg-accent-soft px-3.5 py-3 text-[12.5px] leading-snug text-accent-ink ring-1 ring-accent/30 [overflow-wrap:anywhere]" role="status">
              <CircleCheck size={15} className="mt-[1px] flex-none" />
              <div>{done}</div>
            </div>
          )}
        </div>
        <div className="mt-5 flex items-center justify-end gap-2 border-t border-line px-6 py-4">
          {!done && (
            <span className="mono mr-auto truncate text-[11px] text-ink-4" title={`${actor} · ${roleOf(actor)}`}>
              as {actor}
            </span>
          )}
          <button type="button" className="btn btn-ghost" onClick={close} disabled={busy} data-autofocus={done ? "" : undefined}>
            {done ? "Done" : "Cancel"}
          </button>
          {!done && (
            <button type="submit" className={`btn ${spec.danger ? "btn-outline !text-crit-ink" : "btn-primary"}`} disabled={busy}>
              {busy && <Loader2 size={14} className="animate-spin" />}
              {spec.submitLabel}
            </button>
          )}
        </div>
      </form>
    </DialogShell>
  );
}

/* ================================================================ */
/* Shared live-incident shape (built server-side by the page)       */
/* ================================================================ */

export interface LiveCause {
  objectKind: string;
  objectName: string;
  field: string;
  previousValue: string;
  currentValue: string;
  changeEvent: string;
}
export interface LiveAction {
  id: string;
  level: string;
  channel: string;
  title: string;
  args: Record<string, string | number | boolean>;
  approverRole: string;
  gateOutcome: string;
}
export interface LiveIncident {
  id: string;
  status: string;
  severity: string | null;
  severityReason: string | null;
  cause: LiveCause | null;
  /** The platform's ruled-out alternatives and evidence for its cause (needed to re-confirm it from NEEDS_REVIEW). */
  causeRuledOut: string[];
  causeEvidence: string[];
  confirmedBy: { id: string; role: string } | null;
  allowedCommands: string[];
  plan: { id: string; actions: LiveAction[] } | null;
  pendingActionId: string | null;
}

const summaryLine = (json: ApiResult["json"]) => {
  const inc = json?.incident;
  const rec = ((json?.recorded ?? []) as { type: string }[]).map((r) => r.type).join(", ");
  return (
    <>
      <b className="font-semibold">{inc?.id ?? "The incident"}</b> is now <b className="font-semibold">{String(inc?.status ?? "unchanged").toLowerCase().replace(/_/g, " ")}</b>
      {inc?.version ? ` (v${inc.version})` : ""}.{rec && <span className="mono mt-1 block text-[11px] opacity-80">recorded: {rec}</span>}
    </>
  );
};

/* ================================================================ */
/* Header overflow: severity, reopen, resume                        */
/* ================================================================ */

const SEVS = ["SEV-1", "SEV-2", "SEV-3"] as const;
const SEV_TEXT: Record<string, string> = {
  "SEV-1": "Users are failing now; page and work it until it stops.",
  "SEV-2": "Degraded or partial; work it in hours.",
  "SEV-3": "Minor or internal only; work it in business hours.",
};

function SeverityFields({ value, onChange, current }: { value: string; onChange: (v: string) => void; current: string | null }) {
  return (
    <fieldset>
      <legend className="text-[12px] font-semibold text-ink-2">New severity</legend>
      <div className="mt-1.5 grid grid-cols-3 gap-2" role="radiogroup" aria-label="Severity">
        {SEVS.map((s) => (
          <label
            key={s}
            className={`cursor-pointer rounded-xl px-3 py-2.5 ring-1 transition-colors focus-within:shadow-[var(--ring)] ${value === s ? "bg-accent-soft-2 ring-accent/50" : "ring-line hover:bg-surface-2"}`}
          >
            <input type="radio" name="severity" value={s} checked={value === s} onChange={() => onChange(s)} className="sr-only" data-autofocus={value === s ? "" : undefined} />
            <span className="mono flex items-center justify-between text-[12.5px] font-bold text-ink">
              {s}
              {s === current && <span className="text-[10px] font-semibold uppercase tracking-wide text-ink-4">now</span>}
            </span>
            <span className="mt-1 block text-[11px] leading-snug text-ink-3">{SEV_TEXT[s]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function IncidentHeaderMenu({ live }: { live: LiveIncident }) {
  const [open, setOpen] = useState<null | "severity" | "reopen" | "resume">(null);
  const [sev, setSev] = useState<string>(live.severity === "SEV-1" ? "SEV-2" : "SEV-1");
  const resolved = live.status === "RESOLVED" || live.status === "CLOSED";
  const escalated = live.status === "ESCALATED";
  const sevAllowed = !resolved;
  const items: MenuItem[] = [
    {
      key: "severity",
      label: "Change severity…",
      hint: sevAllowed ? `Now ${live.severity ?? "unset"}. Recorded as a correction.` : "Not on a resolved incident: reopen it first.",
      disabled: !sevAllowed,
      onSelect: () => setOpen("severity"),
    },
    {
      key: "resume",
      label: "Resume the incident…",
      hint: escalated ? "A human hands it back to planning; the agent may propose again." : "Only an escalated incident can be resumed.",
      disabled: !escalated,
      onSelect: () => setOpen("resume"),
    },
    {
      key: "reopen",
      label: "Reopen the incident…",
      hint: resolved ? "Back to attribution: the symptom came back or the fix was wrong." : "Only a resolved incident can be reopened.",
      disabled: !resolved,
      onSelect: () => setOpen("reopen"),
    },
  ];
  const path = `/api/incidents/${live.id}`;
  const spec: CheckpointSpec | null =
    open === "severity"
      ? {
          eyebrow: "Severity · human checkpoint",
          title: `Change ${live.id} severity`,
          description: (
            <>
              The platform assessed <b className="font-semibold text-ink">{live.severity ?? "no severity"}</b>
              {live.severityReason ? `: ${live.severityReason}` : "."} A change is recorded as an operator correction with your reason.
            </>
          ),
          fields: <SeverityFields value={sev} onChange={setSev} current={live.severity} />,
          invalid: sev === live.severity ? `${sev} is already the severity.` : null,
          request: (actor, reason) => ({ method: "PATCH", path, body: { severity: sev, reason, actor } }),
          submitLabel: `Set ${sev}`,
          reasonPlaceholder: "e.g. Only the refund route is affected; checkout is healthy",
          success: (j) => (
            <>
              Severity is now <b className="font-semibold">{j?.incident?.severity ?? sev}</b>. {summaryLine(j)}
            </>
          ),
        }
      : open === "resume"
        ? {
            eyebrow: "Resume · human checkpoint",
            title: `Resume ${live.id}`,
            description: "The incident goes from ESCALATED back to PLANNING. A human owned it; resuming lets the planner propose again, and every action still passes the safety gate and its approval.",
            request: (actor, reason) => ({ method: "PATCH", path, body: { status: "PLANNING", reason, actor } }),
            submitLabel: "Resume to planning",
            reasonPlaceholder: "e.g. TEAM-LEDGER confirmed the cap was a mistake; continue with the revert",
            success: summaryLine,
          }
        : open === "reopen"
          ? {
              eyebrow: "Reopen · human checkpoint",
              title: `Reopen ${live.id}`,
              description: "The resolved incident goes back to ATTRIBUTING. Earlier closures stay in the history; the cause is looked at again.",
              request: (actor, reason) => ({ method: "PATCH", path, body: { status: "ATTRIBUTING", reason, actor } }),
              submitLabel: "Reopen",
              danger: true,
              reasonPlaceholder: "e.g. UO errors are back at 3% since 20:40",
              success: summaryLine,
            }
          : null;
  return (
    <>
      <Menu label={`More actions for ${live.id}`} items={items} />
      {spec && <CheckpointDialog key={open} spec={spec} onClose={() => setOpen(null)} />}
    </>
  );
}

/* ================================================================ */
/* Cause card: confirm / decline / request review                   */
/* ================================================================ */

const CONFIRMABLE = ["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL", "NEEDS_REVIEW", "ATTRIBUTING"];
const REVIEWABLE = ["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL"];

export function causeBody(c: LiveCause) {
  return {
    object_kind: c.objectKind,
    object_name: c.objectName,
    field: c.field,
    previous_value: c.previousValue,
    current_value: c.currentValue,
    change_event: c.changeEvent,
  };
}

export function CauseMenu({ live }: { live: LiveIncident }) {
  const [open, setOpen] = useState<null | "confirm" | "decline" | "request_review">(null);
  const st = live.status;
  const confirmOk = CONFIRMABLE.includes(st) && !!live.cause;
  const reviewOk = REVIEWABLE.includes(st);
  const declineOk = reviewOk || st === "ATTRIBUTING";
  const why = (ok: boolean, what: string) => (ok ? what : `Not while ${st.toLowerCase().replace(/_/g, " ")}.`);
  const items: MenuItem[] = [
    {
      key: "confirm",
      label: live.confirmedBy ? "Confirm again…" : "Confirm this cause…",
      hint: why(confirmOk, live.confirmedBy ? `Confirmed by ${live.confirmedBy.id}; add your confirmation.` : "A named human signs the attribution."),
      disabled: !confirmOk,
      onSelect: () => setOpen("confirm"),
    },
    {
      key: "request_review",
      label: "Request review…",
      hint: why(reviewOk, "Doubtful: back to NEEDS_REVIEW, nothing runs meanwhile."),
      disabled: !reviewOk,
      onSelect: () => setOpen("request_review"),
    },
    {
      key: "decline",
      label: "Decline this cause…",
      hint: why(declineOk, "Wrong cause: back to NEEDS_REVIEW with your reason."),
      disabled: !declineOk,
      danger: true,
      onSelect: () => setOpen("decline"),
    },
  ];
  const c = live.cause;
  const path = `/api/incidents/${live.id}/attribution`;
  const causeText = c ? `${c.objectKind}/${c.objectName} ${c.field.split(".").pop()} ${c.previousValue} → ${c.currentValue}` : "no cause";
  const spec: CheckpointSpec | null =
    open === "confirm" && c
      ? {
          eyebrow: "Attribution · human checkpoint",
          title: "Confirm the platform's cause",
          description: (
            <>
              <span className="mono text-[12.5px] font-semibold text-ink">{causeText}</span> in <span className="mono">{c.changeEvent}</span>. Confirming names you as the human who checked the
              evidence; it does not approve any action.
            </>
          ),
          // NEEDS_REVIEW / ATTRIBUTING need the cause spelled out; it is the platform's own, so no correction is recorded.
          request: (actor, reason) => ({
            method: "POST",
            path,
            body: {
              decision: "confirm",
              ...(st === "NEEDS_REVIEW" || st === "ATTRIBUTING"
                ? { ...causeBody(c), ruled_out: live.causeRuledOut, ...(live.causeEvidence.length ? { evidence: live.causeEvidence } : {}) }
                : {}),
              reason,
              actor,
            },
          }),
          submitLabel: "Confirm cause",
          defaultReason: "Evidence reviewed in the console: the change, its timing and the cited records support this cause",
          success: (j) => (
            <>
              Attribution confirmed. {summaryLine(j)}
            </>
          ),
        }
      : open === "decline" || open === "request_review"
        ? {
            eyebrow: "Attribution · human checkpoint",
            title: open === "decline" ? "Decline the platform's cause" : "Request a review of the cause",
            description:
              open === "decline"
                ? `You are saying ${causeText} is not the cause. The incident goes back to NEEDS_REVIEW and no action runs until a cause is confirmed.`
                : `You are not sure ${causeText} is the cause. The incident goes back to NEEDS_REVIEW for a second look; nothing runs meanwhile.`,
            request: (actor, reason) => ({ method: "POST", path, body: { decision: open, reason, actor } }),
            submitLabel: open === "decline" ? "Decline cause" : "Request review",
            danger: open === "decline",
            reasonPlaceholder: open === "decline" ? "e.g. The cap was intentional (EMERGENCY-2291); the errors come from the canary" : "e.g. Ask the author whether 20 was deliberate before we revert",
            success: summaryLine,
          }
        : null;
  return (
    <>
      <Menu label="Review the cause" items={items} trigger={<>Review cause <ChevronDown size={13} className="opacity-60" /></>} />
      {spec && <CheckpointDialog key={open} spec={spec} onClose={() => setOpen(null)} />}
    </>
  );
}

/* ================================================================ */
/* Plan action: edit arguments, reject                              */
/* ================================================================ */

/** Arguments that name what the action is (never editable): only the value it moves to is a human's to change. */
const IDENTITY_ARGS = new Set(["from", "field", "object", "revert_of", "target", "kind"]);
export const editableKeys = (args: Record<string, unknown>) => Object.keys(args).filter((k) => !IDENTITY_ARGS.has(k));

const EDIT_STATUSES = ["ATTRIBUTED", "PLANNING"];
const REJECT_STATUSES = ["PLANNING", "AWAITING_APPROVAL"];

function ArgsFields({
  action,
  values,
  onChange,
  fieldError,
}: {
  action: LiveAction;
  values: Record<string, string>;
  onChange: (k: string, v: string) => void;
  fieldError: ApiErrorView | null;
}) {
  const keys = editableKeys(action.args);
  return (
    <div className="flex flex-col gap-3">
      <div className="mono overflow-hidden rounded-xl bg-surface-2 p-3 text-[11.5px] leading-relaxed text-ink-3 ring-1 ring-line [overflow-wrap:anywhere]">
        {Object.entries(action.args)
          .filter(([k]) => !keys.includes(k))
          .map(([k, v]) => (
            <div key={k}>
              {k}: <span className="font-semibold text-ink-2">{String(v)}</span> <span className="text-ink-4">· fixed</span>
            </div>
          ))}
      </div>
      {keys.map((k, i) => {
        const id = `arg-${action.id}-${k}`;
        return (
          <div key={k}>
            <label htmlFor={id} className="mono flex items-baseline justify-between text-[12px] font-semibold text-ink-2">
              {k}
              <span className="font-sans text-[11px] font-normal text-ink-4">proposed {String(action.args[k])}</span>
            </label>
            <input
              id={id}
              value={values[k] ?? ""}
              onChange={(e) => onChange(k, e.target.value)}
              data-autofocus={i === 0 ? "" : undefined}
              aria-invalid={!!fieldError || undefined}
              aria-describedby={fieldError ? `${id}-err` : undefined}
              className={`${fieldCls} mono mt-1.5 h-9 py-0 ${fieldError ? "shadow-[inset_0_0_0_1px_var(--crit)]" : ""}`}
            />
            {fieldError && (
              <div id={`${id}-err`} className="mt-1 text-[11.5px] leading-snug text-crit-ink [overflow-wrap:anywhere]">
                <span className="mono font-bold">{fieldError.head}</span> {fieldError.message}
                {fieldError.detail ? ` ${fieldError.detail}` : ""}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function PlanActionCheckpoints({ incidentId, status, action }: { incidentId: string | null; status: string | null; action: LiveAction | null }) {
  const [open, setOpen] = useState<null | "edit" | "reject">(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [fieldError, setFieldError] = useState<ApiErrorView | null>(null);
  if (!incidentId || !action || !status) return null;
  const keys = editableKeys(action.args);
  const canEdit = EDIT_STATUSES.includes(status) && keys.length > 0;
  const canReject = REJECT_STATUSES.includes(status);
  const st = status.toLowerCase().replace(/_/g, " ");
  const changed = Object.fromEntries(keys.filter((k) => (values[k] ?? "").trim() !== "" && values[k].trim() !== String(action.args[k])).map((k) => [k, values[k].trim()]));
  const openEdit = () => {
    setValues(Object.fromEntries(keys.map((k) => [k, String(action.args[k])])));
    setFieldError(null);
    setOpen("edit");
  };
  const spec: CheckpointSpec | null =
    open === "edit"
      ? {
          eyebrow: `Plan ${action.id} · human checkpoint`,
          title: "Edit the action's arguments",
          description: (
            <>
              <b className="font-semibold text-ink">{action.title}</b>. Your edit makes a new plan version; the safety chain re-checks it and any approval binds to the new
              arguments. The server validates the value and states the allowed range.
            </>
          ),
          fields: <ArgsFields action={action} values={values} onChange={(k, v) => (setFieldError(null), setValues((x) => ({ ...x, [k]: v })))} fieldError={fieldError} />,
          invalid: Object.keys(changed).length ? null : "Change a value first: the arguments are as proposed.",
          request: (actor, reason) => ({ method: "POST", path: `/api/incidents/${incidentId}/plans`, body: { actor, edits: [{ action_id: action.id, args: changed }], reason } }),
          submitLabel: "Save as new plan version",
          needsRole: action.approverRole,
          reasonPlaceholder: "e.g. 200 overshoots ledger-service's DB pool; 150 is what TEAM-LEDGER sized for",
          onError: (e, r) => {
            if (r.status === 422) setFieldError(e);
          },
          success: (j) => {
            const plan = j?.plan as { id?: string; actions?: { id: string; args: Record<string, unknown> }[] } | undefined;
            const idx = Number(action.id.split("-").pop()) - 1;
            const na = plan?.actions?.[idx];
            return (
              <>
                Plan <b className="font-semibold">{plan?.id ?? "updated"}</b> recorded
                {na ? (
                  <>
                    : <span className="mono">{na.id}</span> now {Object.entries(changed).map(([k]) => `${k}=${String(na.args[k])}`).join(", ")}
                  </>
                ) : null}
                . The old version stays in the history. {summaryLine(j)}
              </>
            );
          },
        }
      : open === "reject"
        ? {
            eyebrow: `Approval · ${action.id}`,
            title: "Reject this action",
            description: (
              <>
                <b className="font-semibold text-ink">{action.title}</b> will not run. The incident goes back to NEEDS_REVIEW with your reason; the rejection binds to these exact
                arguments.
              </>
            ),
            request: (actor, reason) => ({ method: "POST", path: `/api/incidents/${incidentId}/approvals`, body: { decision: "reject", action_id: action.id, actor, reason } }),
            submitLabel: "Reject action",
            danger: true,
            needsRole: action.approverRole,
            reasonPlaceholder: "e.g. Reverting in Git races the controller; fix the drift first",
            success: summaryLine,
          }
        : null;
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
      <span className="text-ink-4">Human checkpoints</span>
      <button
        type="button"
        className="link disabled:cursor-not-allowed disabled:text-ink-4"
        onClick={openEdit}
        disabled={!canEdit}
        title={canEdit ? `Edit ${keys.join(", ")}` : keys.length ? `Plans can be edited while attributed or planning (now ${st})` : "Nothing editable"}
      >
        Edit arguments
      </button>
      <span className="text-ink-4" aria-hidden="true">
        ·
      </span>
      <button
        type="button"
        className="font-semibold text-crit-ink hover:underline disabled:cursor-not-allowed disabled:text-ink-4 disabled:no-underline"
        onClick={() => setOpen("reject")}
        disabled={!canReject}
        title={canReject ? "Reject with a reason" : `Only while planning or awaiting approval (now ${st})`}
      >
        Reject
      </button>
      <span className="mono ml-auto text-[11px] text-ink-4">{action.id}</span>
      {spec && <CheckpointDialog key={open} spec={spec} onClose={() => setOpen(null)} />}
    </div>
  );
}
