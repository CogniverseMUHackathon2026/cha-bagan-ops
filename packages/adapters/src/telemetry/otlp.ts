// Minimal OTLP/HTTP JSON exporter (plain fetch, no SDK). Used to push fixture telemetry into the
// OpenTelemetry Collector. Failed batches are never silently lost: they are spooled to disk and can
// be flushed exactly once when the collector is back (no double counting: each record keeps its
// original timestamp and id, and only batches that were NOT accepted are re-sent).
// A batch the collector refuses for good (non-retryable HTTP 4xx, e.g. 400 malformed or 413 too large) is not
// spooled — re-sending it can never succeed and would block every batch behind it. It goes to a dead-letter
// folder (kept for inspection, never re-sent automatically) and is logged.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpCallError, ResilientHttp } from "../resilience";

export type Signal = "traces" | "metrics" | "logs";
export type AttrValue = string | number | boolean;

// ---------- OTLP JSON shapes (only the parts we emit) ----------

export interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
}
export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export const ns = (ms: number) => (BigInt(Math.round(ms)) * BigInt(1_000_000)).toString();

export function otlpAttrs(o: Record<string, AttrValue | undefined | null>): OtlpKeyValue[] {
  const out: OtlpKeyValue[] = [];
  for (const [key, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "boolean") out.push({ key, value: { boolValue: v } });
    else if (typeof v === "number") out.push({ key, value: Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v } });
    else out.push({ key, value: { stringValue: v } });
  }
  return out;
}

/** Reads an OTLP JSON attribute list back into a plain record (handles Tempo's output too). */
export function fromOtlpAttrs(list: Array<{ key: string; value?: Record<string, unknown> }> | undefined): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {};
  for (const kv of list ?? []) {
    const v = kv.value ?? {};
    if ("stringValue" in v) out[kv.key] = String(v.stringValue);
    else if ("intValue" in v) out[kv.key] = Number(v.intValue);
    else if ("doubleValue" in v) out[kv.key] = Number(v.doubleValue);
    else if ("boolValue" in v) out[kv.key] = Boolean(v.boolValue);
  }
  return out;
}

export const SPAN_KIND = { INTERNAL: 1, SERVER: 2, CLIENT: 3, PRODUCER: 4, CONSUMER: 5 } as const;

export function severityNumber(level: string): number {
  switch (level.toLowerCase()) {
    case "trace":
      return 1;
    case "debug":
      return 5;
    case "info":
      return 9;
    case "warn":
    case "warning":
      return 13;
    case "error":
      return 17;
    case "fatal":
    case "critical":
      return 21;
    default:
      return 0;
  }
}

// ---------- deterministic id mapping (shared by replay and the live adapters) ----------

/**
 * Every replay run gets its own id space so two runs of the same scenario never merge in Tempo.
 * The original fixture id is kept on the record (ops.orig_*) so the live adapter can translate back.
 */
export function runTraceId(runKey: string, traceId: string): string {
  return createHash("sha256").update(`${runKey}|trace|${traceId}`).digest("hex").slice(0, 32);
}
export function runSpanId(runKey: string, spanId: string): string {
  return createHash("sha256").update(`${runKey}|span|${spanId}`).digest("hex").slice(0, 16);
}

/** Tempo returns ids base64-encoded in its JSON; OTLP/JSON uses hex. Accept either. */
export function idToHex(id: string | undefined, bytes: 8 | 16): string | undefined {
  if (!id) return undefined;
  if (new RegExp(`^[0-9a-f]{${bytes * 2}}$`, "i").test(id)) return id.toLowerCase();
  try {
    const hex = Buffer.from(id, "base64").toString("hex");
    return hex.length === bytes * 2 ? hex : undefined;
  } catch {
    return undefined;
  }
}

// ---------- exporter ----------

export interface ExportResult {
  signal: Signal;
  ok: boolean;
  status: number | null;
  error?: string;
  spooled?: string;
  /** Set when the collector refused the batch for good: where it was parked (or "" when no folder is configured). */
  deadLettered?: string;
  records: number;
}

export interface OtlpExporterOptions {
  endpoint?: string; // default http://localhost:4318
  spoolDir?: string; // where undelivered batches go; omit to disable spooling
  /** Where batches the collector refuses for good go (default: <spoolDir>/dead-letter). */
  deadLetterDir?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Where dead-letter notices are logged (default console.warn). */
  log?: (message: string) => void;
}

/** A refusal that re-sending cannot fix: the collector answered with a non-retryable HTTP status (4xx except 429). */
const isPermanent = (e: unknown) => e instanceof HttpCallError && e.kind === "http" && !e.retryable;

export class OtlpHttpJsonExporter {
  readonly endpoint: string;
  readonly http: ResilientHttp;

