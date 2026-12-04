// Load generator: the "users" of Kolapata Pay. Poisson arrivals at a fixed rate to the gateway, with the retry
// behaviour of a real client (retry a 5xx up to twice, 200 ms apart, with the same request id).

import http from "node:http";
import { randomBytes } from "node:crypto";
import { EDGE, SERVICES } from "./topology.mjs";

const ROUTES = [
  { weight: 0.5, method: "POST", path: "/v1/payments/charge" },
  { weight: 0.2, method: "POST", path: "/v1/payments/refund" },
  { weight: 0.3, method: "GET", path: "/v1/payments/status" },
];
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 200;
const TIMEOUT_MS = 5000;
const CURRENCIES = ["BDT", "USD", "EUR", "INR"];

const hex = (n) => randomBytes(Math.ceil(n / 2)).toString("hex").slice(0, n);

function pickRoute() {
  let x = Math.random();
  for (const r of ROUTES) {
    if ((x -= r.weight) <= 0) return r;
  }
  return ROUTES[ROUTES.length - 1];
}

/**
 * @param {{ rps: number, collector: import("./collector.mjs").Collector, gatewayPod: () => string, host?: string }} o
 * @returns {{ stop: () => void, sent: () => number }}
 */
export function startLoad(o) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  const port = SERVICES[EDGE.gateway].port;
  const host = o.host ?? "127.0.0.1";
  let stopped = false;
  let timer = null;
  let sent = 0;

  const attempt = (req, n) => {
    if (stopped) return;
    const started = Date.now();
    const headers = {
      "x-request-id": req.requestId,
      "x-attempt": String(n),
      "x-merchant-id": req.merchantId,
      "user-agent": "merchant-sdk/3.1 (demo-mesh loadgen)",
    };
    let payload = null;
    if (req.method === "POST") {
      payload = JSON.stringify(req.body);
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(payload);
    }
    let done = false;
    const finish = (status, unreachable) => {
      if (done) return;
      done = true;
      if (unreachable) {
        // The gateway never saw this request: record it as the edge would (the gateway pod is unreachable).
        o.collector.addEdgeRow({
          tsMs: started,
          route: req.route,
          service: EDGE.gateway,
          outcome: "error",
          attempt: n,
          isCanary: false,
          meshRejected: false,
          latencyMs: Date.now() - started,
          statusCode: 503,
          responseFlags: "UF",
          requestId: req.requestId,
          merchantId: req.merchantId,
          pod: o.gatewayPod(),
        });
      }
      if (status >= 500 && n < MAX_ATTEMPTS) setTimeout(() => attempt(req, n + 1), RETRY_DELAY_MS);
    };
    sent++;
    const r = http.request({ host, port, method: req.method, path: req.path, headers, agent, timeout: TIMEOUT_MS }, (res) => {
      res.resume();
      res.on("end", () => finish(res.statusCode ?? 500, false));
      res.on("error", () => finish(503, false));
    });
    r.on("timeout", () => {
      r.destroy(new Error("client timeout"));
      finish(504, false); // the gateway records its own row when it completes
    });
    r.on("error", (e) => {
      const unreachable = ["ECONNREFUSED", "ECONNRESET", "EPIPE", "EHOSTUNREACH"].includes(e.code) || /socket hang up/.test(e.message);
      finish(503, unreachable && e.message !== "client timeout");
    });
    if (payload) r.write(payload);
    r.end();
  };

  const fire = () => {
    const route = pickRoute();
    const merchantId = `M-${1001 + Math.floor(Math.random() * 20)}`;
    const requestId = `rq-${hex(12)}`;
    const req = {
      method: route.method,
      route: route.path,
      path: route.method === "GET" ? `${route.path}?id=pay-${hex(8)}` : route.path,
      body: route.method === "POST" ? { merchant: merchantId, amount: Math.round(100 + Math.random() * 9900) / 100, currency: CURRENCIES[Math.floor(Math.random() * CURRENCIES.length)], payment_id: `pay-${hex(8)}` } : null,
      requestId,
      merchantId,
    };
    attempt(req, 1);
  };

  // Absolute arrival times, so coarse timers (≈15 ms on Windows) do not lower the rate: every due arrival fires.
  const gap = () => (-Math.log(1 - Math.random()) / Math.max(0.1, o.rps)) * 1000;
  let nextAt = Date.now() + gap();
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      const now = Date.now();
      if (now - nextAt > 5000) nextAt = now; // the process was paused: do not burst
      while (nextAt <= now && !stopped) {
        fire();
        nextAt += gap();
      }
      schedule();
    }, Math.max(0, nextAt - Date.now()));
  };
  schedule();

  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      agent.destroy();
    },
    sent: () => sent,
  };
}
