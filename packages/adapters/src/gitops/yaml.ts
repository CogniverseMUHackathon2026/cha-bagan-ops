// Bounded YAML/JSON reader for GitOps manifests (anti-corruption layer: repository text → the core's ParsedFile).
//
// Reads the YAML that Kubernetes/Istio/Helm/Kustomize/Argo manifests use: multi-document streams, block mappings and
// sequences (including "- key: value" items), plain/quoted scalars, single- and multi-line flow collections, literal
// and folded block scalars, comments. Every field path gets its line number. Scalars resolve like Kubernetes'
// yaml.v2 (YAML 1.1: yes/no/on/off are booleans), because that is how the API server reads the file.
//
// Not read (reported as kind "unsupported", never guessed): anchors (&), aliases (*), tags (!), complex keys (?),
// merge keys (<<). Errors carry the line. Files over the size limit are not parsed.

import type { ParsedDoc, ParsedFile, ParseError } from "@ops/core";

export const MAX_MANIFEST_BYTES = 512 * 1024;

interface Line {
  n: number;
  indent: number;
  /** Comment-stripped, right-trimmed text without indentation. */
  text: string;
  raw: string;
}

class YamlError extends Error {
  constructor(
    readonly line: number,
    message: string,
    readonly kind: "yaml" | "unsupported" = "yaml",
  ) {
    super(message);
  }
}

const joinPath = (prefix: string, key: string | number) => (typeof key === "number" ? `${prefix}[${key}]` : prefix ? `${prefix}.${key}` : key);

/** Strips a trailing comment (a # at line start or after whitespace, outside quotes). */
function stripComment(s: string): string {
  let q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) {
        if (q === "'" && s[i + 1] === "'") i++;
        else q = null;
      }
    } else if (c === '"' || c === "'") {
      // a quote only opens a quoted scalar at a token start
      const prev = s.slice(0, i).trimEnd();
      if (prev === "" || /[:\-[{,]$/.test(prev)) q = c;
    } else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i);
  }
  return s;
}

/** YAML 1.1 (yaml.v2) scalar resolution, as the Kubernetes API machinery reads plain scalars. */
export function resolvePlain(s: string): unknown {
  const t = s.trim();
  if (t === "" || t === "~" || /^(null|Null|NULL)$/.test(t)) return null;
  if (/^(y|Y|yes|Yes|YES|true|True|TRUE|on|On|ON)$/.test(t)) return true;
  if (/^(n|N|no|No|NO|false|False|FALSE|off|Off|OFF)$/.test(t)) return false;
  if (/^[-+]?(0|[1-9][0-9_]*)$/.test(t)) return Number(t.replace(/_/g, ""));
  if (/^0x[0-9a-fA-F_]+$/.test(t)) return parseInt(t.slice(2).replace(/_/g, ""), 16);
  if (/^0o?[0-7_]+$/.test(t) && t !== "0") return parseInt(t.replace(/^0o?/, "").replace(/_/g, ""), 8);
  if (/^[-+]?(\.[0-9]+|[0-9][0-9_]*(\.[0-9_]*)?)([eE][-+]?[0-9]+)?$/.test(t)) return Number(t.replace(/_/g, ""));
  if (/^[-+]?\.(inf|Inf|INF)$/.test(t)) return t.startsWith("-") ? -Infinity : Infinity;
  if (/^\.(nan|NaN|NAN)$/.test(t)) return NaN;
  return t;
}

function unquoteDouble(body: string, line: number): string {
  return body.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_m, e: string) => {
    switch (e[0]) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "0":
        return "\0";
      case "\\":
        return "\\";
      case '"':
        return '"';
      case "/":
        return "/";
      case " ":
        return " ";
      case "x":
      case "u":
      case "U":
        return String.fromCodePoint(parseInt(e.slice(1), 16));
      default:
        throw new YamlError(line, `invalid escape \\${e} in a double-quoted string`);
    }
  });
}

const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"[\]{},:&*!|>%@`-][^#]*?|-[^\s#][^#]*?)\s*:(?:\s+|$)/;

