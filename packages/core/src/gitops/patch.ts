// Field-level manifest patching (R11 "field-level change"): JSON manifests only in v1. Pure.
// Leaf rules match demo-mesh `flattenObject` (runtime/changes.mjs) and `leafPath`/`typed` (runtime/remediator.mjs):
// `spec` is flattened without its prefix, metadata contributes only labels/annotations, apiVersion/kind are skipped,
// arrays index as `x[0]`, empty containers read "[]"/"{}", ConfigMap `data.<key.with.dots>` is one key.
// Patching rewrites only the changed scalar's bytes in the original text when it can, so the formatting, key order
// and every untouched byte stay as they were; structural edits (add/delete) re-serialise with the file's own indent.
import { digestOf } from "../remediation/types";
import type { RevertAnalysis } from "../remediation/revertConflict";

export interface FieldChange {
  field: string;
  from: string;
  to: string;
}

export type PatchResult =
  | { ok: true; content: string; applied: FieldChange[] }
  | { ok: false; code: "INVALID_JSON" | "FIELD_MISMATCH" | "FIELD_NOT_FOUND" | "NO_CHANGE"; message: string; field?: string; actual?: string };

/** The value of a field that does not exist; as a `to` it deletes the field. */
export const ABSENT = "(absent)";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Key = string | number;

export function flattenMeshObject(obj: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) {
      if (v.length === 0) out[path] = "[]";
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
    } else if (v !== null && typeof v === "object") {
      const keys = Object.keys(v as object);
      if (keys.length === 0 && path) out[path] = "{}";
      for (const k of keys) walk((v as Record<string, unknown>)[k], path ? `${path}.${k}` : k);
    } else if (path) {
      out[path] = v === null ? "null" : String(v);
    }
  };
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (k === "apiVersion" || k === "kind") continue;
    if (k === "metadata") {
      if (v && typeof v === "object") {
        const m = v as Record<string, unknown>;
        if (m.labels) walk(m.labels, "metadata.labels");
        if (m.annotations) walk(m.annotations, "metadata.annotations");
      }
      continue;
    }
    if (k === "spec") walk(v, "");
    else walk(v, k);
  }
  return out;
}

function splitParts(f: string): Key[] {
  const out: Key[] = [];
  for (const part of f.split(".")) {
    const m = /^([^[\]]*)((?:\[\d+\])*)$/.exec(part);
    if (!m) {
      out.push(part);
      continue;
    }
    if (m[1]) out.push(m[1]);
    for (const idx of m[2].matchAll(/\[(\d+)\]/g)) out.push(Number(idx[1]));
  }
  return out;
}

/** Object path of a flattened field (inverse of flattenMeshObject for one leaf). */
export function leafPathOf(obj: unknown, field: string): Key[] {
  const o = (obj && typeof obj === "object" ? obj : {}) as Record<string, unknown>;
  const meta = /^metadata\.(labels|annotations)\.(.+)$/.exec(field);
  if (meta) return ["metadata", meta[1], meta[2]];
  const data = /^data\.(.+)$/.exec(field);
  if (data && (o.kind === "ConfigMap" || (o.data !== undefined && o.spec === undefined))) return ["data", data[1]];
  let f = field;
  if (f.startsWith("spec.")) return ["spec", ...splitParts(f.slice(5))];
  const parts = splitParts(f);
  const first = parts[0];
  // A top-level key outside spec (flattenObject walks it under its own name) when spec does not hold that key.
  const spec = o.spec && typeof o.spec === "object" ? (o.spec as Record<string, unknown>) : undefined;
  if (typeof first === "string" && !["apiVersion", "kind", "metadata", "spec"].includes(first) && first in o && !(spec && first in spec)) return parts;
  if (spec === undefined && o.spec === undefined && typeof first === "string" && first in o) return parts;
  return ["spec", ...parts];
}

function getAt(obj: unknown, path: Key[]): unknown {
  let v: unknown = obj;
  for (const k of path) {
    if (v === null || typeof v !== "object") return undefined;
    v = (v as Record<string, unknown>)[k as string];
  }
  return v;
}

function setAt(obj: Record<string, Json>, path: Key[], value: Json): void {
  let v: Record<string, Json> | Json[] = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i];
    const cur = (v as Record<string, Json>)[k as string];
    if (cur === null || typeof cur !== "object") (v as Record<string, Json>)[k as string] = typeof path[i + 1] === "number" ? [] : {};
    v = (v as Record<string, Json>)[k as string] as Record<string, Json>;
  }
  (v as Record<string, Json>)[path[path.length - 1] as string] = value;
}

