// Severity (Section 3 / 8, errata 11): a page tier is SEV-1; a ticket-only burn (tiers 3-4) is SEV-3 with
// the ticket tier named, never the "no measured burn" fallback; a confined subset stays SEV-2.

import { describe, expect, it } from "vitest";
import { assignSeverity, evaluateSlo, sloPolicyFor, type RequestObservation } from "@ops/core";
import { MIN, config } from "../helpers";

const policy = sloPolicyFor(config, "payments-api");
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

/** One hour of edge requests, one per second, read with the "sustained" history assumption. */
function run(bad: (secondsBeforeNow: number) => boolean) {
  const start = NOW - 60 * MIN;
  const rows: RequestObservation[] = Array.from({ length: 3600 }, (_, i) => {
    const ts = start + i * 1000;
    return {
      id: `R-${i}`,
      tsMs: ts,
      route: "/v1/payments/charge",
      service: "payments-api",
      outcome: bad((NOW - ts) / 1000) ? "error" : "success",
      attemptNumber: 1,
      isCanary: false,
      meshRejected: false,
      latencyMs: 50,
    } as RequestObservation;
  });
  return evaluateSlo({ rows, services: config.services, policy, ladder: config.burnLadder, nowMs: NOW, dataStartMs: start });
}

type Blast = Parameters<typeof assignSeverity>[0]["blast"];
const blastOf = (ev: ReturnType<typeof run>, subset: unknown = null) =>
  ({ userVisible: ev.measured, internal: ev.measured, subset, pods: [] }) as unknown as Blast;

describe("assignSeverity with the errata-11 ticket tiers", () => {
  const ticket = run((s) => s % 250 === 0); // 0.4% → 4× burn: tiers 3-4 fire, tiers 1-2 do not
  const page = run((s) => s % 50 === 0); // 2% → 20× burn: tier 1 pages
  const healthy = run(() => false);

  it("fixture sanity: the ticket run fires only ticket tiers", () => {
    expect(ticket.decision).toBe("ticket");
    expect(ticket.firing?.tier).toBe(3);
    expect(page.decision).toBe("page");
  });

  it("a ticket-only burn is SEV-3 with the ticket tier, burns and threshold in the reason", () => {
    const d = assignSeverity({ slo: ticket, blast: blastOf(ticket) });
    expect(d.severity).toBe("SEV-3");
    expect(d.reason).toMatch(/^ticket at tier 3 \(long\/short burn \d+\.\d×\/\d+\.\d× ≥ threshold 3×\): a slow burn worth a ticket, not a page/);
    expect(d.reason).not.toMatch(/no measured user-visible budget burn|below every tier/);
    expect(d.threshold).toBe(3);
  });

  it("a page tier still wins: SEV-1 with the page threshold", () => {
    const d = assignSeverity({ slo: page, blast: blastOf(page) });
    expect(d.severity).toBe("SEV-1");
    expect(d.threshold).toBe(14.4);
  });

  it("a confined subset with a ticket burn stays SEV-2 (blast radius outranks a slow burn)", () => {
    const d = assignSeverity({ slo: ticket, blast: blastOf(ticket, { kind: "pod", name: "payments-api-7f9c-1", service: "payments-api", reason: "one pod failing" }) });
    expect(d.severity).toBe("SEV-2");
  });

  it("an anomaly with no tier firing keeps the below-every-tier SEV-3 wording", () => {
    const d = assignSeverity({ slo: healthy, blast: { ...blastOf(healthy), pods: [{ name: "p", notReady: true }] } as unknown as Blast });
    expect(d.severity).toBe("SEV-3");
    expect(d.reason).toMatch(/below every tier/);
  });

  it("no anomaly and no burn is NONE", () => {
    expect(assignSeverity({ slo: healthy, blast: blastOf(healthy) }).severity).toBe("NONE");
  });

  describe("a declined attribution never replaces the severity (measured impact and burn decide it)", () => {
    const declined = { kind: "declined", missingEvidence: ["no change in the window"] } as unknown as Parameters<typeof assignSeverity>[0]["attribution"];

    it("page-level burn with no cause named stays SEV-1, flagged cause not yet attributed", () => {
      const d = assignSeverity({ slo: page, blast: blastOf(page), attribution: declined });
      expect(d.severity).toBe("SEV-1");
      expect(d.unattributed).toBe(true);
      expect(d.threshold).toBe(14.4);
      expect(d.reason).toMatch(/page threshold of 14\.4×.*Cause not yet attributed \(UNATTRIBUTED\).*no change in the window/);
    });

    it("confined subset with no cause named stays SEV-2, flagged", () => {
      const d = assignSeverity({ slo: ticket, blast: blastOf(ticket, { kind: "pod", name: "p-1", service: "payments-api", reason: "one pod failing" }), attribution: declined });
      expect(d).toMatchObject({ severity: "SEV-2", unattributed: true });
    });

    it("ticket-only burn with no cause named stays SEV-3 with the ticket reason, flagged", () => {
      const d = assignSeverity({ slo: ticket, blast: blastOf(ticket), attribution: declined });
      expect(d).toMatchObject({ severity: "SEV-3", unattributed: true });
      expect(d.reason).toMatch(/^ticket at tier 3 .*Cause not yet attributed/);
    });

    it("an attributed or absent attribution is not flagged; no anomaly is never flagged", () => {
      expect(assignSeverity({ slo: page, blast: blastOf(page) }).unattributed).toBe(false);
      expect(assignSeverity({ slo: healthy, blast: blastOf(healthy), attribution: declined })).toMatchObject({ severity: "NONE", unattributed: false });
    });

    it("assignSeverity never returns UNATTRIBUTED as the severity", () => {
      for (const ev of [page, ticket, healthy]) expect(assignSeverity({ slo: ev, blast: blastOf(ev), attribution: declined }).severity).not.toBe("UNATTRIBUTED");
    });
  });
});