/** A mapping entry on this text: its key and the rest of the line after the colon, or null. */
function splitKey(text: string, line: number): { key: string; rest: string } | null {
  if (text.startsWith("? ")) throw new YamlError(line, "complex mapping keys (?) are not read by this analyser", "unsupported");
  const m = KEY_RE.exec(text);
  if (!m) return null;
  let key = m[1];
  if (key.startsWith('"')) key = unquoteDouble(key.slice(1, -1), line);
  else if (key.startsWith("'")) key = key.slice(1, -1).replace(/''/g, "'");
  else key = key.trim();
  if (key === "<<") throw new YamlError(line, "merge keys (<<) are not read by this analyser", "unsupported");
  return { key, rest: text.slice(m[0].length).trim() };
}

const isSeqItem = (text: string) => text === "-" || text.startsWith("- ");

class Parser {
  i = 0;
  constructor(
    private readonly lines: Line[],
    private readonly lineMap: Record<string, number>,
  ) {}

  private peek(): Line | undefined {
    while (this.i < this.lines.length && this.lines[this.i].text === "") this.i++;
    return this.lines[this.i];
  }

  parseNode(path: string, minIndent: number): unknown {
    const l = this.peek();
    if (!l || l.indent < minIndent) return null;
    if (isSeqItem(l.text)) return this.parseSeq(path, l.indent);
    if (splitKey(l.text, l.n)) return this.parseMap(path, l.indent);
    // A bare scalar or flow collection as a whole document/value.
    this.i++;
    return this.inlineValue(l.text, path, l.n, l.indent - 1);
  }

  parseMap(path: string, indent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    for (;;) {
      const l = this.peek();
      if (!l || l.indent < indent) break;
      if (l.indent > indent) throw new YamlError(l.n, `unexpected indentation (expected ${indent} spaces, found ${l.indent})`);
      if (isSeqItem(l.text)) throw new YamlError(l.n, "a sequence item where a mapping key was expected");
      const kv = splitKey(l.text, l.n);
      if (!kv) throw new YamlError(l.n, `expected "key: value", found "${l.text.slice(0, 60)}"`);
      if (Object.prototype.hasOwnProperty.call(obj, kv.key)) throw new YamlError(l.n, `duplicate key "${kv.key}"`);
      const child = joinPath(path, kv.key);
      this.lineMap[child] = l.n;
      this.i++;
      obj[kv.key] = this.valueAfterKey(kv.rest, child, l, indent);
    }
    return obj;
  }

  private valueAfterKey(rest: string, child: string, l: Line, indent: number): unknown {
    if (rest === "") {
      const next = this.peek();
      if (next && next.indent > indent) return this.parseNode(child, next.indent);
      if (next && next.indent === indent && isSeqItem(next.text)) return this.parseSeq(child, indent); // "key:\n- a" (same-indent sequence)
      return null;
    }
    if (/^[|>]/.test(rest)) return this.blockScalar(rest, l, indent);
    return this.inlineValue(rest, child, l.n, indent);
  }

  parseSeq(path: string, indent: number): unknown[] {
    const arr: unknown[] = [];
    for (;;) {
      const l = this.peek();
      if (!l || l.indent < indent) break;
      if (l.indent > indent) throw new YamlError(l.n, `unexpected indentation in a sequence (expected ${indent} spaces)`);
      if (!isSeqItem(l.text)) break;
      const itemPath = joinPath(path, arr.length);
      this.lineMap[itemPath] = l.n;
      const rest = l.text === "-" ? "" : l.text.slice(1).replace(/^\s+/, "");
      if (rest === "") {
        this.i++;
        const next = this.peek();
        arr.push(next && next.indent > indent ? this.parseNode(itemPath, next.indent) : null);
        continue;
      }
      // "- key: value" or "- - x": the rest starts a nested block at its own column.
      const col = l.indent + (l.text.length - rest.length);
      if (isSeqItem(rest) || splitKey(rest, l.n)) {
        this.lines[this.i] = { ...l, indent: col, text: rest };
        arr.push(isSeqItem(rest) ? this.parseSeq(itemPath, col) : this.parseMap(itemPath, col));
        continue;
      }
      this.i++;
      if (/^[|>]/.test(rest)) arr.push(this.blockScalar(rest, l, indent));
      else arr.push(this.inlineValue(rest, itemPath, l.n, indent));
    }
    return arr;
  }

