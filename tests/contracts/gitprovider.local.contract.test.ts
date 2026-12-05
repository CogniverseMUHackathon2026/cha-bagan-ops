// Contract test for the LOCAL GitProvider (reports/gitops-design.md §2b, §9): real git on a temporary bare repository
// seeded from demo-mesh/mesh. Nothing is simulated: branches, commits, merges and revert dry-runs are real git
// objects, and CI really runs demo-mesh/ci/validate-mesh.mjs on the PR head. Skipped (with the reason) when the git
// CLI is not installed. The test never touches the project's own repository: everything lives under os.tmpdir().

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GitCli,
  GitProviderError,
  GitUnsafeInputError,
  InMemoryLocalForgeStore,
  LocalGitProvider,
  historyRevisions,
  type LocalForgeStore,
} from "@ops/adapters";
import type { OpenPullRequestInput } from "@ops/core";
import { repo } from "../helpers";

const gitFound = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const SKIP = !gitFound;
if (SKIP) console.warn("[gitprovider.local] skipped: git CLI not found on PATH");

const LEDGER = "destinationrules/ledger-service.json";
const PAYMENTS = "destinationrules/payments-api.json";
const CI_SCRIPT = repo("demo-mesh/ci/validate-mesh.mjs");

let root = "";
let bare = "";
let work = "";
let emptyGlobal = "";
let marker = "";

/** Raw git for the test's own setup (a developer's clone), with an empty global config. */
function sh(args: string[], cwd: string, env: Record<string, string> = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyGlobal,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Dev Human",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev Human",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      ...env,
    },
  }).trim();
}

/** A developer edits a file in the work clone, commits and pushes to the bare repo's main. */
function devCommit(path: string, edit: (o: any) => void, message: string): string {
  sh(["pull", "--ff-only", "-q", "origin", "main"], work);
  const abs = join(work, path);
  const o = JSON.parse(readFileSync(abs, "utf8"));
  edit(o);
  writeFileSync(abs, JSON.stringify(o, null, 2) + "\n");
  sh(["add", "-A"], work);
  sh(["commit", "-q", "-m", message], work);
  // The bare side fetches (with hooks off) instead of the developer pushing, so the planted hooks stay silent.
  sh(["-c", `core.hooksPath=${join(root, "nohooks")}`, "--git-dir", bare, "fetch", "-q", work, "main:main"], root);
  return sh(["rev-parse", "HEAD"], work);
}

function makeProvider(store: LocalForgeStore, o: { locator?: string; ciScript?: string } = {}) {
  return new LocalGitProvider({
    repo: { provider: "local", repositoryId: "local/demo-mesh-mesh", locator: o.locator ?? bare },
    store,
    root,
    ciScript: o.ciScript ?? CI_SCRIPT,
    git: new GitCli(),
  });
}

let keySeq = 0;
async function prInput(p: LocalGitProvider, path: string, edit: (o: any) => void, extra: Partial<OpenPullRequestInput> = {}): Promise<OpenPullRequestInput> {
  const baseSha = await p.headOf("main");
  const file = (await p.readFile(baseSha, path))!;
  const o = JSON.parse(file.content);
  edit(o);
  const n = ++keySeq;
  return {
    base: "main",
    baseSha,
    branch: `ops/test-${n}-${Math.random().toString(36).slice(2, 8)}`,
    title: `Restore ${path}`,
    body: "Remediation PR (test)",
    files: [{ path, content: JSON.stringify(o, null, 2) + "\n", expectedBlobSha: file.blobSha }],
    commitMessage: `ops: restore ${path}\n\nIncident: INC-TEST\nAction: ACT-${n}`,
    author: { name: "cha-bagan-ops[bot]", email: "ops@cha-bagan.local" },
    idempotencyKey: `INC-TEST:key-${n}`,
    ...extra,
  };
}

const setPool = (n: unknown) => (o: any) => {
  o.spec.trafficPolicy.connectionPool.tcp.maxConnections = n;
};

