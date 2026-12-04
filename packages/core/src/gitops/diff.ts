// Field-level configuration diffs (R10 change detection, R11 field-level revert conflicts) and a bounded unified
// line diff for the diff viewer. Objects are matched by kind/namespace/name, so a moved or reformatted file does not
// look like a change; only fields whose values differ are reported.

import { asString, flatten, lineOf, objectKey, type ManifestObject, type Scalar } from "./model";

export interface FieldDiff {
  objectKey: string;
  objectKind: string;
  objectName: string;
  namespace: string;
  path: string;
  field: string;
  change: "added" | "removed" | "modified";
  before: string | null;
  after: string | null;
  /** Line in the "after" file (or the "before" file for a removal). */
  line: number;
}

const IGNORED = /^(metadata\.(resourceVersion|generation|uid|creationTimestamp|managedFields)|status)(\.|\[|$)/;

/** Fields that differ between two snapshots of a set of objects. */
export function diffObjects(before: ManifestObject[], after: ManifestObject[]): FieldDiff[] {
  const b = new Map(before.map((o) => [objectKey(o), o]));
  const a = new Map(after.map((o) => [objectKey(o), o]));
  const out: FieldDiff[] = [];
  for (const key of new Set([...b.keys(), ...a.keys()])) {
    const ob = b.get(key);
    const oa = a.get(key);
    const ref = (oa ?? ob)!;
    const fb: Record<string, Scalar> = ob ? flatten(ob.value) : {};
    const fa: Record<string, Scalar> = oa ? flatten(oa.value) : {};
    for (const field of new Set([...Object.keys(fb), ...Object.keys(fa)])) {
      if (IGNORED.test(field)) continue;
      const vb = field in fb ? asString(fb[field]) : null;
      const va = field in fa ? asString(fa[field]) : null;
      if (vb === va) continue;
      out.push({
        objectKey: key,
        objectKind: ref.kind ?? "?",
        objectName: ref.name ?? "?",
        namespace: ref.namespace,
        path: ref.path,
        field,
        change: vb === null ? "added" : va === null ? "removed" : "modified",
        before: vb,
        after: va,
        line: oa ? lineOf(oa.lines, field) : lineOf(ob!.lines, field),
      });
    }
  }
  return out.sort((x, y) => x.path.localeCompare(y.path) || x.line - y.line || x.field.localeCompare(y.field));
}

/** A field path relative to `spec` (the R10 ConfigRevision convention): spec.trafficPolicy.x → trafficPolicy.x. */
export const specRelative = (field: string) => (field.startsWith("spec.") ? field.slice(5) : field);

export interface DiffLine {
  op: " " | "-" | "+";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface UnifiedDiff {
  path: string;
  hunks: { header: string; lines: DiffLine[] }[];
  added: number;
  removed: number;
  /** True when the inputs were too large to diff line by line; the caller shows the field diff instead. */
  truncated: boolean;
}

const MAX_DIFF_LINES = 4000;

/** Line diff (LCS) with `context` lines around each change, bounded to MAX_DIFF_LINES per side. */
export function unifiedDiff(path: string, oldText: string, newText: string, context = 3): UnifiedDiff {
  const a = oldText === "" ? [] : oldText.replace(/\r\n/g, "\n").split("\n");
  const b = newText === "" ? [] : newText.replace(/\r\n/g, "\n").split("\n");
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES || a.length * b.length > 4_000_000) {
    return { path, hunks: [], added: 0, removed: 0, truncated: true };
  }
  // LCS table over the trimmed middle (common prefix/suffix stripped first).
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  const n = am.length;
  const m = bm.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const all: DiffLine[] = [];
  for (let k = 0; k < pre; k++) all.push({ op: " ", text: a[k], oldLine: k + 1, newLine: k + 1 });
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && am[i] === bm[j]) {
      all.push({ op: " ", text: am[i], oldLine: pre + i + 1, newLine: pre + j + 1 });
      i++;
      j++;
    } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
      all.push({ op: "+", text: bm[j], oldLine: null, newLine: pre + j + 1 });
      j++;
    } else {
      all.push({ op: "-", text: am[i], oldLine: pre + i + 1, newLine: null });
      i++;
    }
  }
  for (let k = 0; k < suf; k++) all.push({ op: " ", text: a[a.length - suf + k], oldLine: a.length - suf + k + 1, newLine: b.length - suf + k + 1 });

  const hunks: UnifiedDiff["hunks"] = [];
  let idx = 0;
  while (idx < all.length) {
    while (idx < all.length && all[idx].op === " ") idx++;
    if (idx >= all.length) break;
    const start = Math.max(0, idx - context);
    let end = idx;
    let lastChange = idx;
    while (end < all.length && end - lastChange <= context * 2) {
      if (all[end].op !== " ") lastChange = end;
      end++;
    }
    end = Math.min(all.length, lastChange + context + 1);
    const lines = all.slice(start, end);
    const o0 = lines.find((l) => l.oldLine !== null)?.oldLine ?? 0;
    const n0 = lines.find((l) => l.newLine !== null)?.newLine ?? 0;
    const oc = lines.filter((l) => l.op !== "+").length;
    const nc = lines.filter((l) => l.op !== "-").length;
    hunks.push({ header: `@@ -${o0},${oc} +${n0},${nc} @@`, lines });
    idx = end;
  }
  return { path, hunks, added: all.filter((l) => l.op === "+").length, removed: all.filter((l) => l.op === "-").length, truncated: false };
}

/** The unified diff as text (git-style), for PR bodies and downloads. */
export function renderUnifiedDiff(d: UnifiedDiff): string {
  if (d.truncated) return `--- a/${d.path}\n+++ b/${d.path}\n(diff too large to render; see the field-level diff)\n`;
  return [`--- a/${d.path}`, `+++ b/${d.path}`, ...d.hunks.flatMap((h) => [h.header, ...h.lines.map((l) => `${l.op}${l.text}`)])].join("\n") + "\n";
}
