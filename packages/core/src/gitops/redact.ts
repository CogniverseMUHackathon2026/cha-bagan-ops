// Secret handling for repository content: analysis output, findings, diffs and logs never carry a secret's value.
// A field is secret-looking by key name (password, token, apiKey, private key ...) or by value shape (PEM block,
// well-known token prefixes, long high-entropy strings). Its value is replaced by a fixed marker.

export const REDACTED = "«redacted»";

const SECRET_KEY = /(^|[._-])(pass(word|wd)?|secret|token|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|credentials?|auth[_-]?token|access[_-]?key)$/i;
const SECRET_VALUE = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
];

/** The last segment of a field path, without list indexes. */
const leafKey = (field: string) => (field.split(".").pop() ?? field).replace(/\[\d+\]/g, "");

export function isSecretKey(field: string): boolean {
  return SECRET_KEY.test(leafKey(field));
}

export function looksSecret(value: string): boolean {
  return SECRET_VALUE.some((re) => re.test(value));
}

/** A value safe to show: redacted when its key or its shape says secret. References (${VAR}, secretKeyRef) are kept. */
export function safeValue(field: string, value: string | null): string | null {
  if (value === null || value === "") return value;
  if (/^\$\{[^}]+\}$|^\{\{.*\}\}$/.test(value.trim())) return value; // a template/env reference, not a secret
  if (isSecretKey(field) || looksSecret(value)) return REDACTED;
  return value;
}

/** Redacts secret-shaped substrings inside free text (log lines, commit messages, file previews). */
export function redactText(text: string): string {
  let out = text;
  for (const re of SECRET_VALUE) out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), REDACTED);
  // key: value / key=value pairs whose key is secret-looking
  out = out.replace(/^(\s*-?\s*["']?([\w.-]+)["']?\s*[:=]\s*)(["']?)([^\s"'#][^#\n]*?)\3(\s*(#.*)?)$/gm, (all, lead, key, q, val, tail) =>
    SECRET_KEY.test(String(key)) && !/^\$\{|^\{\{|^secretKeyRef|^valueFrom/.test(String(val).trim()) && String(val).trim() !== "" ? `${lead}${q}${REDACTED}${q}${tail ?? ""}` : all,
  );
  return out;
}
