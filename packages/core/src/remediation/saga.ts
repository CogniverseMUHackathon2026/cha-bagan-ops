// R11: Git-native remediation as a Saga. Each step is compensable; on failure the completed
// steps are compensated in reverse order and the caller escalates. Nothing here retries.

export interface StepResult {
  ok: boolean;
  detail: string;
  data?: Record<string, unknown>;
}

export interface SagaStep<C> {
  name: string;
  run(ctx: C): Promise<StepResult>;
  compensate?(ctx: C): Promise<StepResult>;
}

export interface SagaLogEntry {
  step: string;
  phase: "run" | "compensate";
  ok: boolean;
  detail: string;
  atMs: number;
}

export interface SagaResult {
  status: "completed" | "compensated" | "compensation_failed";
  failedStep?: string;
  log: SagaLogEntry[];
  /** True whenever the saga did not complete: a human must own what happens next. */
  escalate: boolean;
}

export async function runSaga<C>(steps: SagaStep<C>[], ctx: C, clock: () => number): Promise<SagaResult> {
  const log: SagaLogEntry[] = [];
  const done: SagaStep<C>[] = [];
  for (const step of steps) {
    let r: StepResult;
    try {
      r = await step.run(ctx);
    } catch (e) {
      r = { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
    log.push({ step: step.name, phase: "run", ok: r.ok, detail: r.detail, atMs: clock() });
    if (r.ok) {
      done.push(step);
      continue;
    }
    // Compensate in reverse order, including the failed step's own partial work.
    let compensationOk = true;
    for (const s of [step, ...done.reverse()]) {
      if (!s.compensate) continue;
      let c: StepResult;
      try {
        c = await s.compensate(ctx);
      } catch (e) {
        c = { ok: false, detail: e instanceof Error ? e.message : String(e) };
      }
      log.push({ step: s.name, phase: "compensate", ok: c.ok, detail: c.detail, atMs: clock() });
      if (!c.ok) compensationOk = false;
    }
    return { status: compensationOk ? "compensated" : "compensation_failed", failedStep: step.name, log, escalate: true };
  }
  return { status: "completed", log, escalate: false };
}

export const GIT_SAGA_STEPS = ["safety_check", "open_revert_pr", "human_approval_and_ci", "sync_confirmed", "verify"] as const;

/** Ports the Git remediation saga needs; adapters implement them (simulated cluster or Git PR). */
export interface GitRemediationPorts {
  safetyCheck(): Promise<StepResult>;
  openRevertPr(): Promise<StepResult>;
  closeRevertPr(): Promise<StepResult>;
  awaitApprovalAndCi(): Promise<StepResult>;
  confirmSync(): Promise<StepResult>;
  /** Compensation for a synced revert: re-apply the previous revision and re-enable auto-sync. */
  reapplyPreviousRevision(): Promise<StepResult>;
  verify(): Promise<StepResult>;
}

export function gitRevertSaga(p: GitRemediationPorts): SagaStep<void>[] {
  return [
    { name: "safety_check", run: () => p.safetyCheck() },
    { name: "open_revert_pr", run: () => p.openRevertPr(), compensate: () => p.closeRevertPr() },
    { name: "human_approval_and_ci", run: () => p.awaitApprovalAndCi() },
    { name: "sync_confirmed", run: () => p.confirmSync(), compensate: () => p.reapplyPreviousRevision() },
    { name: "verify", run: () => p.verify() },
  ];
}
