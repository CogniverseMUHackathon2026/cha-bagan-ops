// C: change attribution from REAL Git history agrees with the fixture's own change rows, for every scenario A-R.
// Each scenario's Git/GitOps revisions are written as real commits (buildDemoRepository: real authors, dates, branch +
// merge commits with the merger), read back through LocalGitHost + readFieldHistory, converted to ConfigRevisions and
// fed to the unchanged incident chain in place of the fixture's Git rows. The verdict (attributed / external /
// declined / none), the cause's object, field and values, its author and principal kind, and the merger must match.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analysisPipeline, toConfigRevisions, type AnalysisInput, type AttributionResult, type ConfigRevision } from "@ops/core";
import { buildDemoRepository, LocalGitHost, readFieldHistory } from "@ops/adapters";
import { config, scenario } from "../helpers";

const root = mkdtempSync(join(tmpdir(), "cbo-parity-"));
const host = new LocalGitHost(root);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const inGit = (r: ConfigRevision) => r.source === "git" || r.source === "gitops";

function attribution(id: string, revisions: ConfigRevision[]): AttributionResult {
  const s = scenario(id);
  const input: AnalysisInput = { windowStartMs: s.windowStartMs, windowEndMs: s.windowEndMs, evaluationMs: s.evaluationMs, requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, revisions, context: s.context, config };
  let t = 1000;
  return analysisPipeline().run(input, { now: () => t++ }).state.attribution!;
}

const causeOf = (a: AttributionResult, revs: ConfigRevision[]) => {
  const id = a.cause?.changeEvent.kind === "revision" ? a.cause.changeEvent.revisionId : null;
  const r = id ? revs.find((x) => x.id === id) : undefined;
  if (!r) return null;
  // The demo repository writes e-mail identities; the fixture may name a bot by its login.
  const who = (s: string | undefined) => (s ?? "").replace(/@.*$/, "").replace(/\[bot\]$/, "");
  return { source: r.source === "gitops" ? "git" : r.source, objectKind: r.objectKind, objectName: r.objectName, field: r.field, from: r.previousValue, to: r.currentValue, author: who(r.author), authorKind: r.authorKind, mergedBy: who(r.mergedBy) || null };
};

const IDS = "ABCDEFGHIJKLMNOPQR".split("");

describe("C: attribution over real Git history equals attribution over the fixture's change rows", () => {
  for (const id of IDS) {
    it(`scenario ${id}`, async () => {
      const s = scenario(id);
      const repo = buildDemoRepository(s, root);
      const h = await readFieldHistory(host, repo.fullName, "main");
      const fromGit = toConfigRevisions(h.changes, { repository: repo.fullName, appRoots: ["infra/mesh", "infra/services", "infra/payments", "infra"] });
      const others = s.revisions.filter((r) => !inGit(r));
      const expected = attribution(id, s.revisions);
      const actual = attribution(id, [...others, ...fromGit]);
      expect(actual.kind).toBe(expected.kind);
      expect(causeOf(actual, [...others, ...fromGit])).toEqual(causeOf(expected, s.revisions));
      // A merge commit never appears as the author of a change.
      for (const c of h.changes) expect(c.message.startsWith("Merge pull request")).toBe(false);
    }, 60_000);
  }
});
