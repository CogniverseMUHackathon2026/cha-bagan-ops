// R10: change events from the four sources the statement names (Git, GitOps, Kubernetes audit, feature flags), as
// four separate adapters behind one port (ChangeEventSource), each translating its vendor format at the boundary.
// Checked here:
//   - the port contract, per adapter;
//   - losslessness: for every shipped fixture, the four adapters together return exactly the fixture's revisions;
//   - scenario K (change outside Git): every declared source is searched and listed; the flag flip and the
//     ConfigMap patch are found by the flag and audit adapters; attribution over the search equals the fixture path;
//   - an unreachable source is reported as unknown (never as "no changes"); malformed records are rejected;
//   - each vendor normaliser's own rules.

import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CHANGE_SOURCES,
  MultiSourceChangeEvent,
  attribute,
  causeChangeEventOf,
  changeSourceInventory,
  factsFromRawContext,
  revisionProblems,
  searchChangeSources,
  type ChangeEventSource,
  type ConfigRevision,
} from "@ops/core";
import {
  ChangeFormatError,
  FeatureFlagSource,
  FixtureChangeFeed,
  GitCommitSource,
  GitOpsSyncSource,
  KubernetesAuditSource,
  fixtureChangeEvent,
  fixtureChangeSources,
  loadScenarioFile,
  normalizeFlagChange,
  normalizeGitCommit,
  normalizeGitOpsSync,
  normalizeK8sAudit,
  type ScenarioData,
} from "@ops/adapters";
import { config, repo, scenario } from "../helpers";

const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const byId = (xs: ConfigRevision[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));

/** Every shipped scenario fixture: A-H, I-R and the R10 variants. */
function allFixtures(): { label: string; data: ScenarioData }[] {
  const out: { label: string; data: ScenarioData }[] = [];
  for (const dir of ["fixtures", "fixtures/advanced", "fixtures/advanced/variants"]) {
    for (const f of readdirSync(repo(dir))) {
      if (!/^scenario-.+\.compact\.json$/.test(f)) continue;
      out.push({ label: `${dir}/${f}`, data: loadScenarioFile(repo(dir, f)) });
    }
  }
  return out;
}
const FIXTURES = allFixtures();

const K = scenario("K");

// ---------- the port contract, per adapter ----------

function sourceContract(label: string, make: () => { src: ChangeEventSource; runId: string; expected: ConfigRevision[] }) {
  describe(`ChangeEventSource contract: ${label}`, () => {
    const { src, runId, expected } = make();

    it("declares one of the four R10 sources and a concrete instance name", () => {
      expect(CHANGE_SOURCES).toContain(src.source);
      expect(src.name).toMatch(/\S/);
    });
    it("returns exactly its own changes, normalised, valid, with the source set", async () => {
      const got = await src.listChanges(runId);
      expect(expected.length).toBeGreaterThan(0);
      expect(plain(byId(got))).toEqual(plain(byId(expected)));
      for (const r of got) expect(revisionProblems(r, src.source)).toEqual([]);
    });
    it("filters by object and by commit time", async () => {
      const r = expected[0];
      expect((await src.listChanges(runId, { objectKind: r.objectKind, objectName: r.objectName })).map((x) => x.id).sort()).toEqual(
        expected.filter((x) => x.objectKind === r.objectKind && x.objectName === r.objectName).map((x) => x.id).sort(),
      );
      expect(await src.listChanges(runId, { objectKind: "NoSuchKind" })).toEqual([]);
      const last = Math.max(...expected.map((x) => x.committedAtMs));
      expect(await src.listChanges(runId, { sinceMs: last + 1 })).toEqual([]);
      expect((await src.listChanges(runId, { untilMs: r.committedAtMs })).every((x) => x.committedAtMs <= r.committedAtMs)).toBe(true);
    });
    it("an unknown run returns nothing (never another run's changes)", async () => {
      expect(await src.listChanges("RUN-DOES-NOT-EXIST")).toEqual([]);
    });
  });
}

