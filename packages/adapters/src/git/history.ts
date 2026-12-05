// Real Git history as ConfigRevisions (reports/gitops-design.md §2c). For providers without a real revert dry-run
// (GitHub REST), conflict detection uses core analyseRevert over this history: one revision per changed field per
// commit, computed by flattening the file at the commit and at its first parent with the same leaf rules the
// demo-mesh controller and remediator use (core flattenMeshObject).

import type { ConfigRevision, GitProvider, PrincipalKind } from "@ops/core";
import { ABSENT, flattenMeshObject } from "@ops/core";

function parseJson(content: string | undefined): unknown {
  if (content === undefined) return null;
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

function kindOf(name: string, email: string): PrincipalKind {
  const bot = /\[bot\]$/i.test(name) || /\[bot\]/i.test(email) ||email.toLowerCase() === "ops@cha-bagan.local";
  return bot ? "bot" : "human";
}

/**
 * Field-level revisions of `path` reachable from `ref`, oldest first. Each commit that changed the file yields one
 * ConfigRevision per changed field (previousValue/currentValue, "(absent)" when a field appears or disappears).
 */
export async function historyRevisions(
  p: GitProvider,
  ref: string,
  path: string,
  o: { repositoryId: string; limit?: number },
): Promise<ConfigRevision[]> {
  const commits = await p.log(ref, { path, limit: Math.min(Math.max(o.limit ?? 50, 1), 200) });
  const out: ConfigRevision[] = [];
  for (const c of [...commits].reverse()) {
    const after = await p.readFile(c.sha, path);
    const before = c.parents[0] ? await p.readFile(c.parents[0], path) : null;
    const afterObj = parseJson(after?.content);
    const beforeObj = parseJson(before?.content);
    const a = afterObj ? flattenMeshObject(afterObj) : {};
    const b = beforeObj ? flattenMeshObject(beforeObj) : {};
    const meta = (afterObj ?? beforeObj ?? {}) as { kind?: string; metadata?: { name?: string } };
    const objectKind = String(meta.kind ?? "");
    const objectName = String(meta.metadata?.name ?? path.split("/").pop()?.replace(/\.json$/, "") ?? "");
    const fields = [...new Set([...Object.keys(b), ...Object.keys(a)])].sort();
    for (const field of fields) {
      const previousValue = b[field] ?? ABSENT;
      const currentValue = a[field] ?? ABSENT;
      if (previousValue === currentValue) continue;
      out.push({
        id: `GIT-${c.sha.slice(0, 12)}-${field}`,
        source: "git",
        repository: o.repositoryId,
        path,
        objectKind,
        objectName,
        field,
        previousValue,
        currentValue,
        commitSha: c.sha,
        author: c.author,
        authorKind: kindOf(c.author, c.authorEmail),
        mergedBy: c.committer,
        committedAtMs: c.committedAtMs,
        message: c.message,
        isEmergency: /^EMERGENCY-/.test(c.message),
      });
    }
  }
  return out;
}