beforeAll(() => {
  if (SKIP) return;
  root = mkdtempSync(join(tmpdir(), "gitops-contract-"));
  emptyGlobal = join(root, "empty.gitconfig");
  writeFileSync(emptyGlobal, "");
  bare = join(root, "mesh.git");
  sh(["init", "-q", "--bare", "-b", "main", bare], root);
  work = join(root, "work");
  mkdirSync(work);
  sh(["init", "-q", "-b", "main"], work);
  cpSync(repo("demo-mesh/mesh"), work, { recursive: true });
  sh(["add", "-A"], work);
  sh(["commit", "-q", "-m", "seed mesh"], work);
  sh(["remote", "add", "origin", bare], work);
  sh(["push", "-q", "origin", "main"], work);
  // A planted hook in the bare repository: it must never run for anything the platform does.
  marker = join(root, "hook-ran.txt").replace(/\\/g, "/");
  const hook = `#!/bin/sh\necho "$0" >> "${marker}"\nexit 0\n`;
  for (const h of ["pre-commit", "commit-msg", "post-commit", "post-checkout", "post-merge", "reference-transaction", "pre-receive", "update", "post-update"])
    writeFileSync(join(bare, "hooks", h), hook, { mode: 0o755 });
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

// Every step spawns real git processes (hundreds of ms each on Windows with real-time scanning): generous timeouts.
describe.skipIf(SKIP)("GitProvider contract: local bare repository (real git)", { timeout: 240_000 }, () => {
  it("control: the planted hook does run for a plain git ref update (so the no-hook assertions below mean something)", () => {
    const head = sh(["--git-dir", bare, "rev-parse", "refs/heads/main"], root);
    sh(["--git-dir", bare, "update-ref", "refs/heads/control-probe", head], root);
    sh(["--git-dir", bare, "update-ref", "-d", "refs/heads/control-probe"], root);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
  });

  it("validate: ok for a real branch and managed paths; refuses a missing branch, a missing path and a repo outside GITOPS_LOCAL_ROOT", async () => {
    const p = makeProvider(new InMemoryLocalForgeStore());
    const ok = await p.validate({ branch: "main", managedPaths: ["destinationrules", "configmaps/"] });
    expect(ok.ok).toBe(true);
    expect(ok.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(ok.checks.map((c) => c.id)).toEqual(expect.arrayContaining(["git_cli", "path_allowlist", "reachable", "branch_exists", "managed_paths_exist", "checks_read"]));

    const noBranch = await p.validate({ branch: "does-not-exist", managedPaths: ["destinationrules"] });
    expect(noBranch.ok).toBe(false);
    expect(noBranch.checks.find((c) => c.id === "branch_exists")?.ok).toBe(false);

    const noPath = await p.validate({ branch: "main", managedPaths: ["destinationrules", "nope"] });
    expect(noPath.ok).toBe(false);
    expect(noPath.checks.find((c) => c.id === "managed_paths_exist")?.detail).toContain("nope");

    const outside = mkdtempSync(join(tmpdir(), "gitops-outside-"));
    try {
      const evil = makeProvider(new InMemoryLocalForgeStore(), { locator: outside });
      const v = await evil.validate({ branch: "main", managedPaths: ["destinationrules"] });
      expect(v.ok).toBe(false);
      expect(v.checks.find((c) => c.id === "path_allowlist")?.ok).toBe(false);
      await expect(evil.headOf("main")).rejects.toMatchObject({ code: "forbidden" });
      // The project's own repository is never acceptable either.
      const self = makeProvider(new InMemoryLocalForgeStore(), { locator: repo(".git") });
      expect((await self.validate({ branch: "main", managedPaths: ["demo-mesh"] })).checks.find((c) => c.id === "path_allowlist")?.ok).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("validate with probe_write creates and deletes a real ops/ probe branch", async () => {
    const p = makeProvider(new InMemoryLocalForgeStore());
    const v = await p.validate({ branch: "main", managedPaths: ["destinationrules"], probeWrite: true });
    expect(v.checks.find((c) => c.id === "write_contents")).toMatchObject({ ok: true });
    expect(sh(["--git-dir", bare, "for-each-ref", "refs/heads/ops/"], root)).toBe("");
  });

  it("reads: headOf, readFile (blob sha = git's), log, isAncestor; unsafe refs and paths are refused before git runs", async () => {
    const p = makeProvider(new InMemoryLocalForgeStore());
    const head = await p.headOf("main");
    expect(head).toBe(sh(["--git-dir", bare, "rev-parse", "main"], root));
    const f = await p.readFile("main", LEDGER);
    expect(f?.blobSha).toBe(sh(["--git-dir", bare, "rev-parse", `main:${LEDGER}`], root));
    expect(JSON.parse(f!.content).kind).toBe("DestinationRule");
    expect(await p.readFile("main", "destinationrules/missing.json")).toBeNull();
    const log = await p.log("main", { path: LEDGER, limit: 5 });
    expect(log[0]).toMatchObject({ author: "Dev Human", authorEmail: "dev@example.com", message: "seed mesh" });
    const c2 = devCommit(PAYMENTS, (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 300), "raise payments pool");
    expect(await p.isAncestor(head, c2)).toBe(true);
    expect(await p.isAncestor(c2, head)).toBe(false);
    expect((await p.log("main", { sinceSha: head })).map((c) => c.sha)).toEqual([c2]);

    await expect(p.readFile("--upload-pack=evil", LEDGER)).rejects.toBeInstanceOf(GitUnsafeInputError);
    await expect(p.readFile("main", "../outside.json")).rejects.toBeInstanceOf(GitUnsafeInputError);
    await expect(p.readFile("main", ".git/config")).rejects.toBeInstanceOf(GitUnsafeInputError);
    await expect(p.log("main..evil", {})).rejects.toBeInstanceOf(GitUnsafeInputError);
  });

  it("openPullRequest: a real ops/ branch with one bot commit on the base; idempotent by branch + key; refuses other keys, stale blobs, non-ops branches", async () => {
    const store = new InMemoryLocalForgeStore();
    const p = makeProvider(store);
    const input = await prInput(p, LEDGER, setPool(20));
    const pr = await p.openPullRequest(input);
    expect(pr.branch).toBe(input.branch);
    expect(pr.headSha).toBe(sh(["--git-dir", bare, "rev-parse", `refs/heads/${input.branch}`], root));
    expect(sh(["--git-dir", bare, "rev-parse", `${pr.headSha}^`], root)).toBe(input.baseSha);
    const msg = sh(["--git-dir", bare, "log", "-1", "--format=%an <%ae>|%cn|%B", pr.headSha], root);
    expect(msg).toContain("cha-bagan-ops[bot] <ops@cha-bagan.local>|cha-bagan-ops[bot]|ops: restore");
    expect(msg).toContain(`Ops-Idempotency-Key: ${input.idempotencyKey}`);
    expect(JSON.parse((await p.readFile(pr.headSha, LEDGER))!.content).spec.trafficPolicy.connectionPool.tcp.maxConnections).toBe(20);
    // Only the one file changed.
    expect(sh(["--git-dir", bare, "diff", "--name-only", input.baseSha, pr.headSha], root)).toBe(LEDGER);

    const again = await p.openPullRequest(input);
    expect(again).toEqual(pr);
    expect(await p.findPullRequest(input.branch)).toEqual(pr);
    // A second provider instance (another API instance) with the same store sees the same PR.
    expect(await makeProvider(store).openPullRequest(input)).toEqual(pr);
    await expect(p.openPullRequest({ ...input, idempotencyKey: "someone-else" })).rejects.toMatchObject({ code: "branch_in_use" });

    const stale = await prInput(p, LEDGER, setPool(30));
    await expect(p.openPullRequest({ ...stale, files: [{ ...stale.files[0], expectedBlobSha: "0".repeat(39) + "1" }] })).rejects.toMatchObject({ code: "precondition_failed" });
    await expect(p.openPullRequest({ ...stale, branch: "main" })).rejects.toBeInstanceOf(GitUnsafeInputError);
    await expect(p.openPullRequest({ ...stale, branch: "ops/../main" })).rejects.toBeInstanceOf(GitUnsafeInputError);
    const noop = await prInput(p, LEDGER, () => {});
    await expect(p.openPullRequest(noop)).rejects.toMatchObject({ code: "no_change" });
  });

  it("openPullRequest adopts a branch left by a crash (ref created, PR record missing) when the key matches", async () => {
    const p = makeProvider(new InMemoryLocalForgeStore());
    const input = await prInput(p, LEDGER, setPool(21));
    const first = await p.openPullRequest(input);
    // Same repository, fresh (empty) PR store: as if the process died after update-ref.
    const fresh = makeProvider(new InMemoryLocalForgeStore());
    const adopted = await fresh.openPullRequest(input);
    expect(adopted.headSha).toBe(first.headSha);
    await expect(makeProvider(new InMemoryLocalForgeStore()).openPullRequest({ ...input, idempotencyKey: "other" })).rejects.toMatchObject({ code: "branch_in_use" });
  });

  it("requestChecks runs the real validate-mesh.mjs on the PR head: a valid change passes, a planted bad value fails; once per head", async () => {
    const store = new InMemoryLocalForgeStore();
    const p = makeProvider(store);
    const good = await p.openPullRequest(await prInput(p, LEDGER, setPool(150)));
    await p.requestChecks(good);
    const checks = await p.listChecks(good.headSha);
    expect(checks).toEqual([expect.objectContaining({ name: "validate-mesh", status: "completed", conclusion: "success", source: "local", headSha: good.headSha })]);
    expect(checks[0].summary).toContain(LEDGER);
    await p.requestChecks(good); // idempotent per head SHA
    expect(await p.listChecks(good.headSha)).toEqual(checks);

    const bad = await p.openPullRequest(await prInput(p, LEDGER, setPool(0)));
    await p.requestChecks(bad);
    const [c] = await p.listChecks(bad.headSha);
    expect(c).toMatchObject({ conclusion: "failure", status: "completed" });
    expect(c.summary).toContain("maxConnections");

    const wrongType = await p.openPullRequest(await prInput(p, LEDGER, setPool("200")));
    await p.requestChecks(wrongType);
    expect((await p.listChecks(wrongType.headSha))[0]).toMatchObject({ conclusion: "failure" });

    // No CI script configured: never green.
    const noCi = makeProvider(store, { ciScript: join(root, "missing-ci.mjs") });
    const pr3 = await noCi.openPullRequest(await prInput(noCi, LEDGER, setPool(151)));
    await noCi.requestChecks(pr3);
    expect((await noCi.listChecks(pr3.headSha))[0]).toMatchObject({ conclusion: "failure" });
  });

  it("merge: wrong expected head → head_changed; then a real --no-ff merge commit moves main; replay → already_merged", async () => {
    const p = makeProvider(new InMemoryLocalForgeStore());
    const pr = await p.openPullRequest(await prInput(p, LEDGER, setPool(22)));
    const before = await p.headOf("main");
    const wrong = await p.merge(pr.number, { expectedHeadSha: before, method: "merge", commitTitle: "t", commitMessage: "m" });
    expect(wrong).toMatchObject({ merged: false, reason: "head_changed" });
    expect(await p.headOf("main")).toBe(before);

    const st0 = await p.getPullRequest(pr.number);
    expect(st0).toMatchObject({ state: "open", mergeable: true, headSha: pr.headSha });
    const r = await p.merge(pr.number, { expectedHeadSha: pr.headSha, method: "merge", commitTitle: `Merge PR #${pr.number}`, commitMessage: "approved by sre" });
    expect(r.merged).toBe(true);
    expect(await p.headOf("main")).toBe(r.mergeSha);
    expect(sh(["--git-dir", bare, "rev-parse", `${r.mergeSha}^1`, `${r.mergeSha}^2`], root).split(/\r?\n/)).toEqual([before, pr.headSha]);
    expect(JSON.parse((await p.readFile("main", LEDGER))!.content).spec.trafficPolicy.connectionPool.tcp.maxConnections).toBe(22);
    const st = await p.getPullRequest(pr.number);
    expect(st).toMatchObject({ state: "merged", mergeSha: r.mergeSha, mergedBy: "cha-bagan-ops[bot]", mergedByKind: "bot" });
    expect(await p.isAncestor(r.mergeSha!, await p.headOf("main"))).toBe(true);

    const again = await p.merge(pr.number, { expectedHeadSha: pr.headSha, method: "merge", commitTitle: "t", commitMessage: "m" });
    expect(again).toMatchObject({ merged: true, reason: "already_merged", mergeSha: r.mergeSha });
    expect(await p.headOf("main")).toBe(r.mergeSha);
  });

  it("merge: a branch pushed after approval is head_changed (the forge tracks the real branch head)", async () => {
    const p = makeProvider(new InMemoryLocalForgeStore());
    const pr = await p.openPullRequest(await prInput(p, LEDGER, setPool(23)));
    // Someone pushes another commit onto the PR branch.
    const tree = sh(["--git-dir", bare, "rev-parse", `${pr.headSha}^{tree}`], root);
    const extra = sh(["--git-dir", bare, "commit-tree", tree, "-p", pr.headSha, "-m", "sneaky"], root);
    sh(["--git-dir", bare, "-c", "core.hooksPath=" + join(root, "nohooks"), "update-ref", `refs/heads/${pr.branch}`, extra, pr.headSha], root);
    expect((await p.getPullRequest(pr.number)).headSha).toBe(extra);
    const r = await p.merge(pr.number, { expectedHeadSha: pr.headSha, method: "merge", commitTitle: "t", commitMessage: "m" });
    expect(r).toMatchObject({ merged: false, reason: "head_changed" });
  });

  it("merge: the base moved with a conflicting edit → not_mergeable (never resolved by hand); a non-conflicting move still merges", async () => {
    const p = makeProvider(new InMemoryLocalForgeStore());
    const conflicting = await p.openPullRequest(await prInput(p, LEDGER, setPool(24)));
    const clean = await p.openPullRequest(await prInput(p, PAYMENTS, (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 400)));
    devCommit(LEDGER, setPool(26), "dev changes the same line");
    expect((await p.getPullRequest(conflicting.number)).mergeable).toBe(false);
    const r = await p.merge(conflicting.number, { expectedHeadSha: conflicting.headSha, method: "merge", commitTitle: "t", commitMessage: "m" });
    expect(r).toMatchObject({ merged: false, reason: "not_mergeable" });
    expect(r.detail).toContain(LEDGER);

    const baseNow = await p.headOf("main");
    const ok = await p.merge(clean.number, { expectedHeadSha: clean.headSha, method: "merge", commitTitle: "t", commitMessage: "m" });
    expect(ok.merged).toBe(true);
    expect(sh(["--git-dir", bare, "rev-parse", `${ok.mergeSha}^1`], root)).toBe(baseNow);
    // The developer's later commit is preserved.
    expect(JSON.parse((await p.readFile("main", LEDGER))!.content).spec.trafficPolicy.connectionPool.tcp.maxConnections).toBe(26);
  });

  it("merge CAS under concurrency: two instances merging different PRs both land (no lost update); the same PR twice makes exactly one merge commit", async () => {
    const store = new InMemoryLocalForgeStore();
    const a = makeProvider(store);
    const b = makeProvider(store);
    const pr1 = await a.openPullRequest(await prInput(a, "configmaps/ledger-service-config.json", (o) => (o.data.DB_POOL_SIZE = "60")));
    const pr2 = await a.openPullRequest(await prInput(a, "configmaps/kyc-service-config.json", (o) => (o.data.LOG_LEVEL = "warn")));
    const opts = (h: string) => ({ expectedHeadSha: h, method: "merge" as const, commitTitle: "t", commitMessage: "m" });
    let [r1, r2] = await Promise.all([a.merge(pr1.number, opts(pr1.headSha)), b.merge(pr2.number, opts(pr2.headSha))]);
    if (!r1.merged && r1.reason === "transient") r1 = await a.merge(pr1.number, opts(pr1.headSha));
    if (!r2.merged && r2.reason === "transient") r2 = await b.merge(pr2.number, opts(pr2.headSha));
    expect(r1.merged && r2.merged).toBe(true);
    const main = await a.headOf("main");
    expect(await a.isAncestor(pr1.headSha, main)).toBe(true);
    expect(await a.isAncestor(pr2.headSha, main)).toBe(true);

    const pr3 = await a.openPullRequest(await prInput(a, "configmaps/fx-rates-service-config.json", (o) => (o.data.LOG_LEVEL = "debug")));
    const before = await a.headOf("main");
    const [x, y] = await Promise.all([a.merge(pr3.number, opts(pr3.headSha)), b.merge(pr3.number, opts(pr3.headSha))]);
    const merges = sh(["--git-dir", bare, "rev-list", "--merges", `${before}..main`], root).split(/\r?\n/).filter(Boolean);
    expect(merges).toHaveLength(1);
    for (const r of [x, y]) if (r.merged) expect(r.mergeSha).toBe(merges[0]);
    expect([x, y].some((r) => r.merged)).toBe(true);
  });

  it("revertDryRun: a real revert is clean onto a head with unrelated later commits and conflicts when a later commit changed the same lines; no ref moves", async () => {
    const p = makeProvider(new InMemoryLocalForgeStore());
    const cause = devCommit("destinationrules/kyc-service.json", (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 5), "bad pool for kyc");
    devCommit(PAYMENTS, (o) => (o.spec.trafficPolicy.outlierDetection.interval = "20s"), "unrelated file");
    const refs = () => sh(["--git-dir", bare, "for-each-ref"], root);
    const before1 = refs();
    const clean = await p.revertDryRun(cause, "main");
    expect(clean).toMatchObject({ clean: true, conflictedPaths: [] });
    expect(refs()).toBe(before1);
    devCommit("destinationrules/kyc-service.json", (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 6), "later edit of the same line");
    const before2 = refs();
    const conflict = await p.revertDryRun(cause, "main");
    expect(conflict).toMatchObject({ clean: false, conflictedPaths: ["destinationrules/kyc-service.json"] });
    expect(conflict!.detail).toContain("conflicts");
    expect(refs()).toBe(before2);
    // No worktree was ever registered in the bare repository.
    expect(sh(["--git-dir", bare, "worktree", "list", "--porcelain"], root).split(/\r?\n/).filter((l) => l.startsWith("worktree "))).toHaveLength(1);
  });

  it("historyRevisions: one ConfigRevision per changed field per commit, oldest first, from real history", async () => {
    const p = makeProvider(new InMemoryLocalForgeStore());
    const c = devCommit("destinationrules/fx-rates-service.json", (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 7), "EMERGENCY-42 shrink fx pool");
    const revs = await historyRevisions(p, "main", "destinationrules/fx-rates-service.json", { repositoryId: "local/demo-mesh-mesh" });
    const last = revs.filter((r) => r.commitSha === c);
    expect(last).toEqual([
      expect.objectContaining({
        field: "trafficPolicy.connectionPool.tcp.maxConnections",
        currentValue: "7",
        source: "git",
        repository: "local/demo-mesh-mesh",
        objectKind: "DestinationRule",
        objectName: "fx-rates-service",
        author: "Dev Human",
        authorKind: "human",
        isEmergency: true,
      }),
    ]);
    // The seed commit introduced every field ("(absent)" → value).
    expect(revs[0].previousValue).toBe("(absent)");
  });

  it("close and delete are idempotent; deleting a non-ops/ branch is refused; comments are recorded", async () => {
    const store = new InMemoryLocalForgeStore();
    const p = makeProvider(store);
    const pr = await p.openPullRequest(await prInput(p, LEDGER, setPool(27)));
    await p.comment(pr.number, "CI failed; closing");
    await p.closePullRequest(pr.number, "closed by the platform");
    await p.closePullRequest(pr.number, "again");
    expect((await p.getPullRequest(pr.number)).state).toBe("closed");
    expect((await store.get(bare, pr.number))!.comments.map((c) => c.body)).toEqual(["CI failed; closing", "closed by the platform"]);
    await p.deleteBranch(pr.branch);
    await p.deleteBranch(pr.branch);
    expect(sh(["--git-dir", bare, "for-each-ref", `refs/heads/${pr.branch}`], root)).toBe("");
    await expect(p.deleteBranch("main")).rejects.toBeInstanceOf(GitUnsafeInputError);
    await expect(p.deleteBranch("feature/x")).rejects.toBeInstanceOf(GitUnsafeInputError);
    expect(await p.headOf("main")).toMatch(/^[0-9a-f]{40}$/);
    await expect(p.getPullRequest(9999)).rejects.toBeInstanceOf(GitProviderError);
  });

  it("no hook in the repository ever ran for anything the platform did", () => {
    expect(existsSync(marker)).toBe(false);
  });
});