  /** A value on the same line as its key / dash: quoted, flow, plain (with continuation lines). */
  private inlineValue(text: string, path: string, n: number, parentIndent: number): unknown {
    const c = text[0];
    if (c === "&") throw new YamlError(n, "anchors (&) are not read by this analyser", "unsupported");
    if (c === "*") throw new YamlError(n, "aliases (*) are not read by this analyser", "unsupported");
    if (c === "!") throw new YamlError(n, "tags (!) are not read by this analyser", "unsupported");
    if (c === "[" || c === "{") {
      let src = text;
      while (!flowBalanced(src)) {
        const next = this.lines[this.i];
        if (!next) throw new YamlError(n, "unclosed flow collection");
        src += " " + next.text;
        this.i++;
      }
      const f = new FlowParser(src, n, path, this.lineMap);
      const v = f.value();
      f.end();
      return v;
    }
    if (c === '"' || c === "'") {
      let src = text;
      while (!quoteClosed(src)) {
        const next = this.lines[this.i];
        if (!next) throw new YamlError(n, "unclosed quoted string");
        src += " " + next.raw.trim();
        this.i++;
      }
      const end = closingQuote(src);
      const after = src.slice(end + 1).trim();
      if (after !== "") throw new YamlError(n, `unexpected text after a quoted string: "${after.slice(0, 40)}"`);
      return c === '"' ? unquoteDouble(src.slice(1, end), n) : src.slice(1, end).replace(/''/g, "'");
    }
    // plain scalar, possibly continued on more-indented lines
    let s = text;
    for (;;) {
      const next = this.peek();
      if (!next || next.indent <= parentIndent || isSeqItem(next.text) || splitKey(next.text, next.n)) break;
      s += " " + next.text;
      this.i++;
    }
    if (/:\s/.test(s) && !/^https?:\/\//.test(s)) throw new YamlError(n, `mapping values are not allowed here: "${s.slice(0, 60)}"`);
    return resolvePlain(s);
  }

  /** | and > block scalars with chomping (-/+) and an optional indentation indicator. */
  private blockScalar(header: string, l: Line, parentIndent: number): string {
    const m = /^([|>])([-+]?)(\d?)([-+]?)\s*$/.exec(header);
    if (!m) throw new YamlError(l.n, `invalid block scalar header "${header}"`);
    const literal = m[1] === "|";
    const chomp = m[2] || m[4];
    // the caller has already moved past the header line
    const body: string[] = [];
    let contentIndent = m[3] ? parentIndent + Number(m[3]) : -1;
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i].raw;
      if (raw.trim() === "") {
        body.push("");
        this.i++;
        continue;
      }
      const ind = raw.length - raw.trimStart().length;
      if (contentIndent < 0) contentIndent = ind;
      if (ind < contentIndent || ind <= parentIndent) break;
      body.push(raw.slice(contentIndent));
      this.i++;
    }
    // trailing blank lines belong to chomping, not to the content
    let trailing = 0;
    while (body.length && body[body.length - 1] === "") {
      body.pop();
      trailing++;
    }
    let out: string;
    if (literal) out = body.join("\n");
    else {
      out = "";
      body.forEach((b, i) => {
        if (i === 0) out = b;
        else if (b === "" || /^\s/.test(b) || body[i - 1] === "" || /^\s/.test(body[i - 1])) out += "\n" + b;
        else out += " " + b;
      });
    }
    if (body.length === 0) return chomp === "+" ? "\n".repeat(trailing) : "";
    if (chomp === "-") return out;
    if (chomp === "+") return out + "\n" + "\n".repeat(trailing);
    return out + "\n";
  }
}

function closingQuote(s: string): number {
  const q = s[0];
  for (let i = 1; i < s.length; i++) {
    if (q === '"' && s[i] === "\\") i++;
    else if (s[i] === q) {
      if (q === "'" && s[i + 1] === "'") i++;
      else return i;
    }
  }
  return -1;
}
const quoteClosed = (s: string) => closingQuote(s) >= 0;

function flowBalanced(s: string): boolean {
  let depth = 0;
  let q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
  }
  return depth <= 0 && q === null;
}

