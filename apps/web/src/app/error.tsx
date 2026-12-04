"use client";

// Route-level error boundary: an unexpected server or render failure shows what went wrong and a retry, never a blank
// page. Expected failures (store unreachable, missing incident) are handled closer to the data with their own states.

import Link from "next/link";
import { AlertTriangle, RotateCcw } from "lucide-react";

export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="mx-auto max-w-[720px] px-8 py-24" role="alert">
      <span className="grid h-11 w-11 place-items-center rounded-2xl bg-crit-soft text-crit-ink">
        <AlertTriangle size={19} />
      </span>
      <h1 className="display mt-4 text-[30px] text-ink">
        This page failed to load. <span className="muted">Nothing was changed.</span>
      </h1>
      <p className="mt-3 text-[14px] leading-relaxed text-ink-2">
        {error.message || "An unexpected error occurred."}
        {error.digest ? <span className="mono ml-1 text-[12px] text-ink-3">(ref {error.digest})</span> : null}
      </p>
      <p className="mt-2 text-[13px] text-ink-3">
        If it keeps failing, check that Postgres is up (<span className="mono">pnpm db:up</span>) and the server log.
      </p>
      <div className="mt-6 flex gap-2">
        <button className="btn btn-primary" onClick={() => reset()}>
          <RotateCcw size={14} /> Try again
        </button>
        <Link href="/" className="btn btn-outline">
          Overview
        </Link>
      </div>
    </div>
  );
}
