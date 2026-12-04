"use client";

// Copyable text blocks: the OpenSLO / Prometheus export and the post-incident review markdown.

import { useState } from "react";
import { Check, Copy, Download } from "lucide-react";

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("done");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 1600);
  };
  return (
    <button type="button" onClick={copy} className="btn btn-outline !h-7 !px-2.5 !text-[12px]" aria-live="polite">
      {state === "done" ? <Check size={13} className="text-accent-ink" /> : <Copy size={13} />}
      {state === "done" ? "Copied" : state === "failed" ? "Copy blocked" : label}
    </button>
  );
}

function DownloadButton({ text, filename }: { text: string; filename: string }) {
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <button type="button" onClick={download} className="btn btn-ghost !h-7 !px-2.5 !text-[12px]">
      <Download size={13} /> {filename}
    </button>
  );
}

export interface ExportDoc {
  id: string;
  label: string;
  filename: string;
  text: string;
  note: string;
}

/** Tabbed code viewer with copy + download, for generated configuration and documents. */
export function CodeTabs({ docs, maxHeight = 420 }: { docs: ExportDoc[]; maxHeight?: number }) {
  const [on, setOn] = useState(docs[0]?.id);
  const doc = docs.find((d) => d.id === on) ?? docs[0];
  if (!doc) return null;
  const lines = doc.text.replace(/\n$/, "").split("\n");
  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-5 py-3">
        {docs.length > 1 && (
          <div className="seg" role="tablist" aria-label="Export format">
            {docs.map((d) => (
              <button key={d.id} type="button" role="tab" aria-selected={d.id === doc.id} data-on={d.id === doc.id} onClick={() => setOn(d.id)}>
                {d.label}
              </button>
            ))}
          </div>
        )}
        <span className="text-[12px] text-ink-3">{doc.note}</span>
        <span className="ml-auto flex items-center gap-1.5">
          <DownloadButton text={doc.text} filename={doc.filename} />
          <CopyButton text={doc.text} />
        </span>
      </div>
      <pre className="mono overflow-auto bg-surface-2 py-3 text-[12px] leading-[1.7] text-ink-2" style={{ maxHeight }} tabIndex={0} aria-label={`${doc.label} source`}>
        {lines.map((l, i) => (
          <div key={i} className="grid grid-cols-[44px_1fr] pr-5">
            <span className="select-none pr-3 text-right text-ink-4">{i + 1}</span>
            <span className={/^\s*#/.test(l) ? "text-ink-4" : /^(\s*-\s)?[A-Za-z_]+:/.test(l) ? "text-ink" : undefined}>{l || " "}</span>
          </div>
        ))}
      </pre>
    </div>
  );
}