class FlowParser {
  p = 0;
  constructor(
    private readonly s: string,
    private readonly line: number,
    private readonly path: string,
    private readonly lineMap: Record<string, number>,
  ) {}
  private ws() {
    while (this.p < this.s.length && /\s/.test(this.s[this.p])) this.p++;
  }
  end() {
    this.ws();
    if (this.p < this.s.length) throw new YamlError(this.line, `unexpected text after a flow collection: "${this.s.slice(this.p, this.p + 40)}"`);
  }
  value(path = this.path): unknown {
    this.ws();
    const c = this.s[this.p];
    if (c === "[") {
      this.p++;
      const arr: unknown[] = [];
      for (;;) {
        this.ws();
        if (this.s[this.p] === "]") {
          this.p++;
          return arr;
        }
        const child = joinPath(path, arr.length);
        this.lineMap[child] = this.line;
        arr.push(this.value(child));
        this.ws();
        if (this.s[this.p] === ",") this.p++;
        else if (this.s[this.p] !== "]") throw new YamlError(this.line, "expected , or ] in a flow sequence");
      }
    }
    if (c === "{") {
      this.p++;
      const obj: Record<string, unknown> = {};
      for (;;) {
        this.ws();
        if (this.s[this.p] === "}") {
          this.p++;
          return obj;
        }
        const k = this.scalar(true);
        this.ws();
        if (this.s[this.p] !== ":") throw new YamlError(this.line, "expected : in a flow mapping");
        this.p++;
        const key = String(k);
        if (Object.prototype.hasOwnProperty.call(obj, key)) throw new YamlError(this.line, `duplicate key "${key}"`);
        const child = joinPath(path, key);
        this.lineMap[child] = this.line;
        obj[key] = this.value(child);
        this.ws();
        if (this.s[this.p] === ",") this.p++;
        else if (this.s[this.p] !== "}") throw new YamlError(this.line, "expected , or } in a flow mapping");
      }
    }
    return this.scalar(false);
  }
  private scalar(isKey: boolean): unknown {
    this.ws();
    const c = this.s[this.p];
    if (c === "&" || c === "*" || c === "!") throw new YamlError(this.line, "anchors, aliases and tags are not read by this analyser", "unsupported");
    if (c === '"' || c === "'") {
      const rest = this.s.slice(this.p);
      const end = closingQuote(rest);
      if (end < 0) throw new YamlError(this.line, "unclosed quoted string");
      this.p += end + 1;
      return c === '"' ? unquoteDouble(rest.slice(1, end), this.line) : rest.slice(1, end).replace(/''/g, "'");
    }
    const start = this.p;
    while (this.p < this.s.length && !/[,\]}]/.test(this.s[this.p]) && !(isKey && this.s[this.p] === ":" && /[\s,\]}]|$/.test(this.s[this.p + 1] ?? ""))) {
      if (this.s[this.p] === ":" && /\s/.test(this.s[this.p + 1] ?? "") && !isKey) break;
      this.p++;
    }
    const raw = this.s.slice(start, this.p);
    return isKey ? raw.trim() : resolvePlain(raw);
  }
}

/** Parses one YAML stream (one or more documents). */
export function parseYaml(path: string, text: string): ParsedFile {
  const sizeBytes = new TextEncoder().encode(text).length;
  if (sizeBytes > MAX_MANIFEST_BYTES) {
    return { path, format: "yaml", docs: [], errors: [{ path, line: 1, kind: "too_large", message: `${sizeBytes} bytes exceeds the ${MAX_MANIFEST_BYTES}-byte analysis limit` }], sizeBytes };
  }
  const rawLines = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const docs: ParsedDoc[] = [];
  const errors: ParseError[] = [];
  let chunk: Line[] = [];
  let docStart = 1;
  let docIndex = 0;
  const flush = () => {
    const lines = chunk;
    chunk = [];
    if (!lines.some((l) => l.text !== "")) return;
    const index = docIndex++;
    const lineMap: Record<string, number> = { "": lines.find((l) => l.text !== "")!.n };
    try {
      const p = new Parser(lines, lineMap);
      const first = lines.find((l) => l.text !== "")!;
      const value = p.parseNode("", first.indent);
      const left = lines.slice(p.i).find((l) => l.text !== "");
      if (left) throw new YamlError(left.n, `unexpected content "${left.text.slice(0, 60)}" (check indentation)`);
      docs.push({ path, index, value, lines: lineMap });
    } catch (e) {
      if (e instanceof YamlError) errors.push({ path, line: e.line, message: e.message, kind: e.kind });
      else errors.push({ path, line: docStart, message: (e as Error).message, kind: "yaml" });
    }
  };
  rawLines.forEach((raw, idx) => {
    const n = idx + 1;
    if (/^---(\s|$)/.test(raw) || /^\.\.\.\s*$/.test(raw)) {
      flush();
      docStart = n + 1;
      const after = raw.replace(/^---\s*/, "");
      if (/^---/.test(raw) && stripComment(after).trim() !== "") chunk.push({ n, indent: 0, text: stripComment(after).trim(), raw: after });
      return;
    }
    if (/^%/.test(raw) && chunk.length === 0) return; // %YAML / %TAG directives
    const lead = /^[ \t]*/.exec(raw)![0];
    if (lead.includes("\t") && raw.trim() !== "") {
      errors.push({ path, line: n, message: "tab characters are not allowed in YAML indentation", kind: "yaml" });
      chunk.push({ n, indent: lead.replace(/\t/g, "  ").length, text: "", raw });
      return;
    }
    const text = stripComment(raw).trimEnd();
    chunk.push({ n, indent: lead.length, text: text.trim() === "" ? "" : text.slice(lead.length), raw });
  });
  flush();
  return { path, format: "yaml", docs, errors, sizeBytes };
}