const feedFor = (d: ScenarioData) => FixtureChangeFeed.fromScenario(d, d.id);
sourceContract("GitCommitSource (infra/mesh, scenario A)", () => {
  const A = scenario("A");
  return { src: new GitCommitSource(feedFor(A), "infra/mesh"), runId: "A", expected: A.revisions.filter((r) => r.source === "git" && r.repository === "infra/mesh") };
});
sourceContract("GitOpsSyncSource (argocd-mesh, scenario I)", () => {
  const I = scenario("I");
  return { src: new GitOpsSyncSource(feedFor(I), "argocd-mesh"), runId: "I", expected: I.revisions.filter((r) => r.source === "gitops") };
});
sourceContract("KubernetesAuditSource (prod-dhaka-1, scenario K)", () => ({
  src: new KubernetesAuditSource(feedFor(K), "prod-dhaka-1"),
  runId: "K",
  expected: K.revisions.filter((r) => r.source === "k8s_audit"),
}));
sourceContract("FeatureFlagSource (flags.kolapata.example, scenario K)", () => ({
  src: new FeatureFlagSource(feedFor(K), "flags.kolapata.example"),
  runId: "K",
  expected: K.revisions.filter((r) => r.source === "feature_flag"),
}));

// ---------- losslessness across every fixture ----------

describe("four adapters together are lossless: union === the fixture's config_revisions", () => {
  it("finds the shipped fixtures", () => {
    expect(FIXTURES.length).toBeGreaterThanOrEqual(18);
  });
  it.each(FIXTURES.map((f) => [f.label, f.data] as const))("%s", async (_label, data) => {
    const port = fixtureChangeEvent(data);
    const r = await port.search(data.id);
    expect(plain(byId(r.revisions))).toEqual(plain(byId(data.revisions)));
    expect(r.duplicates).toEqual([]);
    expect(r.searched.every((s) => s.reachable && s.rejected.length === 0)).toBe(true);
    // every revision came from an adapter of its own source
    for (const s of r.searched) for (const id of s.revisionIds) expect(data.revisions.find((x) => x.id === id)!.source).toBe(s.source);
    // every one of the four sources is searched
    expect([...new Set(r.searched.map((s) => s.source))].sort()).toEqual([...CHANGE_SOURCES].sort());
  });
});

// ---------- scenario K: change outside Git ----------

describe("scenario K: the flag flip and the ConfigMap patch are found outside Git; every source searched is listed", () => {
  it("builds one adapter per declared source instance (2 Git repositories, GitOps, Kubernetes audit, flags)", () => {
    const sources = fixtureChangeSources(feedFor(K), "K");
    expect(sources.map((s) => `${s.source}:${s.name}`)).toEqual([
      "git:infra/mesh",
      "git:infra/services",
      "gitops:argocd-mesh",
      "k8s_audit:prod-dhaka-1",
      "feature_flag:flags.kolapata.example",
    ]);
    expect(sources.map((s) => s.constructor.name)).toEqual(["GitCommitSource", "GitCommitSource", "GitOpsSyncSource", "KubernetesAuditSource", "FeatureFlagSource"]);
  });

  it("search lists all five, with what each returned", async () => {
    const r = await searchChangeSources(fixtureChangeSources(feedFor(K), "K"), "K");
    const by = Object.fromEntries(r.searched.map((s) => [`${s.source}:${s.name}`, s.returned]));
    expect(by).toEqual({ "git:infra/mesh": 0, "git:infra/services": 0, "gitops:argocd-mesh": 0, "k8s_audit:prod-dhaka-1": 1, "feature_flag:flags.kolapata.example": 1 });
    expect(r.revisions.map((x) => `${x.objectKind}/${x.objectName} ${x.field} ${x.previousValue}→${x.currentValue}`)).toEqual([
      "FeatureFlag/ledger.batch_writes environments.production.on false→true",
      "ConfigMap/ledger-service-config data.DB_POOL_SIZE 50→5",
    ]);
    expect(r.revisions.find((x) => x.objectKind === "ConfigMap")).toMatchObject({ source: "k8s_audit", authorKind: "service_account", commitSha: "audit-3d0a0c1916" });
  });

  it("attribution over the multi-source search equals the fixture path, and lists every declared source as searched", async () => {
    const r = await searchChangeSources(fixtureChangeSources(feedFor(K), "K"), "K");
    const run = (revisions: ConfigRevision[], changeSources = factsFromRawContext(K.context).changeSources) =>
      attribute({
        requests: K.requests, metrics: K.metrics, logs: K.logs, spans: K.spans, revisions,
        facts: { ...factsFromRawContext(K.context), changeSources },
        services: config.services, dependencies: config.dependencies, safety: config.safety, evaluationMs: K.evaluationMs,
      });
    const viaFixture = run(K.revisions);
    const viaSources = run(r.revisions, changeSourceInventory(r.searched));
    expect(plain(viaSources)).toEqual(plain(viaFixture));
    expect(viaSources.sourcesSearched.map((s) => s.source).sort()).toEqual(["feature_flag", "git", "git", "gitops", "k8s_audit"]);
  });

  it("an unreachable source is reported as unknown, not absent; the others still answer", async () => {
    const ctx = structuredClone(K.context) as { change_sources: { source: string; reachable: boolean }[] };
    ctx.change_sources.find((s) => s.source === "k8s_audit")!.reachable = false;
    const data = { ...K, context: ctx as unknown as Record<string, unknown> };
    const port = fixtureChangeEvent(data);
    const r = await port.search("K");
    const audit = r.searched.find((s) => s.source === "k8s_audit")!;
    expect(audit).toMatchObject({ reachable: false, returned: 0 });
    expect(audit.note).toMatch(/unknown, not absent/);
    expect(r.revisions.map((x) => x.source)).toEqual(["feature_flag"]);
    expect(changeSourceInventory(r.searched).find((s) => s.source === "k8s_audit")?.reachable).toBe(false);
    await expect(new MultiSourceChangeEvent(port.sources, { failOnUnreachable: true }).listChanges("K")).rejects.toThrow(/unreachable/);
    expect(await port.listChanges("K")).toHaveLength(1); // lenient mode: the union of what answered
  });
});

