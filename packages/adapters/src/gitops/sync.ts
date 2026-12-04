// GitOps sync status adapters.
//  * ArgoCdSync: Argo CD's REST API (GET /api/v1/applications/{name}) with a read-only API token.
//  * SimulatedGitOpsSync: no controller and no cluster. It reports the branch HEAD as applied once `delayMs` has
//    passed since that commit; everything it returns carries simulated: true and is labelled SIMULATED in the UI.
//    It exists so the saga can be exercised end to end locally; it is never presented as a real deployment.

import { GitAccessError, type GitHost, type GitOpsSyncPort, type SyncStatus } from "@ops/core";
import type { FetchLike } from "./github";

/* eslint-disable @typescript-eslint/no-explicit-any */

const SYNC = new Set(["Synced", "OutOfSync", "Unknown"]);
const HEALTH = new Set(["Healthy", "Progressing", "Degraded", "Missing", "Suspended", "Unknown"]);
const OP = new Set(["Succeeded", "Running", "Failed", "Error"]);

export class ArgoCdSync implements GitOpsSyncPort {
  readonly simulated = false;
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly f: FetchLike = fetch,
  ) {}

  async status(application: string): Promise<SyncStatus> {
    if (!/^[a-z0-9][a-z0-9.-]{0,252}$/.test(application)) throw new GitAccessError(422, "INVALID_APPLICATION", "Invalid Argo CD application name");
    let res: Response;
    try {
      res = await this.f(`${this.baseUrl.replace(/\/$/, "")}/api/v1/applications/${encodeURIComponent(application)}`, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new GitAccessError(502, "ARGOCD_UNREACHABLE", `Argo CD did not answer: ${(e as Error).message}`);
    }
    if (res.status === 401 || res.status === 403) throw new GitAccessError(403, "ARGOCD_FORBIDDEN", "Argo CD refused the token");
    if (res.status === 404) throw new GitAccessError(404, "ARGOCD_APP_NOT_FOUND", `Argo CD has no application ${application}`);
    if (!res.ok) throw new GitAccessError(502, "ARGOCD_ERROR", `Argo CD answered ${res.status}`);
    const j: any = await res.json();
    const st = j?.status ?? {};
    const phase = st.operationState?.phase;
    return {
      application,
      revision: st.sync?.revision ?? null,
      sync: SYNC.has(st.sync?.status) ? st.sync.status : "Unknown",
      health: HEALTH.has(st.health?.status) ? st.health.status : "Unknown",
      operation: OP.has(phase) ? phase : "None",
      reconciledAtMs: st.reconciledAt ? Date.parse(st.reconciledAt) : null,
      message: st.operationState?.message ?? st.conditions?.[0]?.message ?? null,
      simulated: false,
      source: `Argo CD ${this.baseUrl}`,
    };
  }
}

export class SimulatedGitOpsSync implements GitOpsSyncPort {
  readonly simulated = true;
  constructor(
    private readonly host: GitHost,
    private readonly repository: string,
    private readonly branch: string,
    private readonly opts: { delayMs?: number; fail?: boolean; now?: () => number } = {},
  ) {}

  async status(application: string): Promise<SyncStatus> {
    const now = this.opts.now?.() ?? Date.now();
    const delay = this.opts.delayMs ?? 5_000;
    const { items } = await this.host.listCommits(this.repository, this.branch, { page: 1, perPage: 20 });
    const head = items[0];
    const base = { application, simulated: true, source: "simulated controller (no cluster)", reconciledAtMs: now } as const;
    if (!head) return { ...base, revision: null, sync: "Unknown", health: "Unknown", operation: "None", message: "SIMULATED: the branch has no commits" };
    if (this.opts.fail) {
      return { ...base, revision: items[1]?.sha ?? null, sync: "OutOfSync", health: "Degraded", operation: "Failed", message: `SIMULATED sync failure applying ${head.sha.slice(0, 7)} (GITOPS_SIM_SYNC_FAIL=1)` };
    }
    // Commit times are seconds; the controller "applies" a commit `delay` after it lands.
    const applied = items.find((c) => c.committedAtMs + delay <= now) ?? null;
    const synced = applied?.sha === head.sha;
    return {
      ...base,
      revision: applied?.sha ?? null,
      sync: synced ? "Synced" : "OutOfSync",
      health: synced ? "Healthy" : "Progressing",
      operation: synced ? "Succeeded" : "Running",
      message: synced ? `SIMULATED: ${head.sha.slice(0, 7)} applied` : `SIMULATED: applying ${head.sha.slice(0, 7)}`,
    };
  }
}
