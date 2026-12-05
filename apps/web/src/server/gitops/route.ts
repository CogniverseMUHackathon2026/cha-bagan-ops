// Which remediation path an action takes (design §1, ADR 0006): the simulated Git-PR adapter (replays, and anything not
// connected) or a real GitOps remediation PR on a connected repository. The decision is pure (decideRoute, unit-tested);
// routeFor only looks the connection up. Replay scenarios A–R have no enabled connection, so they stay "simulated".

import { pathManaged, type ProposedAction } from "@ops/core";
import type { GitOpsConnection } from "@ops/adapters/src/db/gitopsStore";
import { isLiveFeed } from "../scenarios";
import type { IncidentCtx } from "../incidents/context";
import type { Loaded } from "../incidents/service";

/** What routing reads from a connection (a GitOpsConnection satisfies it). */
export type RoutableConnection = Pick<GitOpsConnection, "id" | "repositoryId" | "managedPaths" | "enabled" | "controller"> & {
  validation: { ok: boolean };
};

export type GitRoute<C = GitOpsConnection> =
  | { kind: "simulated"; reason: string }
  | { kind: "gitops"; connection: C }
  | { kind: "refused"; code: "PATH_NOT_MANAGED" | "CONNECTION_INVALID" | "GITOPS_OWNED"; message: string; detail: string; connectionId: string | null; controller: string | null };

/** Live writes: channels that change the running system directly instead of going through Git. */
const LIVE_CHANNELS = new Set(["live_cluster", "mesh_runtime"]);

export interface RouteInput<C extends RoutableConnection> {
  action: Pick<ProposedAction, "id" | "channel" | "target" | "level">;
  /** The incident is a live feed (demo-mesh) rather than a replay. */
  live: boolean;
  /** The enabled connection whose repositoryId equals the action target's repository (null: none). */
  connection: C | null;
  /**
   * For a live write: the enabled connection that owns the target object (its latest revision is in that repository
   * under its managed paths), with the path. null when no connection owns it.
   */
  owner?: { connection: C; path: string } | null;
  env: Pick<NodeJS.ProcessEnv, "REMEDIATION_GIT_ADAPTER" | "GITOPS_REPLAY">;
}

/**
 * The routing rule. gitops only when: channel git_pr, an enabled connection for the target's repository, the target path
 * under its managed paths, and a live feed (or GITOPS_REPLAY=1). REMEDIATION_GIT_ADAPTER=simulated forces the old path;
 * =real refuses a git_pr action that has no usable connection instead of simulating it. A live write on an object an
 * enabled connection owns is refused (GITOPS_OWNED): the platform never mutates GitOps-owned live state directly.
 */
