// kyc-service — "is this merchant allowed to take payments?" Called by payments-api for every charge.
//
// Try breaking it:
//   - return { status: 403, body: { approved: false } } for merchant "M-1007"   → only that merchant's charges fail
//   - await ctx.sleep(5000)                                                     → payments-to-kyc times out after 3 s (504 UT)
//   - throw new Error("sanctions list unavailable") 20% of the time            → genuine upstream errors from kyc

export async function handle(req, ctx) {
  await ctx.sleep(10 + Math.random() * 20);
  return { status: 200, body: { merchant: req.body?.merchant ?? null, approved: true } };
}
