// Publisher: every N seconds, posts a snapshot of the last window (default 5 minutes) to the platform's
// POST /api/live/runs. The platform stores it as a new run of the LIVE feed and triages it like an alert would.
// A platform that is down is not fatal: the snapshot is dropped and the next tick tries again.

/**
 * @param {{ platform: string, everyS: number, windowS: number, token?: string,
 *           build: (startMs: number, endMs: number) => object, trafficStartMs: () => number | null,
 *           onPublished?: (r: { ok: true, response: any, bytes: number, ms: number, startMs: number, endMs: number }) => void,
 *           onFailed?: (r: { ok: false, error: string, status?: number, bytes?: number }) => void }} o
 */
export function startPublisher(o) {
  const url = `${o.platform.replace(/\/+$/, "")}/api/live/runs`;
  const MIN_TRAFFIC_MS = 30_000;
  let nextAt = 0;
  let busy = false;
  let stopped = false;

  const publish = async () => {
    const start0 = o.trafficStartMs();
    const endMs = Date.now();
    if (start0 === null || endMs - start0 < MIN_TRAFFIC_MS) return false;
    const startMs = Math.max(endMs - o.windowS * 1000, start0);
    const doc = { ...o.build(startMs, endMs), publisher: "demo-mesh" };
    const body = JSON.stringify(doc);
    const t0 = Date.now();
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      if (!res.ok) {
        o.onFailed?.({ ok: false, status: res.status, bytes: body.length, error: json ? `${json.error ?? res.status}: ${json.message ?? ""} ${json.detail ?? ""}`.trim() : text.slice(0, 200) });
      } else {
        o.onPublished?.({ ok: true, response: json, bytes: body.length, ms: Date.now() - t0, startMs, endMs });
      }
    } catch (e) {
      const reason = e?.name === "TimeoutError" ? "timed out after 30 s" : (e?.cause?.code ?? e?.message ?? String(e));
      o.onFailed?.({ ok: false, error: `could not reach ${url} (${reason})`, bytes: body.length });
    }
    return true;
  };

  const timer = setInterval(async () => {
    if (stopped || busy || Date.now() < nextAt) return;
    busy = true;
    try {
      if (await publish()) nextAt = Date.now() + o.everyS * 1000;
    } finally {
      busy = false;
    }
  }, 1000);

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    /** Publish now (out of schedule). */
    now: () => publish(),
  };
}
