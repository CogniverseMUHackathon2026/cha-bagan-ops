#!/usr/bin/env node
// demo-mesh GitOps setup: a local "remote" Git repository for the mesh config, the way a team keeps its mesh repo.
//
//   pnpm mesh:gitops-init                 (node demo-mesh/gitops-init.mjs [--reset] [--branch main] [--push-to <url>])
//
// Creates, under demo-mesh/.gitops/ (gitignored):
//   mesh.git  a bare repository (the "remote"), seeded with demo-mesh/mesh/** at its root (destinationrules/…, …)
//             on branch main, in one commit;
//   work/     a clone of it: edit, `git commit`, `git push` there, and the GitOps controller
//             (`pnpm mesh --gitops`) syncs the pushed commit to the running mesh.
// Running it again changes nothing (idempotent). --reset deletes demo-mesh/.gitops/ and starts over.
// --push-to <url> also pushes main to a repository of yours (e.g. on GitHub), with your own git credentials; the
// platform never pushes anything.
//
// It never touches this project's own Git history: every git command runs with an explicit directory inside
// demo-mesh/.gitops/, no hooks, and no prompt.

import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { redactSource, runGit } from "./runtime/gitops-controller.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const GITOPS = join(ROOT, ".gitops");
const BARE = join(GITOPS, "mesh.git");
const WORK = join(GITOPS, "work");
const HOOKS = join(GITOPS, "no-hooks");
const MESH = join(ROOT, "mesh");
const SEED_AUTHOR = ["-c", "user.name=demo-mesh gitops-init", "-c", "user.email=gitops-init@demo-mesh.local"];

function parseArgs(argv) {
  const o = { reset: false, branch: "main", pushTo: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const flag = a.split("=")[0];
    const val = () => {
      const v = a.includes("=") ? a.split("=").slice(1).join("=") : argv[++i];
      if (v === undefined || v.startsWith("-")) fail(`${flag} needs a value`);
      return v;
    };
    if (flag === "--reset") o.reset = true;
    else if (flag === "--branch") o.branch = val();
    else if (flag === "--push-to") o.pushTo = val();
    else if (flag === "--help" || flag === "-h") {
      console.log("usage: node demo-mesh/gitops-init.mjs [--reset] [--branch main] [--push-to <git url>]");
      process.exit(0);
    } else fail(`unknown option ${a} (try --help)`);
  }
  if (!/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,100}$/.test(o.branch)) fail(`invalid branch name ${JSON.stringify(o.branch)}`);
  return o;
}

function fail(msg) {
  console.error(`gitops-init: ${msg}`);
  process.exit(2);
}

const git = async (args, cwd, extra = {}) => {
  const r = await runGit(args, { cwd, hooksDir: HOOKS, timeoutMs: 60_000, ...extra });
  if (!r.ok) throw new Error(`git ${args.filter((x) => !x.startsWith("user.")).slice(0, 3).join(" ")} failed: ${redactSource(r.error ?? "")}`);
  return typeof r.stdout === "string" ? r.stdout.trim() : r.stdout;
};
const exists = (p) => stat(p).then(() => true, () => false);

async function headOf(branch) {
  const r = await runGit(["--git-dir", BARE, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], { hooksDir: HOOKS });
  return r.ok ? r.stdout.trim() : null;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const v = await runGit(["--version"]);
  if (!v.ok) fail("git is not installed (or not on PATH)");

  if (o.reset) {
    // Only ever this one folder, inside demo-mesh/.
    if (relative(ROOT, GITOPS) !== ".gitops") fail("refusing to delete an unexpected path");
    await rm(GITOPS, { recursive: true, force: true });
    console.log("gitops-init: removed demo-mesh/.gitops/");
  }
  await mkdir(HOOKS, { recursive: true });

  let head = (await exists(BARE)) ? await headOf(o.branch) : null;
  if (head) {
    console.log(`gitops-init: ${rel(BARE)} already exists (${o.branch} at ${head.slice(0, 7)}); nothing to seed`);
  } else {
    if (!(await exists(BARE))) await git(["init", "--bare", "--quiet", `--initial-branch=${o.branch}`, BARE], GITOPS);
    // Seed in a temporary clone, so work/ is created only from the finished remote.
    const seed = join(GITOPS, `.seed-${process.pid}`);
    await rm(seed, { recursive: true, force: true });
    await git(["init", "--quiet", `--initial-branch=${o.branch}`, seed], GITOPS);
    for (const d of await readdir(MESH, { withFileTypes: true })) {
      if (d.isDirectory()) await cp(join(MESH, d.name), join(seed, d.name), { recursive: true });
    }
    await git(["-c", "core.autocrlf=false", "add", "--all"], seed);
    await git([...SEED_AUTHOR, "commit", "--quiet", "-m", "seed: demo-mesh mesh config (DestinationRules, VirtualServices, EnvoyFilter, ConfigMaps)"], seed);
    await git(["push", "--quiet", BARE, `HEAD:refs/heads/${o.branch}`], seed);
    await rm(seed, { recursive: true, force: true });
    head = await headOf(o.branch);
    console.log(`gitops-init: created ${rel(BARE)} with ${o.branch} at ${head?.slice(0, 7)} (seeded from demo-mesh/mesh/)`);
  }

  if (await exists(join(WORK, ".git"))) {
    console.log(`gitops-init: ${rel(WORK)} already exists; leaving it as it is`);
  } else {
    await git(["clone", "--quiet", "--branch", o.branch, "--", BARE, WORK], GITOPS);
    console.log(`gitops-init: cloned it to ${rel(WORK)} (edit, commit and push there)`);
  }

  if (o.pushTo) {
    await git(["push", "--", o.pushTo, `refs/heads/${o.branch}:refs/heads/${o.branch}`], WORK, { timeoutMs: 120_000 });
    console.log(`gitops-init: pushed ${o.branch} to ${redactSource(o.pushTo)} (with your own git credentials)`);
  }

  console.log("");
  console.log("next:");
  console.log(`  pnpm mesh --gitops --self-heal          # the mesh syncs ${rel(BARE)} (${o.branch}) to its live config`);
  console.log(`  cd ${rel(WORK)}`);
  console.log(`  # edit destinationrules/ledger-service.json, then: git commit -am "lower ledger pool" && git push`);
}

const rel = (p) => relative(resolve(ROOT, ".."), p).split("\\").join("/");

main().catch((e) => {
  console.error(`gitops-init: ${e.message}`);
  process.exit(1);
});
