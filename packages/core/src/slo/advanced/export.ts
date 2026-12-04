// SLO export as text: OpenSLO v1 YAML and Prometheus recording/alerting rules. Pure string builders —
// the same configuration that drives the evaluator produces the exported rules, so they cannot drift.

import type { AdvancedSloConfig } from "./types";
import { fmtWindow } from "./evaluator";

export type ExportSli = "availability" | "latency";

const q = (s: string) => JSON.stringify(s);

function selector(sel: Record<string, string>, extra: Record<string, string> = {}): string {
  const all = { ...sel, ...extra };
  return `{${Object.entries(all).map(([k, v]) => `${k}=${q(v)}`).join(",")}}`;
}

function sloName(cfg: AdvancedSloConfig, sli: ExportSli): string {
  return `${cfg.service}-${sli}`;
}

function objectiveFor(cfg: AdvancedSloConfig, sli: ExportSli): number {
  return sli === "latency" ? cfg.latency.objective : cfg.objective;
}

function windowsOf(cfg: AdvancedSloConfig): number[] {
  const set = new Set<number>([1]);
  for (const t of cfg.ladder) {
    set.add(t.longWindowMin);
    set.add(t.shortWindowMin);
  }
  return [...set].sort((a, b) => a - b);
}

function indent(text: string, n: number): string {
  const pad = " ".repeat(n);
  return text
    .split("\n")
    .map((l) => (l.length ? pad + l : l))
    .join("\n");
}

/** OpenSLO v1 documents (SLO + SLI + one AlertCondition per ladder tier), YAML text. */
export function exportOpenSlo(cfg: AdvancedSloConfig, slis: ExportSli[] = ["availability", "latency"]): string {
  const docs: string[] = [];
  const sel = cfg.export.selector;
  for (const sli of slis) {
    const name = sloName(cfg, sli);
    const objective = objectiveFor(cfg, sli);
    const ratio =
      sli === "availability"
        ? [
            "ratioMetric:",
            "  counter: true",
            "  bad:",
            "    metricSource:",
            "      type: Prometheus",
            "      spec:",
            `        query: ${q(`sum(${cfg.export.errorMetric}${selector(sel)})`)}`,
            "  total:",
            "    metricSource:",
            "      type: Prometheus",
            "      spec:",
            `        query: ${q(`sum(${cfg.export.totalMetric}${selector(sel)})`)}`,
          ]
        : [
            "ratioMetric:",
            "  counter: true",
            "  good:",
            "    metricSource:",
            "      type: Prometheus",
            "      spec:",
            `        query: ${q(`sum(${cfg.export.latencyBucketMetric}${selector(sel, { le: String(cfg.latency.thresholdMs) })})`)}`,
            "  total:",
            "    metricSource:",
            "      type: Prometheus",
            "      spec:",
            `        query: ${q(`sum(${cfg.export.latencyBucketMetric}${selector(sel, { le: "+Inf" })})`)}`,
          ];
    const objectiveLines =
      cfg.budgetingMethod === "Timeslices"
        ? [
            "objectives:",
            `  - displayName: ${q(`${(objective * 100).toFixed(3)}% of 1-minute slices good`)}`,
            `    target: ${objective}`,
            `    timeSliceTarget: ${sli === "latency" ? cfg.latency.objective : cfg.timesliceTarget}`,
            "    timeSliceWindow: 1m",
          ]
        : ["objectives:", `  - displayName: ${q(`${(objective * 100).toFixed(3)}% of requests ${sli === "latency" ? `≤ ${cfg.latency.thresholdMs} ms` : "succeed"}`)}`, `    target: ${objective}`];
    docs.push(
      [
        "apiVersion: openslo/v1",
        "kind: SLO",
        "metadata:",
        `  name: ${name}`,
        `  displayName: ${q(`${cfg.service} ${sli === "latency" ? `latency ≤ ${cfg.latency.thresholdMs} ms` : "availability"} at the edge`)}`,
        "spec:",
        `  description: ${q(sli === "availability" ? "User-visible availability measured at gateway-edge; counter resets handled by increase()/rate()." : `Threshold latency SLI: a request slower than ${cfg.latency.thresholdMs} ms is a bad event even when it succeeds.`)}`,
        `  service: ${cfg.service}`,
        "  indicator:",
        "    metadata:",
        `      name: ${name}-sli`,
        "    spec:",
        indent(ratio.join("\n"), 6),
        "  timeWindow:",
        `    - duration: ${cfg.windowDays}d`,
        "      isRolling: true",
        `  budgetingMethod: ${cfg.budgetingMethod}`,
        indent(objectiveLines.join("\n"), 2),
        "  alertPolicies:",
        ...[...cfg.ladder].sort((a, b) => a.tier - b.tier).map((t) => `    - ${name}-burn-tier${t.tier}`),
        `    - ${name}-no-data`,
      ].join("\n"),
    );
    for (const t of [...cfg.ladder].sort((a, b) => a.tier - b.tier)) {
      docs.push(
        [
          "apiVersion: openslo/v1",
          "kind: AlertPolicy",
          "metadata:",
          `  name: ${name}-burn-tier${t.tier}`,
          "spec:",
          `  description: ${q(`Tier ${t.tier}: ${fmtWindow(t.longWindowMin)} AND ${fmtWindow(t.shortWindowMin)} burn ≥ ${t.threshold}× (${t.action}); held below ${cfg.lowTrafficGuard.minEventsLong} events in the long window`)}`,
          "  alertWhenBreaching: true",
          "  conditions:",
          "    - kind: AlertCondition",
          "      metadata:",
          `        name: ${name}-burn-tier${t.tier}-condition`,
          "      spec:",
          `        severity: ${t.action}`,
          "        condition:",
          "          kind: burnrate",
          "          op: gte",
          `          threshold: ${t.threshold}`,
          `          lookbackWindow: ${fmtWindow(t.longWindowMin)}`,
          `          alertAfter: ${fmtWindow(t.shortWindowMin)}`,
        ].join("\n"),
      );
    }
    docs.push(
      [
        "apiVersion: openslo/v1",
        "kind: AlertPolicy",
        "metadata:",
        `  name: ${name}-no-data`,
        "spec:",
        `  description: ${q(`No sample for ${cfg.noData.afterMinutes} min: the SLI is unknown, not healthy`)}`,
        "  alertWhenNoData: true",
        "  conditions: []",
      ].join("\n"),
    );
  }
  return docs.join("\n---\n") + "\n";
}