function deleteAt(obj: unknown, path: Key[]): void {
  const parent = getAt(obj, path.slice(0, -1));
  if (parent === null || typeof parent !== "object") return;
  const k = path[path.length - 1];
  if (Array.isArray(parent) && typeof k === "number") parent.splice(k, 1);
  else delete (parent as Record<string, unknown>)[k as string];
}

/** The JSON value for `s`: the current leaf's type, else inferred (never for ConfigMap data). */
function typed(s: string, current: unknown, field: string): Json {
  if (typeof current === "number") {
    const n = Number(s);
    return Number.isFinite(n) && s.trim() !== "" ? n : s;
  }
  if (typeof current === "boolean") return s === "true" ? true : s === "false" ? false : s;
  if (typeof current === "string") return s;
  if (/^data\./.test(field)) return s;
  if (s === "null") return null;
  if (s === "[]") return [];
  if (s === "{}") return {};
  if (s === "true" || s === "false") return s === "true";
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

// ---- span-recording JSON scanner: byte ranges of every scalar leaf, so one value can be replaced in place ----

class Scanner {
  i = 0;
  spans = new Map<string, [number, number]>();
  constructor(private readonly s: string) {}
  private ws() {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
  }
  private str(): string {
    const start = this.i;
    this.i++;
    while (this.i < this.s.length && this.s[this.i] !== '"') this.i += this.s[this.i] === "\\" ? 2 : 1;
    this.i++;
    return JSON.parse(this.s.slice(start, this.i)) as string;
  }
  value(path: Key[]): void {
    this.ws();
    const c = this.s[this.i];
    if (c === "{") {
      this.i++;
      this.ws();
      if (this.s[this.i] === "}") {
        this.i++;
        return;
      }
      for (;;) {
        this.ws();
        const k = this.str();
        this.ws();
        this.i++; // :
        this.value([...path, k]);
        this.ws();
        if (this.s[this.i++] === "}") return;
      }
    }
    if (c === "[") {
      this.i++;
      this.ws();
      if (this.s[this.i] === "]") {
        this.i++;
        return;
      }
      for (let n = 0; ; n++) {
        this.value([...path, n]);
        this.ws();
        if (this.s[this.i++] === "]") return;
      }
    }
    const start = this.i;
    if (c === '"') this.str();
    else while (this.i < this.s.length && !/[\s,\]}]/.test(this.s[this.i])) this.i++;
    this.spans.set(JSON.stringify(path), [start, this.i]);
  }
}

function detectIndent(text: string): string | number {
  const m = /\n([ \t]+)\S/.exec(text);
  if (!m) return 2;
  return m[1].startsWith("\t") ? "\t" : m[1].length;
}

/**
 * Apply field changes to a JSON manifest. Keeps JSON types (a number stays a number) and, for scalar replacements,
 * every other byte of the file. A `to` of "(absent)" deletes the field. With `requireFrom`, every field must
 * currently read `from` ("(absent)" = missing), else FIELD_MISMATCH / FIELD_NOT_FOUND: Git changed since the plan.
 * Changes whose field already reads `to` are skipped (idempotent); NO_CHANGE when nothing is left to do.
 */