/** Parses JSON with a line number for every field path. */
export function parseJson(path: string, text: string): ParsedFile {
  const sizeBytes = new TextEncoder().encode(text).length;
  if (sizeBytes > MAX_MANIFEST_BYTES) {
    return { path, format: "json", docs: [], errors: [{ path, line: 1, kind: "too_large", message: `${sizeBytes} bytes exceeds the ${MAX_MANIFEST_BYTES}-byte analysis limit` }], sizeBytes };
  }
  const lineMap: Record<string, number> = { "": 1 };
  let p = 0;
  const lineAt = (pos: number) => text.slice(0, pos).split("\n").length;
  const fail = (msg: string): never => {
    throw new YamlError(lineAt(p), msg);
  };
  const ws = () => {
    while (p < text.length && /\s/.test(text[p])) p++;
  };
  const str = (): string => {
    const m = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(text.slice(p));
    if (!m) fail("invalid string");
    p += m![0].length;
    return JSON.parse(m![0]) as string;
  };
  const val = (path: string): unknown => {
    ws();
    lineMap[path] ??= lineAt(p);
    const c = text[p];
    if (c === "{") {
      p++;
      const o: Record<string, unknown> = {};
      ws();
      if (text[p] === "}") return p++, o;
      for (;;) {
        ws();
        if (text[p] !== '"') fail("expected a string key");
        const keyLine = lineAt(p);
        const k = str();
        ws();
        if (text[p] !== ":") fail("expected :");
        p++;
        const child = joinPath(path, k);
        lineMap[child] = keyLine;
        o[k] = val(child);
        ws();
        if (text[p] === ",") p++;
        else if (text[p] === "}") return p++, o;
        else fail("expected , or }");
      }
    }
    if (c === "[") {
      p++;
      const a: unknown[] = [];
      ws();
      if (text[p] === "]") return p++, a;
      for (;;) {
        a.push(val(joinPath(path, a.length)));
        ws();
        if (text[p] === ",") p++;
        else if (text[p] === "]") return p++, a;
        else fail("expected , or ]");
      }
    }
    if (c === '"') return str();
    const m = /^(-?(0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?|true|false|null)/.exec(text.slice(p));
    if (!m) fail(`unexpected token ${JSON.stringify(text.slice(p, p + 10))}`);
    p += m![0].length;
    return JSON.parse(m![0]);
  };
  try {
    const value = val("");
    ws();
    if (p < text.length) fail("unexpected content after the JSON value");
    return { path, format: "json", docs: [{ path, index: 0, value, lines: lineMap }], errors: [], sizeBytes };
  } catch (e) {
    const err = e as YamlError;
    return { path, format: "json", docs: [], errors: [{ path, line: err.line ?? 1, message: err.message, kind: "json" }], sizeBytes };
  }
}

/** Parses by extension: .json → JSON, .yaml/.yml → YAML. */
export function parseManifestFile(path: string, text: string): ParsedFile {
  return /\.json$/i.test(path) ? parseJson(path, text) : parseYaml(path, text);
}
