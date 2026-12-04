// YAML text helpers: a deterministic emitter (for generated manifests) and a surgical scalar patch (for fix PRs).
// The patch edits one value on its own line and keeps everything else (comments, quoting, ordering, other fields)
// byte for byte, so a remediation PR is the minimal one-line diff a reviewer can check at a glance.

import { GitAccessError } from "@ops/core";
import { resolvePlain } from "./yaml";

const needsQuote = (s: string) => s === "" || /^[\s]|[\s]$|^[-?:,[\]{}#&*!|>'"%@`]|: | #/.test(s) || resolvePlain(s) !== s;

function scalar(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = String(v);
  return needsQuote(s) ? JSON.stringify(s) : s;
}

/** Emits plain data (maps, lists, scalars) as block YAML with 2-space indentation. */
export function toYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]\n`;
    return value
      .map((item) => {
        if (item && typeof item === "object" && !Array.isArray(item) && Object.keys(item).length) {
          const inner = toYaml(item, indent + 2);
          return `${pad}- ${inner.slice(indent + 2)}`;
        }
        if (Array.isArray(item) && item.length) return `${pad}-\n${toYaml(item, indent + 2)}`;
        return `${pad}- ${item && typeof item === "object" ? (Array.isArray(item) ? "[]" : "{}") : scalar(item)}\n`;
      })
      .join("");
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return `${pad}{}\n`;
    return entries
      .map(([k, v]) => {
        const key = needsQuote(k) ? JSON.stringify(k) : k;
        if (v && typeof v === "object" && (Array.isArray(v) ? v.length : Object.keys(v).length)) {
          return `${pad}${key}:\n${toYaml(v, Array.isArray(v) ? indent : indent + 2)}`;
        }
        return `${pad}${key}: ${v && typeof v === "object" ? (Array.isArray(v) ? "[]" : "{}") : scalar(v)}\n`;
      })
      .join("");
  }
  return `${pad}${scalar(value)}\n`;
}

/**
 * Replaces the scalar `from` with `to` for the key `leafKey` on line `line` (1-based). Refuses (409) when that line
 * does not hold `leafKey: from`: the file moved since the analysis, and a fix is never applied to a guess.
 */
export function patchScalarAtLine(text: string, line: number, leafKey: string, from: string, to: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const i = line - 1;
  const src = lines[i];
  if (src === undefined) throw new GitAccessError(409, "PATCH_LINE_MISSING", `line ${line} does not exist any more`);
  const key = leafKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^(\\s*(?:-\\s+)?["']?${key}["']?\\s*:\\s*)(["']?)([^"'#\\n]*?)\\2(\\s*(?:#.*)?)$`);
  // flow style on the line: {maxConnections: 20}
  const flowRe = new RegExp(`([{,]\\s*["']?${key}["']?\\s*:\\s*)(["']?)([^"',}#]*?)\\2(\\s*[,}])`);
  // Keep the scalar's type: an unquoted number stays an unquoted number; a plain string that would read as
  // another type once changed (e.g. "true", "200") gets quotes.
  const quoteFor = (orig: string) => orig || (typeof resolvePlain(from) === "string" && needsQuote(to) ? '"' : "");
  const m = re.exec(src);
  if (m && m[3].trim() === from) {
    const q = quoteFor(m[2]);
    lines[i] = `${m[1]}${q}${to}${q}${m[4]}`;
    return lines.join(eol);
  }
  const fm = flowRe.exec(src);
  if (fm && fm[3].trim() === from) {
    const q = quoteFor(fm[2]);
    lines[i] = src.slice(0, fm.index) + `${fm[1]}${q}${to}${q}${fm[4]}` + src.slice(fm.index + fm[0].length);
    return lines.join(eol);
  }
  throw new GitAccessError(409, "PATCH_VALUE_MOVED", `line ${line} no longer holds ${leafKey}: ${from}; re-run the analysis`);
}