export function patchMeshObject(content: string, changes: FieldChange[], opts: { requireFrom?: boolean } = {}): PatchResult {
  const bom = content.startsWith("﻿") ? "﻿" : "";
  const text = bom ? content.slice(1) : content;
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    return { ok: false, code: "INVALID_JSON", message: `not valid JSON: ${(e as Error).message}` };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, code: "INVALID_JSON", message: "a manifest must be a JSON object" };
  const seen = new Set<string>();
  for (const c of changes) {
    if (seen.has(c.field)) return { ok: false, code: "FIELD_MISMATCH", message: `${c.field} is changed twice in one patch`, field: c.field };
    seen.add(c.field);
  }
  const flat = flattenMeshObject(obj);
  const todo: FieldChange[] = [];
  for (const c of changes) {
    const actual = flat[c.field] ?? ABSENT;
    if (opts.requireFrom && actual !== c.from) {
      if (actual === ABSENT) return { ok: false, code: "FIELD_NOT_FOUND", message: `${c.field} does not exist (expected ${c.from}): Git changed since the plan`, field: c.field, actual };
      return { ok: false, code: "FIELD_MISMATCH", message: `${c.field} is ${actual}, expected ${c.from}: Git changed since the plan`, field: c.field, actual };
    }
    if (actual === c.to) continue;
    const path = leafPathOf(obj, c.field);
    const cur = getAt(obj, path);
    const isContainer = cur !== null && typeof cur === "object" && Object.keys(cur as object).length > 0;
    if (isContainer) return { ok: false, code: "FIELD_NOT_FOUND", message: `${c.field} is not a leaf (it holds an object or array)`, field: c.field, actual };
    todo.push({ field: c.field, from: actual, to: c.to });
  }
  if (todo.length === 0) return { ok: false, code: "NO_CHANGE", message: "every field already has its target value" };

  const next = JSON.parse(text) as Record<string, Json>;
  let structural = false;
  const replacements: { start: number; end: number; text: string }[] = [];
  const scan = new Scanner(text);
  scan.value([]);
  // Deletions last and from the highest array index down, so indices of earlier deletions stay valid.
  const lastIndex = (f: string) => {
    const p = leafPathOf(obj, f);
    const k = p[p.length - 1];
    return typeof k === "number" ? k : -1;
  };
  const ordered = [...todo].sort((a, b) => Number(a.to === ABSENT) - Number(b.to === ABSENT) || (a.to === ABSENT ? lastIndex(b.field) - lastIndex(a.field) : 0));
  for (const c of ordered) {
    const path = leafPathOf(obj, c.field);
    if (c.to === ABSENT) {
      deleteAt(next, path);
      structural = true;
      continue;
    }
    const cur = getAt(obj, path);
    const value = typed(c.to, cur, c.field);
    setAt(next, path, value);
    const span = scan.spans.get(JSON.stringify(path));
    if (span && (value === null || typeof value !== "object")) replacements.push({ start: span[0], end: span[1], text: JSON.stringify(value) });
    else structural = true;
  }
  const nextFlat = flattenMeshObject(next);
  for (const c of todo) {
    if ((nextFlat[c.field] ?? ABSENT) !== c.to) {
      return { ok: false, code: "FIELD_NOT_FOUND", message: `could not set ${c.field} to ${c.to} (got ${nextFlat[c.field] ?? ABSENT})`, field: c.field };
    }
  }
  let out: string;
  if (!structural) {
    out = text;
    for (const r of replacements.sort((a, b) => b.start - a.start)) out = out.slice(0, r.start) + r.text + out.slice(r.end);
  } else {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const trailing = /\r?\n$/.test(text) ? eol : "";
    out = JSON.stringify(next, null, detectIndent(text)).replace(/\n/g, eol) + trailing;
  }
  return { ok: true, content: bom + out, applied: todo };
}

/** The changes that undo `changes` (reverse order, from/to swapped). invertChanges(invertChanges(x)) equals x. */
export function invertChanges(changes: FieldChange[]): FieldChange[] {
  return [...changes].reverse().map((c) => ({ field: c.field, from: c.to, to: c.from }));
}

/** What a merge approval binds to (with the head SHA): the file, the exact field changes and the base commit. */
export function diffDigestOf(path: string, changes: FieldChange[], baseSha: string): string {
  return digestOf({ path, changes: changes.map((c) => ({ field: c.field, from: c.from, to: c.to })), baseSha });
}

