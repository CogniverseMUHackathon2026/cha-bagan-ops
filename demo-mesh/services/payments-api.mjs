// payments-api — the service users talk to (through the gateway). It calls three upstreams through its sidecar:
//   kyc-service (is the merchant allowed?), fx-rates-service (exchange rate), ledger-service (write/read the money).
//
// Try breaking it:
//   - add `if (Math.random() < 0.3) throw new Error("NullPointer in fee calc")` in charge      → application error in payments-api
//   - make a syntax error (delete a bracket) and save                                          → the pod crashes (CrashLoopBackOff), gateway sees 503 UF
//   - in mesh/destinationrules/ledger-service.json set maxConnections 1 and http1MaxPendingRequests 0 → 503 UO (pool overflow)

export async function handle(req, ctx) {
  const merchant = req.headers["x-merchant-id"] ?? "M-1001";
  const { amount = 100, currency = "BDT" } = req.body ?? {};

  switch (`${req.method} ${req.route}`) {
    case "POST /v1/payments/charge": {
      const kyc = await ctx.call("kyc-service", "POST", "/v1/kyc/check", { merchant });
      if (!kyc.ok) return ctx.fail(kyc, `charge ${req.requestId} failed: kyc check returned ${kyc.status}`);

      const fx = await ctx.call("fx-rates-service", "GET", `/v1/fx/rate?from=${currency}&to=USD`);
      if (!fx.ok) return ctx.fail(fx, `charge ${req.requestId} failed: fx rate returned ${fx.status}`);

      const entry = await ctx.call("ledger-service", "POST", "/v1/ledger/entries", {
        merchant,
        amount,
        currency,
        usd: Math.round(amount * fx.body.rate * 100) / 100,
        kind: "charge",
      });
      if (!entry.ok) return ctx.fail(entry, `charge ${req.requestId} failed: ledger write returned ${entry.status}`);
      return { status: 200, body: { id: entry.body.id, status: "captured" } };
    }

    case "POST /v1/payments/refund": {
      const entry = await ctx.call("ledger-service", "POST", "/v1/ledger/entries", { merchant, amount: -amount, currency, kind: "refund" });
      if (!entry.ok) return ctx.fail(entry, `refund ${req.requestId} failed: ledger write returned ${entry.status}`);
      return { status: 200, body: { id: entry.body.id, status: "refunded" } };
    }

    case "GET /v1/payments/status": {
      const entry = await ctx.call("ledger-service", "GET", `/v1/ledger/entries?id=${encodeURIComponent(req.query.id ?? "")}`);
      if (!entry.ok) return ctx.fail(entry, `status ${req.requestId} failed: ledger read returned ${entry.status}`);
      return { status: 200, body: { id: entry.body.id, status: entry.body.state } };
    }

    default:
      return { status: 404, body: { error: `no route ${req.method} ${req.route}` } };
  }
}