/** Prometheus recording + alerting rules (rule-file YAML text) for the burn ladder, low-traffic guard and no-data alert. */
export function exportPrometheusRules(cfg: AdvancedSloConfig, slis: ExportSli[] = ["availability", "latency"]): string {
  const sel = cfg.export.selector;
  const lines: string[] = ["groups:"];
  for (const sli of slis) {
    const name = sloName(cfg, sli);
    const objective = objectiveFor(cfg, sli);
    const allowed = +(1 - objective).toPrecision(6);
    const lbl = `{slo=${q(name)}}`;
    const errRatio = (w: string) =>
      sli === "availability"
        ? `sum(rate(${cfg.export.errorMetric}${selector(sel)}[${w}])) / sum(rate(${cfg.export.totalMetric}${selector(sel)}[${w}]))`
        : `1 - (sum(rate(${cfg.export.latencyBucketMetric}${selector(sel, { le: String(cfg.latency.thresholdMs) })}[${w}])) / sum(rate(${cfg.export.latencyBucketMetric}${selector(sel, { le: "+Inf" })}[${w}])))`;
    const totalSeries = sli === "availability" ? `${cfg.export.totalMetric}${selector(sel)}` : `${cfg.export.latencyBucketMetric}${selector(sel, { le: "+Inf" })}`;
    lines.push(`  - name: slo-${name}-recording`, "    rules:");
    const slices = cfg.budgetingMethod === "Timeslices";
    if (slices) {
      const target = sli === "latency" ? cfg.latency.objective : cfg.timesliceTarget;
      lines.push(
        "      # Timeslices: one 0/1 sample per minute; the window ratio is the share of bad minutes.",
        "      - record: slo:slice_bad:1m",
        `        expr: (${errRatio("1m")}) > bool ${+(1 - target).toPrecision(6)}`,
        `        labels: { slo: ${q(name)} }`,
      );
    }
    for (const m of windowsOf(cfg)) {
      const w = fmtWindow(m);
      lines.push(
        `      - record: slo:sli_error:ratio_rate${w}`,
        `        expr: ${slices && m > 1 ? `avg_over_time(slo:slice_bad:1m${lbl}[${w}])` : errRatio(w)}`,
        `        labels: { slo: ${q(name)} }`,
        `      - record: slo:sli_events:increase${w}`,
        `        expr: sum(increase(${totalSeries}[${w}]))`,
        `        labels: { slo: ${q(name)} }`,
      );
    }
    lines.push(`  - name: slo-${name}-alerts`, "    rules:");
    for (const t of [...cfg.ladder].sort((a, b) => a.tier - b.tier)) {
      const L = fmtWindow(t.longWindowMin);
      const S = fmtWindow(t.shortWindowMin);
      const thr = +(t.threshold * allowed).toPrecision(6);
      lines.push(
        `      - alert: ${pascal(name)}BurnTier${t.tier}`,
        "        expr: |",
        `          slo:sli_error:ratio_rate${L}${lbl} > ${thr}`,
        `          and slo:sli_error:ratio_rate${S}${lbl} > ${thr}`,
        `          and slo:sli_events:increase${L}${lbl} >= ${cfg.lowTrafficGuard.minEventsLong}`,
        `          and slo:sli_events:increase${S}${lbl} >= ${cfg.lowTrafficGuard.minEventsShort}`,
        `        labels: { severity: ${t.action}, tier: "${t.tier}", slo: ${q(name)} }`,
        "        annotations:",
        `          summary: ${q(`${name}: ${L} and ${S} burn ≥ ${t.threshold}× (error ratio > ${thr})`)}`,
        `          description: ${q(`Both windows must burn together; the low-traffic guard needs ${cfg.lowTrafficGuard.minEventsLong} events in ${L} and ${cfg.lowTrafficGuard.minEventsShort} in ${S}. rate()/increase() treat a counter drop as a reset.`)}`,
      );
    }
    lines.push(
      `      - alert: ${pascal(name)}NoData`,
      `        expr: absent_over_time(${totalSeries}[${cfg.noData.afterMinutes}m])`,
      `        labels: { severity: ticket, slo: ${q(name)} }`,
      "        annotations:",
      `          summary: ${q(`${name}: no samples for ${cfg.noData.afterMinutes} min — the SLI is unknown, not healthy`)}`,
    );
  }
  return lines.join("\n") + "\n";
}

function pascal(s: string): string {
  return s
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join("");
}
