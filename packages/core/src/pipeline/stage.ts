// Pipes and Filters (Section 19): a typed chain of named stages. Each stage reads the state accumulated so far
// and adds its own typed output. Any stage can end the chain with a recorded reason; later stages are then
// recorded as skipped, never silently dropped. Time comes from the injected Clock port, so a stage record is
// reproducible in tests and can be turned into an OpenTelemetry span by the caller (onStage hook, R13).

import type { Clock } from "../ports";

export type StageStatus = "ok" | "stopped" | "skipped" | "error";

export type StageAttributes = Record<string, string | number | boolean>;

/** What a stage returns: continue with its output, or end the chain (with whatever output it has) and a reason. */
export type StageOutcome<O> =
  | { kind: "continue"; output: O; summary: string; attributes?: StageAttributes }
  | { kind: "stop"; output: O; reason: string; summary?: string; attributes?: StageAttributes };

export interface Stage<I, O extends object> {
  readonly name: string;
  /** One line for documentation and the stage record. */
  readonly description: string;
  run(input: I): StageOutcome<O>;
}

/** One stage execution: the data a span needs (name, start, end, status, attributes) plus a human summary. */
export interface StageRecord {
  pipeline: string;
  stage: string;
  index: number;
  status: StageStatus;
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
  summary: string;
  /** For stopped / skipped / error: why. */
  reason?: string;
  attributes: StageAttributes;
}

export interface StageHooks {
  /** Called before a stage runs (start a span here). */
  onStageStart?: (stage: { pipeline: string; stage: string; index: number; startedAtMs: number }) => void;
  /** Called once per stage, including skipped ones (end the span / emit a metric here). Must not throw. */
  onStage?: (record: StageRecord) => void;
}

export interface PipelineRun<S> {
  pipeline: string;
  /** The accumulated state: input plus every completed stage's output. Fields of skipped stages are absent. */
  state: Partial<S>;
  completed: boolean;
  stoppedAt: { stage: string; reason: string } | null;
  stages: StageRecord[];
  startedAtMs: number;
  endedAtMs: number;
}

export class PipelineStageError extends Error {
  constructor(
    readonly stage: string,
    readonly failure: unknown,
    readonly records: StageRecord[],
  ) {
    super(`Stage "${stage}" failed: ${failure instanceof Error ? failure.message : String(failure)}`);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyStage = Stage<any, object>;

/**
 * An immutable chain builder: `Pipeline.start<I>("name").then(a).then(b)` types each stage's input as the input
 * plus every earlier output, so a stage can only read what an earlier stage produced.
 */
export class Pipeline<I extends object, S extends object = I> {
  private constructor(
    readonly name: string,
    private readonly stageList: readonly AnyStage[],
  ) {}

  static start<I extends object>(name: string): Pipeline<I, I> {
    return new Pipeline<I, I>(name, []);
  }

  then<O extends object>(stage: Stage<S, O>): Pipeline<I, S & O> {
    if (this.stageList.some((s) => s.name === stage.name)) throw new Error(`Pipeline ${this.name}: duplicate stage "${stage.name}"`);
    return new Pipeline<I, S & O>(this.name, [...this.stageList, stage as AnyStage]);
  }

  get stages(): { name: string; description: string }[] {
    return this.stageList.map((s) => ({ name: s.name, description: s.description }));
  }

  run(input: I, clock: Clock, hooks: StageHooks = {}): PipelineRun<S> {
    const records: StageRecord[] = [];
    const startedAtMs = clock.now();
    let state: Record<string, unknown> = { ...(input as Record<string, unknown>) };
    let stoppedAt: PipelineRun<S>["stoppedAt"] = null;
    const emit = (r: StageRecord) => {
      records.push(r);
      try {
        hooks.onStage?.(r);
      } catch {
        // An observer never changes the outcome of the chain (Observer pattern: stages do not depend on subscribers).
      }
    };

    this.stageList.forEach((stage, index) => {
      if (stoppedAt) {
        const t = clock.now();
        emit({
          pipeline: this.name,
          stage: stage.name,
          index,
          status: "skipped",
          startedAtMs: t,
          endedAtMs: t,
          durationMs: 0,
          summary: `not run: ${stoppedAt.stage} ended the chain`,
          reason: stoppedAt.reason,
          attributes: {},
        });
        return;
      }
      const t0 = clock.now();
      try {
        hooks.onStageStart?.({ pipeline: this.name, stage: stage.name, index, startedAtMs: t0 });
      } catch {
        /* observers never break the chain */
      }
      let outcome: StageOutcome<object>;
      try {
        outcome = stage.run(state);
      } catch (e) {
        const t1 = clock.now();
        emit({
          pipeline: this.name,
          stage: stage.name,
          index,
          status: "error",
          startedAtMs: t0,
          endedAtMs: t1,
          durationMs: t1 - t0,
          summary: "stage threw",
          reason: e instanceof Error ? e.message : String(e),
          attributes: {},
        });
        throw new PipelineStageError(stage.name, e, records);
      }
      const t1 = clock.now();
      state = { ...state, ...outcome.output };
      if (outcome.kind === "stop") stoppedAt = { stage: stage.name, reason: outcome.reason };
      emit({
        pipeline: this.name,
        stage: stage.name,
        index,
        status: outcome.kind === "stop" ? "stopped" : "ok",
        startedAtMs: t0,
        endedAtMs: t1,
        durationMs: t1 - t0,
        summary: outcome.summary ?? (outcome.kind === "stop" ? outcome.reason : ""),
        reason: outcome.kind === "stop" ? outcome.reason : undefined,
        attributes: outcome.attributes ?? {},
      });
    });

    return {
      pipeline: this.name,
      state: state as Partial<S>,
      completed: stoppedAt === null,
      stoppedAt,
      stages: records,
      startedAtMs,
      endedAtMs: clock.now(),
    };
  }
}

/** Convenience constructors so stages read as data. */
export const proceed = <O>(output: O, summary: string, attributes?: StageAttributes): StageOutcome<O> => ({ kind: "continue", output, summary, attributes });
export const stop = <O>(output: O, reason: string, attributes?: StageAttributes): StageOutcome<O> => ({ kind: "stop", output, reason, attributes });
