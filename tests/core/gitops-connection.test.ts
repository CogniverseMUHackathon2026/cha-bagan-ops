// GitOps connection input rules: branch/path/locator injection refused, token-shaped values refused, managed paths.

import { describe, expect, it } from "vitest";
import {
  findSecretInBody,
  isOpsBranch,
  isSafeBranchName,
  isSafeLocator,
  isSafeRepoPath,
  isUnderRoot,
  looksLikeSecret,
  pathManaged,
  remediationBranchName,
  validateConnectionInput,
} from "@ops/core";

const good = {
  provider: "local",
  locator: "D:/work/demo-mesh/.gitops/mesh.git",
  repository_id: "local/demo-mesh-mesh",
  target_branch: "main",
  managed_paths: ["destinationrules/", "virtualservices"],
  controller: "demo-mesh-sync",
  allow_platform_merge: true,
};

describe("validateConnectionInput", () => {
  it("accepts a valid local connection with defaults", () => {
    const r = validateConnectionInput(good);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ provider: "local", managedPaths: ["destinationrules", "virtualservices"], mergeMode: "platform", ciTimeoutS: 600, syncTimeoutS: 300, enabled: false, auth: { kind: "none" } });
  });

  it("refuses any token-shaped value anywhere with SECRET_IN_BODY", () => {
    for (const tok of ["ghp_abc123", "github_pat_11AA", "ghs_x", "gho_y"]) {
      const r = validateConnectionInput({ ...good, provider: "github", locator: "o/r", auth: { kind: "token_ref", ref: tok } });
      expect(r).toMatchObject({ ok: false, code: "SECRET_IN_BODY" });
    }
    expect(validateConnectionInput({ ...good, note: { nested: ["github_pat_zzz"] } })).toMatchObject({ ok: false, code: "SECRET_IN_BODY", errors: [{ field: "note.nested[0]" }] });
  });

  it("token_ref must name an env var; github needs auth", () => {
    expect(validateConnectionInput({ ...good, provider: "github", locator: "o/r", auth: { kind: "token_ref", ref: "env:GITOPS_GITHUB_TOKEN" } }).ok).toBe(true);
    expect(validateConnectionInput({ ...good, provider: "github", locator: "o/r", auth: { kind: "token_ref", ref: "plain-value" } }).ok).toBe(false);
    expect(validateConnectionInput({ ...good, provider: "github", locator: "o/r" }).ok).toBe(false);
  });

  it("refuses branch injection, ops/ target branches, and path traversal in managed paths", () => {
    for (const b of ["--upload-pack=evil", "-x", "main..dev", "ops/x", "a b", "main.lock", "@{1}"]) {
      expect(validateConnectionInput({ ...good, target_branch: b }).ok, b).toBe(false);
    }
    for (const p of ["../etc", "/abs", "-rf", "a/../../b", "a\\b", "C:/x", ""]) {
      expect(validateConnectionInput({ ...good, managed_paths: [p] }).ok, p).toBe(false);
    }
    expect(validateConnectionInput({ ...good, managed_paths: [] }).ok).toBe(false);
  });

  it("refuses unsafe locators", () => {
    expect(validateConnectionInput({ ...good, locator: "relative/repo.git" }).ok).toBe(false);
    expect(validateConnectionInput({ ...good, locator: "/srv/../etc/repo.git" }).ok).toBe(false);
    expect(validateConnectionInput({ ...good, locator: "--config=x" }).ok).toBe(false);
    expect(validateConnectionInput({ ...good, provider: "github", locator: "owner/repo/extra", auth: { kind: "token_ref", ref: "env:T" } }).ok).toBe(false);
  });

  it("platform merge needs explicit consent; forge_human does not", () => {
    const { allow_platform_merge: _a, ...noConsent } = good;
    void _a;
    expect(validateConnectionInput(noConsent)).toMatchObject({ ok: false, errors: [{ field: "allow_platform_merge", code: "CONSENT_REQUIRED" }] });
    expect(validateConnectionInput({ ...noConsent, merge_mode: "forge_human" }).ok).toBe(true);
    expect(validateConnectionInput(noConsent, { requireMergeConsent: false }).ok).toBe(true);
  });

  it("timeouts are bounded like the migration's CHECK constraints", () => {
    expect(validateConnectionInput({ ...good, ci_timeout_s: 10 }).ok).toBe(false);
    expect(validateConnectionInput({ ...good, ci_timeout_s: 7201 }).ok).toBe(false);
    expect(validateConnectionInput({ ...good, sync_timeout_s: 86400 }).ok).toBe(true);
    expect(validateConnectionInput({ ...good, sync_timeout_s: 1.5 }).ok).toBe(false);
  });
});

describe("path and branch helpers", () => {
  it("pathManaged: exact files and directory prefixes only, never by string prefix of a sibling", () => {
    expect(pathManaged("destinationrules/ledger.json", ["destinationrules"])).toBe(true);
    expect(pathManaged("destinationrules/ledger.json", ["destinationrules/"])).toBe(true);
    expect(pathManaged("destinationrules-old/ledger.json", ["destinationrules"])).toBe(false);
    expect(pathManaged("destinationrules/../secrets.json", ["destinationrules"])).toBe(false);
    expect(pathManaged("a.json", ["a.json"])).toBe(true);
  });

  it("isOpsBranch only allows ops/ branches with a strict alphabet", () => {
    expect(isOpsBranch("ops/revert/inc-1/act-1-abc")).toBe(true);
    expect(isOpsBranch("main")).toBe(false);
    expect(isOpsBranch("ops/../main")).toBe(false);
    expect(isOpsBranch("ops/UPPER")).toBe(false);
    expect(isSafeBranchName("feature/x")).toBe(true);
    expect(isSafeRepoPath("a/b.json")).toBe(true);
  });

  it("remediationBranchName is deterministic and always an ops/ branch", () => {
    const i = { incidentId: "INC 9/../X", actionId: "--act", strategy: "field_forward_fix" as const, diffDigest: "abcdef0123456789" };
    const b = remediationBranchName(i);
    expect(b).toBe(remediationBranchName(i));
    expect(isOpsBranch(b)).toBe(true);
    expect(b.startsWith("ops/fix/")).toBe(true);
    expect(remediationBranchName({ incidentId: "INC-042", actionId: "ACT-7", strategy: "commit_revert", diffDigest: "abcdef0123456789" })).toBe("ops/revert/inc-042/act-7-abcdef012345");
  });

  it("isUnderRoot keeps a local repo inside GITOPS_LOCAL_ROOT (lexically, either separator, case-insensitive drive)", () => {
    expect(isUnderRoot("D:\\work\\demo-mesh\\.gitops\\mesh.git", "d:/work/demo-mesh/.gitops")).toBe(true);
    expect(isUnderRoot("D:/work/demo-mesh/.gitops/../../secret.git", "D:/work/demo-mesh/.gitops")).toBe(false);
    expect(isUnderRoot("/srv/gitops-evil/x.git", "/srv/gitops")).toBe(false);
    expect(isSafeLocator("local", "/srv/gitops/mesh.git")).toBe(true);
  });

  it("looksLikeSecret / findSecretInBody", () => {
    expect(looksLikeSecret("ghp_123")).toBe(true);
    expect(looksLikeSecret("env:GITOPS_GITHUB_TOKEN")).toBe(false);
    expect(findSecretInBody({ a: [{ b: "ok" }] })).toBeNull();
  });
});
