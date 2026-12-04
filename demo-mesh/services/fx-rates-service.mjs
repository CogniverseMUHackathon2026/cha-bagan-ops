// fx-rates-service — exchange rates for charges in other currencies.
//
// Try breaking it:
//   - return { status: 503, body: {} }          → every charge fails; refunds and status still work (check the per-route table)
//   - await ctx.sleep(3500)                     → the payments-to-fx-rates route timeout (3 s) fires: 504 UT
//   - return { status: 200, body: {} } (no rate) → charges book NaN amounts but return 200: does the platform notice? (it can't: no error)

const RATES = { BDT: 0.0084, USD: 1, EUR: 1.08, INR: 0.012 };

export async function handle(req, ctx) {
  await ctx.sleep(5 + Math.random() * 10);
  const from = String(req.query.from ?? "BDT").toUpperCase();
  return { status: 200, body: { from, to: "USD", rate: RATES[from] ?? 1 } };
}
