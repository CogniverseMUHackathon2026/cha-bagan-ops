// GitOps manifests as the core sees them: parsed documents (plain values plus a line number for every field path),
// grouped into Kubernetes/Istio/Argo objects. Parsing happens in an adapter (anti-corruption layer); the core only
// reads this model. Field paths are dotted with [i] for list items: spec.template.spec.containers[0].ports[0].containerPort.

export type Scalar = string | number | boolean | null;

export interface ParseError {
  path: string;
  line: number;
  message: string;
  /** "unsupported" = valid YAML the bounded parser does not read (anchors, tags ...); reported, never guessed. */
  kind: "yaml" | "json" | "unsupported" | "too_large";
}

export interface ParsedDoc {
  path: string;
  index: number;
  value: unknown;
  /** Field path → 1-based line. "" is the document's first line. */
  lines: Record<string, number>;
}

export interface ParsedFile {
  path: string;
  format: "yaml" | "json";
  docs: ParsedDoc[];
  errors: ParseError[];
  sizeBytes: number;
}

export type FileRole = "manifest" | "helm_values" | "helm_chart" | "kustomization" | "other";

export interface ManifestObject {
  path: string;
  docIndex: number;
  apiVersion: string | null;
  kind: string | null;
  name: string | null;
  namespace: string;
  value: Record<string, unknown>;
  lines: Record<string, number>;
  line: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export { isObj as isRecord };

export function roleOf(path: string, allPaths: ReadonlySet<string>): FileRole {
  const base = path.split("/").pop() ?? path;
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
  if (/^kustomization\.ya?ml$/i.test(base)) return "kustomization";
  if (/^Chart\.ya?ml$/.test(base)) return "helm_chart";
  if (/^values([.-][\w.-]+)?\.ya?ml$/i.test(base) && (allPaths.has(`${dir}Chart.yaml`) || allPaths.has(`${dir}Chart.yml`))) return "helm_values";
  if (/\.(ya?ml|json)$/i.test(base)) return "manifest";
  return "other";
}

/** The Kubernetes-style objects in a parsed file (documents with apiVersion or kind). */
export function objectsOf(file: ParsedFile): ManifestObject[] {
  const out: ManifestObject[] = [];
  for (const d of file.docs) {
    const v = d.value;
    if (!isObj(v)) continue;
    if (!("apiVersion" in v) && !("kind" in v)) continue;
    const meta = isObj(v.metadata) ? v.metadata : {};
    out.push({
      path: file.path,
      docIndex: d.index,
      apiVersion: typeof v.apiVersion === "string" ? v.apiVersion : null,
      kind: typeof v.kind === "string" ? v.kind : null,
      name: typeof meta.name === "string" ? meta.name : null,
      namespace: typeof meta.namespace === "string" ? meta.namespace : "default",
      value: v,
      lines: d.lines,
      line: d.lines[""] ?? 1,
    });
  }
  return out;
}

export const objectKey = (o: Pick<ManifestObject, "kind" | "namespace" | "name">) => `${o.kind ?? "?"}/${o.namespace}/${o.name ?? "?"}`;

/** The value at a dotted path, or undefined. */
export function getPath(value: unknown, path: string): unknown {
  if (path === "") return value;
  let cur: unknown = value;
  for (const part of splitPath(path)) {
    if (typeof part === "number") {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[part];
    } else {
      if (!isObj(cur)) return undefined;
      cur = cur[part];
    }
  }
  return cur;
}

export function splitPath(path: string): (string | number)[] {
  const out: (string | number)[] = [];
  for (const seg of path.split(".")) {
    const m = /^([^[\]]*)((?:\[\d+\])*)$/.exec(seg);
    if (!m) {
      out.push(seg);
      continue;
    }
    if (m[1]) out.push(m[1]);
    for (const i of m[2].matchAll(/\[(\d+)\]/g)) out.push(Number(i[1]));
  }
  return out;
}

export const joinPath = (prefix: string, key: string | number) =>
  typeof key === "number" ? `${prefix}[${key}]` : prefix ? `${prefix}.${key}` : key;

/** Every leaf (scalar or empty container) under a value, by path. */
export function flatten(value: unknown, prefix = ""): Record<string, Scalar> {
  const out: Record<string, Scalar> = {};
  const walk = (v: unknown, p: string) => {
    if (Array.isArray(v)) {
      if (v.length === 0) out[p] = "[]";
      v.forEach((x, i) => walk(x, joinPath(p, i)));
    } else if (isObj(v)) {
      const keys = Object.keys(v);
      if (keys.length === 0) out[p] = "{}";
      for (const k of keys) walk(v[k], joinPath(p, k));
    } else {
      out[p] = (v ?? null) as Scalar;
    }
  };
  walk(value, prefix);
  return out;
}

/** The line of a path, or of its nearest ancestor that has one. */
export function lineOf(lines: Record<string, number>, path: string): number {
  let p = path;
  for (;;) {
    if (lines[p] !== undefined) return lines[p];
    if (p === "") return 1;
    const dot = Math.max(p.lastIndexOf("."), p.lastIndexOf("["));
    p = dot <= 0 ? "" : p.slice(0, dot);
  }
}

export const asString = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));

/** Small deterministic hash (FNV-1a, base 36) for stable finding ids. */
export function stableId(prefix: string, ...parts: (string | number | null | undefined)[]): string {
  let h = 0x811c9dc5;
  for (const ch of parts.map((p) => String(p ?? "")).join("\u0001")) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${prefix}-${h.toString(36).toUpperCase().padStart(7, "0")}`;
}
