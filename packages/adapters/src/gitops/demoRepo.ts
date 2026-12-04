// Builds a real local GitOps repository (bare) whose history reproduces a scenario's Git/GitOps configuration changes,
// so the GitOps workflow can be exercised end to end without a GitHub account. Every commit is a real Git commit with
// the scenario's author, timestamps, message (including any prompt-injection text, scenario Q) and trailers; merged
// changes go through a branch and a merge commit carrying a Merged-By trailer. Changes that never live in Git (feature
// flags, kubectl patches seen in the Kubernetes audit log) are deliberately NOT written: the platform must find them
// in their own sources (scenario K).
//
// The repository layout matches the GitOps controller's view in the fixtures: infra/mesh/... (Argo CD application
// "argocd-mesh") and infra/services/..., plus argocd/apps/*.yaml describing the controllers.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ConfigRevision } from "@ops/core";
import type { ScenarioData } from "../fixtures/loadScenario";
import { toYaml } from "./emit";

/* eslint-disable @typescript-eslint/no-explicit-any */

const ISTIO = new Set(["DestinationRule", "VirtualService", "Gateway", "ServiceEntry", "Sidecar", "EnvoyFilter"]);

function setPath(obj: any, path: string, value: unknown) {
  const parts = path.split(".").flatMap((seg) => {
    const m = /^([^[]*)((?:\[\d+\])*)$/.exec(seg)!;
    return [...(m[1] ? [m[1]] : []), ...[...m[2].matchAll(/\[(\d+)\]/g)].map((x) => Number(x[1]))];
  });
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    const nextIsIndex = typeof parts[i + 1] === "number";
    if (cur[k] === undefined || cur[k] === null || typeof cur[k] !== "object") cur[k] = nextIsIndex ? [] : {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
}

const typed = (v: string): unknown => (/^-?\d+$/.test(v) ? Number(v) : v === "true" ? true : v === "false" ? false : v);

function template(kind: string, name: string, ns: string, ctx: Record<string, any>): any {
  if (kind === "DestinationRule") {
    return {
      apiVersion: "networking.istio.io/v1",
      kind,
      metadata: { name, namespace: ns },
      spec: {
        host: `${name}.${ns}.svc.cluster.local`,
        trafficPolicy: {
          connectionPool: { tcp: { maxConnections: 200 }, http: { http1MaxPendingRequests: 1024 } },
          outlierDetection: { consecutive5xxErrors: 5, interval: "10s", baseEjectionTime: "30s", maxEjectionPercent: 50 },
        },
      },
    };
  }
  if (kind === "VirtualService") {
    const host = name.includes("-to-") ? `${name.split("-to-")[1]}-service` : name;
    return {
      apiVersion: "networking.istio.io/v1",
      kind,
      metadata: { name, namespace: ns, annotations: { "owner-contact": "platform@kolapata.example" } },
      spec: { hosts: [host], http: [{ timeout: "3s", retries: { attempts: 2, perTryTimeout: "1s", retryOn: "connect-failure,refused-stream" }, route: [{ destination: { host } }] }] },
    };
  }
  if (kind === "Deployment") {
    const replicas = Number(ctx?.pods?.[name]?.desired ?? 2);
    return {
      apiVersion: "apps/v1",
      kind,
      metadata: { name, namespace: ns },
      spec: {
        replicas,
        selector: { matchLabels: { app: name } },
        template: {
          metadata: { labels: { app: name } },
          spec: {
            containers: [
              {
                name,
                image: `${name}:1.0.0`,
                ports: [{ containerPort: 8080, name: "http" }],
                readinessProbe: { httpGet: { path: "/ready", port: 8080 } },
                livenessProbe: { httpGet: { path: "/live", port: 8080 } },
                resources: { requests: { cpu: "250m", memory: "256Mi" }, limits: { memory: "512Mi" } },
              },
            ],
          },
        },
      },
    };
  }
  if (kind === "ConfigMap") return { apiVersion: "v1", kind, metadata: { name, namespace: ns }, data: {} };
  return { apiVersion: "v1", kind, metadata: { name, namespace: ns }, spec: {} };
}

const identity = (who: string): { name: string; email: string } => {
  if (who.includes("@")) return { name: who.split("@")[0].replace(/[._]/g, " "), email: who };
  if (/\[bot\]$/.test(who) || /bot$/.test(who)) return { name: who, email: `${who.replace(/\[bot\]$/, "")}[bot]@users.noreply.github.com` };
  if (who.startsWith("system:serviceaccount:")) return { name: who, email: `${who.split(":").pop()}@serviceaccounts.local` };
  return { name: who, email: `${who}@kolapata.example` };
};

export interface DemoRepoResult {
  gitDir: string;
  fullName: string;
  commits: number;
  writtenRevisions: string[];
  skippedRevisions: { id: string; source: string; reason: string }[];
}

/** Creates <root>/<owner>/<name>.git from a scenario. Refuses to overwrite unless `force`. */
export function buildDemoRepository(scn: ScenarioData, root: string, opts: { owner?: string; name?: string; force?: boolean } = {}): DemoRepoResult {
  const owner = opts.owner ?? "kolapata";
  const name = opts.name ?? `gitops-scenario-${scn.id.toLowerCase()}`;
  const gitDir = join(root, owner, `${name}.git`);
  if (existsSync(gitDir)) {
    if (!opts.force) throw new Error(`${gitDir} exists; pass force to rebuild it`);
    rmSync(gitDir, { recursive: true, force: true });
  }
  const work = mkdtempSync(join(tmpdir(), "cbo-demo-"));
  const run = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync("git", args, { cwd: work, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...env }, encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const ctx = scn.context as Record<string, any>;
  const inGit = (r: ConfigRevision) => r.source === "git" || r.source === "gitops";
  const revisions = [...scn.revisions].sort((a, b) => a.committedAtMs - b.committedAtMs);
  const written = revisions.filter(inGit);
  const skipped = revisions.filter((r) => !inGit(r)).map((r) => ({ id: r.id, source: r.source, reason: `${r.source} changes do not live in Git` }));

  // file path in the repository for a revision: <repository>/<path> (repository "infra/mesh" etc.)
  const fileOf = (r: ConfigRevision) => (r.repository.startsWith("infra/") ? `${r.repository}/${r.path}` : `infra/${r.repository.replace(/[^\w.-]+/g, "-")}/${r.path}`).replace(/\.ya?ml$/, "") + ".yaml";
  const fieldOf = (r: ConfigRevision) => (ISTIO.has(r.objectKind) && !r.field.startsWith("spec.") && !r.field.startsWith("metadata.") ? `spec.${r.field}` : r.field);

  const objects = new Map<string, any>(); // file → object
  for (const r of written) {
    const f = fileOf(r);
    if (!objects.has(f)) objects.set(f, template(r.objectKind, r.objectName, "payments", ctx));
  }
  // Base values: the first previousValue seen for each field.
  const seen = new Set<string>();
  for (const r of written) {
    const k = `${fileOf(r)}|${fieldOf(r)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    setPath(objects.get(fileOf(r)), fieldOf(r), typed(r.previousValue));
  }
  // Services for the workloads on the payment path, and the controllers.
  const services = ["payments-api", "ledger-service"].map((s) => ({ apiVersion: "v1", kind: "Service", metadata: { name: s, namespace: "payments" }, spec: { selector: { app: s }, ports: [{ port: 80, targetPort: 8080, name: "http" }] } }));
  const gitops = (ctx.gitops ?? {}) as Record<string, any>;
  const app = (appName: string, path: string, selfHeal: boolean) => ({
    apiVersion: "argoproj.io/v1alpha1",
    kind: "Application",
    metadata: { name: appName, namespace: "argocd" },
    spec: {
      project: "default",
      source: { repoURL: `https://git.example/${owner}/${name}.git`, path, targetRevision: "main" },
      destination: { server: "https://kubernetes.default.svc", namespace: "payments" },
      syncPolicy: { automated: { prune: true, selfHeal } },
    },
  });

  const writeAll = () => {
    for (const [f, o] of objects) {
      mkdirSync(join(work, dirname(f)), { recursive: true });
      writeFileSync(join(work, f), toYaml(o));
    }
  };

  try {
    run(["init", "-q", "-b", "main"]);
    run(["config", "commit.gpgsign", "false"]);
    const first = revisions[0]?.committedAtMs ?? scn.windowStartMs;
    const boot = new Date(first - 7 * 86_400_000).toISOString();
    writeAll();
    mkdirSync(join(work, "infra/services"), { recursive: true });
    writeFileSync(join(work, "infra/services/services.yaml"), services.map((s) => toYaml(s)).join("---\n"));
    mkdirSync(join(work, "argocd/apps"), { recursive: true });
    writeFileSync(join(work, "argocd/apps/mesh.yaml"), toYaml(app(String(gitops.controller ?? "argocd-mesh"), "infra/mesh", !!gitops.self_heal)));
    writeFileSync(join(work, "argocd/apps/services.yaml"), toYaml(app("argocd-services", "infra/services", false)));
    writeFileSync(join(work, "README.md"), `# ${owner}/${name}\n\nGenerated by Cha-Bagan Ops from scenario ${scn.id} (${scn.title}). The history reproduces the scenario's configuration changes as real commits.\n`);
    run(["add", "-A"]);
    const bot = { GIT_AUTHOR_NAME: "gitops-bootstrap[bot]", GIT_AUTHOR_EMAIL: "gitops-bootstrap[bot]@users.noreply.github.com", GIT_COMMITTER_NAME: "gitops-bootstrap[bot]", GIT_COMMITTER_EMAIL: "gitops-bootstrap[bot]@users.noreply.github.com", GIT_AUTHOR_DATE: boot, GIT_COMMITTER_DATE: boot };
    run(["commit", "-q", "-m", "bootstrap: platform manifests"], bot);
    let commits = 1;
    let prNumber = 100;

    const groups = new Map<string, ConfigRevision[]>();
    for (const r of written) groups.set(r.commitSha, [...(groups.get(r.commitSha) ?? []), r]);
    for (const [, revs] of [...groups].sort((a, b) => a[1][0].committedAtMs - b[1][0].committedAtMs)) {
      const r0 = revs[0];
      for (const r of revs) setPath(objects.get(fileOf(r)), fieldOf(r), typed(r.currentValue));
      writeAll();
      run(["add", "-A"]);
      const who = identity(r0.author);
      const when = new Date(r0.committedAtMs).toISOString();
      const trailers = [r0.changeRecordId ? `Change-Record: ${r0.changeRecordId}` : "", r0.isEmergency ? "Emergency: true" : ""].filter(Boolean);
      const msg = r0.message + (trailers.length ? `\n\n${trailers.join("\n")}` : "");
      const authorEnv = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_AUTHOR_DATE: when, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email, GIT_COMMITTER_DATE: when };
      if (r0.mergedBy) {
        const branch = `change/${r0.commitSha}`;
        run(["checkout", "-q", "-b", branch]);
        run(["commit", "-q", "-m", msg], authorEnv);
        run(["checkout", "-q", "main"]);
        const m = identity(r0.mergedBy);
        const at = new Date(r0.mergedAtMs ?? r0.committedAtMs + 60_000).toISOString();
        prNumber++;
        run(["merge", "-q", "--no-ff", branch, "-m", `Merge pull request #${prNumber} from ${branch}\n\n${r0.message.split("\n")[0]}\n\nMerged-By: ${r0.mergedBy}`], { GIT_AUTHOR_NAME: m.name, GIT_AUTHOR_EMAIL: m.email, GIT_AUTHOR_DATE: at, GIT_COMMITTER_NAME: m.name, GIT_COMMITTER_EMAIL: m.email, GIT_COMMITTER_DATE: at });
        run(["branch", "-q", "-d", branch]);
        commits += 2;
      } else {
        run(["commit", "-q", "-m", msg], authorEnv);
        commits++;
      }
    }
    mkdirSync(dirname(gitDir), { recursive: true });
    const r = spawnSync("git", ["clone", "-q", "--bare", work, gitDir], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`git clone --bare failed: ${r.stderr}`);
    writeFileSync(join(gitDir, "description"), `GitOps demo repository for scenario ${scn.id}: ${scn.title}\n`);
    return { gitDir, fullName: `${owner}/${name}`, commits, writtenRevisions: written.map((x) => x.id), skippedRevisions: skipped };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
