// Creates local GitOps demo repositories from scenario fixtures (real bare Git repositories, real commits).
//   npx tsx scripts/gitops/make-demo-repo.ts                 # scenarios A F G I J K L P Q
//   npx tsx scripts/gitops/make-demo-repo.ts --scenario A --force
// Root: GITOPS_LOCAL_ROOT (default ./.gitops-repos, gitignored). Connect them in the app under GitOps → Connect →
// "Local repository". To demo against GitHub instead, push one: git -C <root>/kolapata/gitops-scenario-a.git push <url> main
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadScenarioFile } from "../../packages/adapters/src/fixtures/loadScenario";
import { buildDemoRepository } from "../../packages/adapters/src/gitops/demoRepo";

const args = process.argv.slice(2);
const pick = (flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const root = resolve(process.env.GITOPS_LOCAL_ROOT ?? ".gitops-repos");
const only = pick("--scenario");
const ids = only ? [only.toUpperCase()] : ["A", "F", "G", "I", "J", "K", "L", "P", "Q"];
const force = args.includes("--force");

for (const id of ids) {
  const file = [resolve(`fixtures/scenario-${id}.compact.json`), resolve(`fixtures/advanced/scenario-${id}.compact.json`)].find(existsSync);
  if (!file) {
    console.error(`scenario ${id}: no fixture`);
    process.exitCode = 1;
    continue;
  }
  try {
    const r = buildDemoRepository(loadScenarioFile(file), root, { force });
    console.log(`${r.fullName}: ${r.commits} commits at ${r.gitDir}${r.skippedRevisions.length ? ` (not in Git: ${r.skippedRevisions.map((s) => `${s.id} ${s.source}`).join(", ")})` : ""}`);
  } catch (e) {
    console.error(`scenario ${id}: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