// ---------- validation at the port ----------

describe("searchChangeSources validates what adapters return", () => {
  const good = scenario("A").revisions[0];
  const fake = (source: ChangeEventSource["source"], revisions: unknown[]): ChangeEventSource => ({ source, name: `fake-${source}`, listChanges: async () => revisions as ConfigRevision[] });

  it("rejects malformed or mislabelled records and keeps the rest; duplicates across sources are kept once", async () => {
    const r = await searchChangeSources(
      [
        fake("git", [good, { ...good, id: "CFG-BAD", committedAtMs: Number.NaN }, { ...good, id: "CFG-FLAG", source: "feature_flag" }]),
        fake("gitops", [{ ...good, source: "gitops" }]),
      ],
      "RUN",
    );
    expect(r.revisions.map((x) => x.id)).toEqual([good.id]);
    expect(r.duplicates).toEqual([good.id]);
    const git = r.searched.find((s) => s.source === "git")!;
    expect(git.rejected.map((x) => x.id)).toEqual(["CFG-BAD", "CFG-FLAG"]);
    expect(git.rejected[1].problems.join()).toMatch(/returned by the git adapter/);
    expect(git.note).toMatch(/2 malformed record\(s\) rejected/);
  });

  it("causeChangeEventOf gives the attribution's own change event for a revision cause (scenario A)", () => {
    const A = scenario("A");
    const att = attribute({
      requests: A.requests, metrics: A.metrics, logs: A.logs, spans: A.spans, revisions: A.revisions, facts: factsFromRawContext(A.context),
      services: config.services, dependencies: config.dependencies, safety: config.safety, evaluationMs: A.evaluationMs,
    });
    const ev = att.cause!.changeEvent;
    expect(ev.kind).toBe("revision");
    const rev = A.revisions.find((r) => r.id === (ev as { revisionId: string }).revisionId)!;
    expect(plain(causeChangeEventOf(rev))).toEqual(plain(ev));
  });
});

// ---------- vendor normalisers ----------

