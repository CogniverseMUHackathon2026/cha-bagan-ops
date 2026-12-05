// Composition root for the incident services: the shared Ctx plus the incident adapters.
// Applies any new migration once per process (the base Ctx may have been created before 002 existed).
// Only the migration is cached: the store objects are cheap wrappers around the shared pool and are built
// per call, so a hot reload never keeps serving an old adapter class.

import { migrate } from "@ops/adapters";
import { PgHeartbeat, PgIdempotencyStore, PgIncidentStore, PgOutbox, PgSettingsStore } from "@ops/adapters/src/db/incidentStore";
import { PgCorrectionStore } from "@ops/adapters/src/db/correctionStore";
import { PgLiveRemediationStore } from "@ops/adapters/src/db/liveRemediationStore";
import { PgGitOpsStore } from "@ops/adapters/src/db/gitopsStore";
import { getCtx, type Ctx } from "../context";
import { repoPath } from "../paths";

export interface IncidentCtx extends Ctx {
  incidents: PgIncidentStore;
  idempotency: PgIdempotencyStore;
  settings: PgSettingsStore;
  outbox: PgOutbox;
  heartbeat: PgHeartbeat;
  /** R14 operator corrections (recorded on one incident, reused on later ones). */
  corrections: PgCorrectionStore;
  /** Remediation orders for live feeds (demo-mesh applies them to the real system and reports back). */
  liveRemediations: PgLiveRemediationStore;
  /** Real GitOps remediation (ADR 0006): connections, remediation PRs and controller reports. */
  gitops: PgGitOpsStore;
}

const g = globalThis as unknown as { __opsIncidentMigrated?: Promise<Ctx>; __opsGitopsMigrated?: Promise<unknown> };

export async function getIncidentCtx(): Promise<IncidentCtx> {
  if (!g.__opsIncidentMigrated) {
    g.__opsIncidentMigrated = (async () => {
      const base = await getCtx();
      await migrate(base.sql, repoPath("packages/adapters/src/db/migrations"));
      return base;
    })().catch((err) => {
      g.__opsIncidentMigrated = undefined;
      throw err;
    });
  }
  const base = await g.__opsIncidentMigrated;
  // A server started before the GitOps migration (010) existed applies it once on a hot reload.
  g.__opsGitopsMigrated ??= migrate(base.sql, repoPath("packages/adapters/src/db/migrations")).catch((err) => {
    g.__opsGitopsMigrated = undefined;
    throw err;
  });
  await g.__opsGitopsMigrated;
  return {
    ...base,
    incidents: new PgIncidentStore(base.sql),
    idempotency: new PgIdempotencyStore(base.sql),
    settings: new PgSettingsStore(base.sql),
    outbox: new PgOutbox(base.sql),
    heartbeat: new PgHeartbeat(base.sql),
    corrections: new PgCorrectionStore(base.sql),
    liveRemediations: new PgLiveRemediationStore(base.sql),
    gitops: new PgGitOpsStore(base.sql),
  };
}
