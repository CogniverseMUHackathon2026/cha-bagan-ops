"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";

const fieldCls =
  "w-full rounded-lg bg-surface px-3 py-2 text-[13px] text-ink shadow-[inset_0_0_0_1px_var(--line-strong)] outline-none transition-shadow placeholder:text-ink-4 focus:shadow-[inset_0_0_0_1px_var(--accent),var(--ring)] disabled:opacity-60";

export function LoginForm({ next, storeError, demoHint }: { next: string; storeError: string | null; demoHint: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(storeError);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: String(form.get("username") ?? ""), password: String(form.get("password") ?? "") }),
      });
      if (r.ok) {
        // A full navigation, so every server component renders as the signed-in person.
        window.location.assign(next);
        return;
      }
      const j = await r.json().catch(() => null);
      setError(j?.message ? `${j.message}${j.detail ? `. ${j.detail}` : ""}` : `Sign-in failed (${r.status})`);
    } catch (err) {
      setError(`Network error: ${(err as Error).message}`);
    }
    setBusy(false);
  }

  return (
    <form onSubmit={submit} className="card p-5" aria-describedby={error ? "login-error" : undefined}>
      <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-ink">Sign in</h1>
      <p className="mt-1 text-[12.5px] text-ink-3">Your role decides what you can do: engineers investigate and plan; admins also approve.</p>
      <label htmlFor="username" className="mt-4 block text-[12px] font-semibold text-ink-2">
        Username
      </label>
      <input id="username" name="username" autoComplete="username" required autoFocus disabled={busy} className={`${fieldCls} mt-1.5`} />
      <label htmlFor="password" className="mt-3 block text-[12px] font-semibold text-ink-2">
        Password
      </label>
      <input id="password" name="password" type="password" autoComplete="current-password" required disabled={busy} className={`${fieldCls} mt-1.5`} />
      {error && (
        <div id="login-error" role="alert" className="mt-3 text-[12.5px] leading-snug text-crit-ink [overflow-wrap:anywhere]">
          {error}
        </div>
      )}
      <button type="submit" className="btn btn-primary mt-4 w-full" disabled={busy}>
        {busy && <Loader2 size={14} className="animate-spin" />} Sign in
      </button>
      {demoHint && (
        <p className="mt-3 text-[11.5px] leading-snug text-ink-4">
          Local development: demo accounts <span className="mono">engineer</span> and <span className="mono">admin</span> are created on first start; passwords are in
          the README (or DEMO_ENGINEER_PASSWORD / DEMO_ADMIN_PASSWORD).
        </p>
      )}
    </form>
  );
}
