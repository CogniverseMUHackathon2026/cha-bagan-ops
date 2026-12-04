// gateway-edge — the front door. Every user request arrives here (port 7100) and is forwarded to payments-api.
// This is where the platform measures what users actually felt (one "edge row" per request).
//
// Try breaking it:
//   - throw new Error("gateway bug") before the forward      → every request fails at the edge (500)
//   - return { status: 503, body: {} } for /v1/payments/refund → only refunds fail; see the per-route numbers
//   - lower local_rate_limit in mesh/envoyfilters/edge-local-ratelimit.json below the load (~20 rps) → 429 RL (excluded from the SLO)

export async function handle(req, ctx) {
  return ctx.forward("payments-api");
}
