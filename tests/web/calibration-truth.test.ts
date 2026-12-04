// P0 regression (R14): calibration ground truth must come from a file the judges supply, never from scenario ids or
// an answer key built into the platform ("calibration ground truth is withheld … hard-coded outcomes score nothing").
// Before the fix the reliability page scored a fixed list of 15 scenario ids against truth derived in code, whatever
// file was supplied. Now the file (CALIBRATION_GROUND_TRUTH) decides what is scored and against what; without a
// usable file nothing is scored and the reason is shown.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as core from "@ops/core";
import * as compute from "../../apps/web/src/server/pages/reliability-compute";
import { ROOT, config } from "../helpers";

/* eslint-disable @typescript-eslint/no-explicit-any */

const dir = mkdtempSync(join(tmpdir(), "cal-truth-"));
let n = 0;
function judgeFile(content: unknown): string {
  const p = join(dir, `truth-${++n}.json`);
  writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
  return p;
}
const calibrate = (path: string | null) => (compute.computeCalibration as any)(ROOT, config, path);

const POOL = { objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections" };

describe("R14 calibration ground truth comes from a judge-supplied file (P0)", () => {
  it("no file supplied: nothing is scored (no built-in answer key) and the view says why", () => {
    const v = calibrate(null);
    expect(v).not.toBeNull();
    expect(v.report.cases).toHaveLength(0);
    expect(v.unavailable).toMatch(/CALIBRATION_GROUND_TRUTH/);
  });

  it("the scenarios scored are exactly the ones the file names", () => {
    const v = calibrate(judgeFile({ truth: [{ scenarioId: "A", expected: "attribute", cause: POOL }, { scenarioId: "P", expected: "abstain" }] }));
    expect(v.unavailable).toBeNull();
    expect(v.report.cases.map((c: any) => c.scenarioId).sort()).toEqual(["A", "P"]);
    expect(v.report.cases.find((c: any) => c.scenarioId === "A").verdict).toBe("correct");
    expect(v.report.cases.find((c: any) => c.scenarioId === "P").verdict).toBe("correct_abstention");
  });

  it("the file's answers are used even where they differ from what the platform would derive", () => {
    const v = calibrate(judgeFile({ truth: [{ scenarioId: "A", expected: "abstain" }, { scenarioId: "P", expected: "attribute", cause: POOL }] }));
    expect(v.report.cases.find((c: any) => c.scenarioId === "A").verdict).toBe("false_claim");
    expect(v.report.cases.find((c: any) => c.scenarioId === "P").verdict).toBe("missed_attribution");
    expect(v.report.attributionPrecision.value).toBe(0);
  });

  it("a scenario the fixtures do not hold is listed as missing, not scored", () => {
    const v = calibrate(judgeFile({ truth: [{ scenarioId: "A", expected: "attribute", cause: POOL }, { scenarioId: "ZZ", expected: "abstain" }] }));
    expect(v.report.cases.map((c: any) => c.scenarioId)).toEqual(["A"]);
    expect(v.missing).toEqual(["ZZ"]);
  });

  it.each([
    ["not JSON", "{ nope"],
    ["no truth list", { scenarios: [] }],
    ["unknown expectation", { truth: [{ scenarioId: "A", expected: "maybe" }] }],
    ["attribute without a cause", { truth: [{ scenarioId: "A", expected: "attribute" }] }],
    ["external without an upstream", { truth: [{ scenarioId: "D", expected: "external" }] }],
    ["duplicate scenario", { truth: [{ scenarioId: "P", expected: "abstain" }, { scenarioId: "P", expected: "abstain" }] }],
  ])("a malformed file (%s) scores nothing and names the problem: no fallback", (_label, content) => {
    const v = calibrate(judgeFile(content));
    expect(v.report.cases).toHaveLength(0);
    expect(v.unavailable).toBeTruthy();
  });

  it("a file path that does not exist scores nothing", () => {
    const v = calibrate(join(dir, "does-not-exist.json"));
    expect(v.report.cases).toHaveLength(0);
    expect(v.unavailable).toMatch(/not found/i);
  });

  it("the path is read from CALIBRATION_GROUND_TRUTH (relative to the repository), and is null when unset", () => {
    const path = (compute as any).groundTruthPath;
    expect(typeof path).toBe("function");
    expect(path(ROOT, {})).toBeNull();
    expect(path(ROOT, { CALIBRATION_GROUND_TRUTH: "judges/truth.json" })).toBe(join(ROOT, "judges", "truth.json"));
  });

  it("the platform carries no scenario-id list or answer key for calibration", () => {
    expect((compute as any).CALIBRATION_IDS).toBeUndefined();
    expect(typeof (core as any).parseGroundTruth).toBe("function");
  });
});