export function decideRoute<C extends RoutableConnection>(i: RouteInput<C>): GitRoute<C> {
  const forced = (i.env.REMEDIATION_GIT_ADAPTER ?? "").trim().toLowerCase();
  const sim = (reason: string): GitRoute<C> => ({ kind: "simulated", reason });
  if (forced === "simulated") return sim("REMEDIATION_GIT_ADAPTER=simulated");
  const eligibleRun = i.live || i.env.GITOPS_REPLAY === "1";
  const t = i.action.target;

  if (i.action.channel !== "git_pr") {
    if (eligibleRun && LIVE_CHANNELS.has(i.action.channel) && i.owner && i.action.level !== "escalate") {
      const c = i.owner.connection;
      return {
        kind: "refused",
        code: "GITOPS_OWNED",
        message: `${t ? `${t.kind}/${t.name}` : "The target"} is managed by ${c.controller} from ${c.repositoryId} (${i.owner.path}): the platform does not change GitOps-owned live state directly`,
        detail: `Change Git instead: a git_pr action on ${c.repositoryId} opens a remediation PR that ${c.controller} syncs. A live write would be re-applied over by the controller.`,
        connectionId: c.id,
        controller: c.controller,
      };
    }
    return sim(`channel ${i.action.channel} is not a Git change`);
  }
  if (!eligibleRun) return sim("replay run (set GITOPS_REPLAY=1 to route replays through a connection)");
  const forceReal = forced === "real";
  const c = i.connection;
  if (!c || !c.enabled) {
    if (!forceReal) return sim(`no enabled GitOps connection for ${t?.repository ?? "(no repository)"}`);
    return {
      kind: "refused",
      code: "CONNECTION_INVALID",
      message: `REMEDIATION_GIT_ADAPTER=real, but no enabled GitOps connection exists for ${t?.repository ?? "the action's repository"}`,
      detail: "Connect and enable the repository in Settings → GitOps, or unset REMEDIATION_GIT_ADAPTER",
      connectionId: null,
      controller: null,
    };
  }
  if (!c.validation.ok) {
    return {
      kind: "refused",
      code: "CONNECTION_INVALID",
      message: `GitOps connection ${c.id} for ${c.repositoryId} failed its last validation`,
      detail: "Re-validate the connection in Settings → GitOps (POST /api/gitops/connections/validate) and fix the failing checks",
      connectionId: c.id,
      controller: c.controller,
    };
  }
  const path = t?.path;
  if (!path || !pathManaged(path, c.managedPaths)) {
    return {
      kind: "refused",
      code: "PATH_NOT_MANAGED",
      message: `${path ?? "The action's target path"} is not under the managed paths of ${c.id} (${c.managedPaths.join(", ")})`,
      detail: "The platform writes only managed paths of a connected repository; add the path to the connection or re-plan",
      connectionId: c.id,
      controller: c.controller,
    };
  }
  return { kind: "gitops", connection: c };
}

/** The enabled connection that owns an object of the incident (latest revision of kind/name in a connected repo). */
async function ownerOf(ctx: IncidentCtx, l: Loaded, action: ProposedAction): Promise<{ connection: GitOpsConnection; path: string } | null> {
  const t = action.target;
  if (!t) return null;
  const rev = l.analysis.revisions
    .filter((r) => r.objectKind === t.kind && r.objectName === t.name && r.repository && r.path)
    .sort((x, y) => y.committedAtMs - x.committedAtMs)[0];
  const repo = t.repository ?? rev?.repository;
  const path = t.path ?? rev?.path;
  if (!repo || !path) return null;
  const c = await ctx.gitops.enabledConnectionFor(repo);
  return c && pathManaged(path, c.managedPaths) ? { connection: c, path } : null;
}

/** routeFor(ctx, l, action) from the design (§10 WP4): looks up the connection(s) and applies decideRoute. */
export async function routeFor(ctx: IncidentCtx, l: Loaded, action: ProposedAction): Promise<GitRoute> {
  const env = { REMEDIATION_GIT_ADAPTER: process.env.REMEDIATION_GIT_ADAPTER, GITOPS_REPLAY: process.env.GITOPS_REPLAY };
  const live = isLiveFeed(l.row.scenarioId);
  // Nothing to look up for a replay that is not opted in, or when the simulated adapter is forced: replays never touch
  // the gitops tables.
  if (env.REMEDIATION_GIT_ADAPTER === "simulated" || (!live && env.GITOPS_REPLAY !== "1")) return decideRoute<GitOpsConnection>({ action, live, connection: null, owner: null, env });
  if (action.channel === "git_pr") {
    const repo = action.target?.repository;
    const connection = repo ? await ctx.gitops.enabledConnectionFor(repo) : null;
    return decideRoute<GitOpsConnection>({ action, live, connection, env });
  }
  if (LIVE_CHANNELS.has(action.channel)) return decideRoute<GitOpsConnection>({ action, live, connection: null, owner: await ownerOf(ctx, l, action), env });
  return decideRoute<GitOpsConnection>({ action, live, connection: null, owner: null, env });
}