  constructor(private readonly opts: OtlpExporterOptions = {}) {
    this.endpoint = (opts.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318").replace(/\/$/, "");
    this.http = new ResilientHttp("otel-collector", {
      timeoutMs: opts.timeoutMs ?? 5_000,
      retriesPerCall: 2,
      failureThreshold: 3,
      cooldownMs: 10_000,
      maxConcurrent: 4,
      maxCallsPerMinute: 10_000,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
  }

  private get deadLetterDir(): string | undefined {
    return this.opts.deadLetterDir ?? (this.opts.spoolDir ? join(this.opts.spoolDir, "dead-letter") : undefined);
  }

  private log(message: string) {
    (this.opts.log ?? ((m: string) => console.warn(m)))(message);
  }

  /** Parks a batch the collector refused for good; returns its path ("" when no folder is configured). */
  private deadLetter(signal: Signal, body: unknown, records: number, err: HttpCallError, fromFile?: string): string {
    const dir = this.deadLetterDir;
    let where = "";
    if (dir) {
      mkdirSync(dir, { recursive: true });
      const json = JSON.stringify({ signal, records, body, status: err.status, error: err.message, deadLetteredAtMs: Date.now() });
      where = join(dir, `${Date.now()}-${signal}-${createHash("sha1").update(json).digest("hex").slice(0, 12)}.json`);
      writeFileSync(where, json);
      if (fromFile) rmSync(fromFile);
    }
    this.log(`otlp: ${signal} batch of ${records} record(s) refused by the collector (${err.message.slice(0, 200)}); not retryable — ${where ? `moved to dead-letter ${where}` : "dropped (no dead-letter folder configured)"}`);
    return where;
  }

  async export(signal: Signal, body: unknown, records: number): Promise<ExportResult> {
    try {
      const res = await this.http.request(`${this.endpoint}/v1/${signal}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      // A partial success with rejected items is a real loss; surface it.
      const partial = safeJson(text)?.partialSuccess as { rejectedSpans?: string; rejectedLogRecords?: string; rejectedDataPoints?: string; errorMessage?: string } | undefined;
      const rejected = Number(partial?.rejectedSpans ?? partial?.rejectedLogRecords ?? partial?.rejectedDataPoints ?? 0);
      if (rejected > 0) return { signal, ok: false, status: res.status, error: `collector rejected ${rejected}: ${partial?.errorMessage ?? ""}`, records };
      return { signal, ok: true, status: res.status, records };
    } catch (e) {
      const err = e instanceof HttpCallError ? e : new HttpCallError(String(e), null, true, "network");
      if (isPermanent(err)) {
        return { signal, ok: false, status: err.status, error: err.message, deadLettered: this.deadLetter(signal, body, records, err), records };
      }
      const spooled = this.spool(signal, body, records);
      return { signal, ok: false, status: err.status, error: err.message, spooled, records };
    }
  }

  private spool(signal: Signal, body: unknown, records: number): string | undefined {
    if (!this.opts.spoolDir) return undefined;
    mkdirSync(this.opts.spoolDir, { recursive: true });
    const json = JSON.stringify({ signal, records, body });
    // Content-addressed: spooling the same batch twice yields one file (cannot double-send).
    const name = `${Date.now()}-${signal}-${createHash("sha1").update(json).digest("hex").slice(0, 12)}.json`;
    const existing = readdirSync(this.opts.spoolDir).find((f) => f.endsWith(name.slice(name.indexOf("-") + 1)));
    if (existing) return join(this.opts.spoolDir, existing);
    const file = join(this.opts.spoolDir, name);
    writeFileSync(file, json);
    return file;
  }

  /**
   * Re-sends spooled batches in order; a batch file is deleted only after the collector accepted it. A batch the
   * collector refuses for good (or an unreadable file) moves to the dead-letter folder instead of blocking the rest.
   */
  async flushSpool(): Promise<{ sent: number; failed: number; records: number; deadLettered: number }> {
    const dir = this.opts.spoolDir;
    if (!dir || !existsSync(dir)) return { sent: 0, failed: 0, records: 0, deadLettered: 0 };
    let sent = 0;
    let failed = 0;
    let records = 0;
    let deadLettered = 0;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
      const file = join(dir, f);
      let batch: { signal: Signal; body: unknown; records: number };
      try {
        batch = JSON.parse(readFileSync(file, "utf-8"));
      } catch (e) {
        const dl = this.deadLetterDir;
        if (dl) {
          mkdirSync(dl, { recursive: true });
          renameSync(file, join(dl, f));
        }
        this.log(`otlp: spooled batch ${f} is unreadable (${e instanceof Error ? e.message : String(e)}); ${dl ? `moved to dead-letter ${join(dl, f)}` : "left in place"}`);
        if (!dl) break;
        deadLettered++;
        continue;
      }
      const { signal, body, records: n } = batch;
      try {
        await this.http.request(`${this.endpoint}/v1/${signal}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        rmSync(file);
        sent++;
        records += n;
      } catch (e) {
        if (isPermanent(e)) {
          // Re-sending can never succeed: park it and go on with the next batch.
          const where = this.deadLetter(signal, body, n, e as HttpCallError, file);
          if (where) {
            deadLettered++;
            continue;
          }
        }
        failed++;
        break; // keep order: stop at the first (transient) failure, retry later
      }
    }
    return { sent, failed, records, deadLettered };
  }

  spoolCount(): number {
    const dir = this.opts.spoolDir;
    return dir && existsSync(dir) ? readdirSync(dir).filter((x) => x.endsWith(".json")).length : 0;
  }
}

function safeJson(text: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