describe("vendor normalisers (anti-corruption layer)", () => {
  const at = "2026-12-03T01:57:00+06:00";

  it("Git: one commit with two manifest changes → two revisions; trailers carry emergency and change record; bots classified", () => {
    const revs = normalizeGitCommit({
      sha: "a41f9c2",
      repository: "infra/mesh",
      message: "EMERGENCY-CHG-2291: cap ledger connections",
      author: { name: "renovate[bot]", type: "Bot" },
      committedAt: at,
      trailers: { Emergency: "true", "Change-Record": "CHG-2291" },
      changes: [
        { eventId: "E1", path: "destinationrules/ledger-service.yaml", objectKind: "DestinationRule", objectName: "ledger-service", field: "a", before: "200", after: "20" },
        { eventId: "E2", path: "destinationrules/ledger-service.yaml", objectKind: "DestinationRule", objectName: "ledger-service", field: "b", before: "1024", after: "10" },
      ],
    });
    expect(revs.map((r) => [r.id, r.commitSha, r.isEmergency, r.changeRecordId, r.authorKind])).toEqual([
      ["E1", "a41f9c2", true, "CHG-2291", "bot"],
      ["E2", "a41f9c2", true, "CHG-2291", "bot"],
    ]);
    expect(revs[0].committedAtMs).toBe(Date.parse(at));
  });

  it("GitOps: only a succeeded sync is a change; the revision's metadata gives author and times", () => {
    const sync = {
      controller: "argocd-mesh",
      phase: "Succeeded" as const,
      syncResult: { revision: "3f6ab77", source: { repoURL: "infra/services", path: "deployments/ledger-service.yaml" } },
      revisionMetadata: { author: "release-bot", authorType: "Bot" as const, date: at, message: "release 3.8.1" },
      finishedAt: "2026-12-03T01:58:00+06:00",
      resources: [{ eventId: "G1", kind: "Deployment", name: "ledger-service", field: "image", before: "3.8.0", after: "3.8.1" }],
    };
    expect(normalizeGitOpsSync(sync)[0]).toMatchObject({ source: "gitops", repository: "infra/services", commitSha: "3f6ab77", authorKind: "bot", syncedAtMs: Date.parse("2026-12-03T01:58:00+06:00") });
    expect(normalizeGitOpsSync({ ...sync, phase: "Failed" })).toEqual([]);
  });

  it("Kubernetes audit: only completed writes count; service accounts by prefix or group; kind from the resource", () => {
    const ev = {
      kind: "Event" as const,
      apiVersion: "audit.k8s.io/v1" as const,
      auditID: "143eec33fb",
      stage: "ResponseComplete" as const,
      verb: "patch",
      user: { username: "deploy-robot", groups: ["system:serviceaccounts"] },
      userAgent: "kubectl/v1.31",
      objectRef: { resource: "horizontalpodautoscalers", namespace: "payments", name: "payments-api" },
      requestReceivedTimestamp: at,
      stageTimestamp: at,
      diff: { field: "spec.maxReplicas", before: "6", after: "12" },
      eventId: "K1",
    };
    expect(normalizeK8sAudit(ev)[0]).toMatchObject({
      source: "k8s_audit", objectKind: "HorizontalPodAutoscaler", repository: "k8s-audit/payments", path: "namespaces/payments/horizontalpodautoscalers/payments-api",
      commitSha: "audit-143eec33fb", authorKind: "service_account", message: "patch horizontalpodautoscalers/payments-api (userAgent=kubectl/v1.31)",
    });
    expect(normalizeK8sAudit({ ...ev, verb: "get" })).toEqual([]);
    expect(normalizeK8sAudit({ ...ev, stage: "RequestReceived" as never })).toEqual([]);
    expect(normalizeK8sAudit({ ...ev, user: { username: "sre-demo@kolapata.example" } })[0].authorKind).toBe("human");
  });

  it("Feature flags: field and path from project/environment/attribute; API tokens are bots", () => {
    const f = normalizeFlagChange({
      eventId: "F1", service: "flags.kolapata.example", changeId: "ff-1", project: "ledger", flagKey: "ledger.batch_writes", environment: "production",
      attribute: "on", before: "false", after: "true", member: { email: "ci-token", kind: "token" }, date: at, comment: "enable",
    })[0];
    expect(f).toMatchObject({ objectKind: "FeatureFlag", objectName: "ledger.batch_writes", field: "environments.production.on", path: "projects/ledger/flags/ledger.batch_writes", authorKind: "bot" });
  });

  it("malformed vendor records are rejected with the source named, never guessed", () => {
    expect(() =>
      normalizeGitCommit({ sha: "x", repository: "infra/mesh", message: "", author: { name: "a", type: "User" }, committedAt: "yesterday", trailers: {}, changes: [] }),
    ).toThrow(ChangeFormatError);
    expect(() =>
      normalizeFlagChange({ eventId: "F", service: "s", changeId: "c", project: "p", flagKey: "k", environment: "", attribute: "on", before: "a", after: "b", member: { email: "e", kind: "member" }, date: at, comment: "" }),
    ).toThrow(/feature_flag: k.environment is required/);
  });
});