/** Quote untrusted text (commit messages, PR text, authors) for a PR body: inert markdown, no mentions, one block. */
export function quoteUntrusted(text: string, maxLen = 500): string {
  const clipped = text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
  const inert = clipped
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/([\\`*_{}[\]()#+!|<>~])/g, "\\$1")
    .replace(/@/g, "@​");
  return inert
    .split(/\r?\n/)
    .map((l) => `> ${l}`)
    .join("\n");
}

export type GitOpsChangePlan =
  | {
      ok: true;
      strategy: "commit_revert" | "field_forward_fix";
      changes: FieldChange[];
      causeCommit: string;
      /** Fields the cause commit changed that are not causes; left alone (field-level, never a whole-commit revert). */
      untouched: string[];
      title: string;
      body: string;
      evidence: string[];
    }
  | {
      ok: false;
      code: "NO_FIELD_CHANGE" | "HUMAN_DECISION_REQUIRED" | "PRECONDITION_FAILED";
      message: string;
      /** For HUMAN_DECISION_REQUIRED: the forward-fix with explicit values a human may approve as a new plan. */
      proposal?: FieldChange[];
      evidence: string[];
    };

/**
 * R11 at execute time, against the REAL head file: decide revert vs field-level forward-fix and the exact field
 * changes. The revert is "clean" only when the history analysis AND the real `git revert` dry-run (when the provider
 * has one) agree. A conflicting revert is never resolved by hand: only the causing fields are set back, from the
 * values Git holds now. A later commit that changed a causing field itself (analysis.decisions) or a conflict that
 * leaves no field change escalates instead.
 */
export function planGitOpsChange(i: {
  analysis: RevertAnalysis;
  dryRun: { clean: boolean; detail: string; conflictedPaths: string[] } | null;
  headContent: string;
}): GitOpsChangePlan {
  const a = i.analysis;
  const evidence = [...a.explanation];
  if (i.dryRun) evidence.push(`git revert ${a.causeCommit} dry-run: ${i.dryRun.clean ? "clean" : "conflict"}${i.dryRun.detail ? ` (${i.dryRun.detail})` : ""}`);
  let flat: Record<string, string>;
  try {
    flat = flattenMeshObject(JSON.parse(i.headContent.replace(/^﻿/, "")));
  } catch (e) {
    return { ok: false, code: "PRECONDITION_FAILED", message: `${a.path} at the target branch head is not valid JSON: ${(e as Error).message}`, evidence };
  }
  const changes: FieldChange[] = a.causingFields
    .map((c) => ({ field: c.field, from: flat[c.field] ?? ABSENT, to: c.restoreTo }))
    .filter((c) => c.from !== c.to);
  const clean = a.revertApplies && (i.dryRun ? i.dryRun.clean : true);
  const strategy = clean ? "commit_revert" : "field_forward_fix";
  if (changes.length === 0) {
    return {
      ok: false,
      code: "NO_FIELD_CHANGE",
      message: clean
        ? `${a.objectRef} already holds the pre-${a.causeCommit} value(s) at the branch head: nothing to revert`
        : `reverting ${a.causeCommit} conflicts and no field-level change remains to make (the head already has the old value): a human must look`,
      evidence,
    };
  }
  const laterChangedCause = a.causingFields.filter((c) => (flat[c.field] ?? ABSENT) !== c.badValue).map((c) => `${c.field} is ${flat[c.field] ?? ABSENT} at the head, not ${c.badValue} as ${a.causeCommit} set it`);
  const decisions = [...a.decisions, ...laterChangedCause.filter((d) => !a.decisions.some((x) => x.startsWith(d.split(" ")[0])))];
  if (decisions.length) {
    return {
      ok: false,
      code: "HUMAN_DECISION_REQUIRED",
      message: `a later commit changed a causing field itself; restoring it would override that change: ${decisions.join(" ")}`,
      proposal: changes,
      evidence: [...evidence, ...decisions],
    };
  }
  const check = patchMeshObject(i.headContent, changes, { requireFrom: true });
  if (!check.ok) return { ok: false, code: "PRECONDITION_FAILED", message: check.message, evidence };
  const causing = new Set(a.causingFields.map((c) => c.field));
  const untouched = a.patch.untouched.map((u) => u.field).filter((f) => !causing.has(f));
  const short = (f: string) => f.split(".").pop();
  const title =
    strategy === "commit_revert"
      ? `Revert ${a.causeCommit.slice(0, 12)} (field-level): restore ${changes.map((c) => `${short(c.field)} ${c.to}`).join(", ")} on ${a.objectRef}`
      : `Forward-fix ${a.objectRef}: restore ${changes.map((c) => `${short(c.field)} ${c.to}`).join(", ")} (revert of ${a.causeCommit.slice(0, 12)} conflicts)`;
  const body = [
    strategy === "commit_revert"
      ? `Field-level revert of ${a.causeCommit}: only the causing field(s) are set back.`
      : `git revert ${a.causeCommit} conflicts with later commits. This PR does not resolve the conflict by hand; it sets only the causing field(s) back on top of the current head:`,
    ...changes.map((c) => `- \`${c.field}\`: ${c.from} → ${c.to}`),
    ...(untouched.length ? [`Left alone (changed by ${a.causeCommit} but not a cause): ${untouched.join(", ")}`] : []),
    ...(a.patch.preserved.length ? [`Kept (later changes): ${a.patch.preserved.map((p) => `${p.field} = ${p.value} (${p.commitSha})`).join("; ")}`] : []),
    "",
    "Analysis:",
    ...evidence.map((e) => `- ${e}`),
    "",
    "Requires approval by a named human and a green CI before merge.",
  ].join("\n");
  return { ok: true, strategy, changes, causeCommit: a.causeCommit, untouched, title, body, evidence };
}
