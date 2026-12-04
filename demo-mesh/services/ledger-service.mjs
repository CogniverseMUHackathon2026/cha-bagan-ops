// ledger-service — writes and reads ledger entries through a (simulated) database connection pool.
// Pool settings come from its ConfigMap: mesh/configmaps/ledger-service-config.json
//   DB_POOL_SIZE (connections), DB_QUERY_MS (average query time), DB_POOL_TIMEOUT_MS (how long a request waits for a connection)
//
// Try breaking it:
//   - set DB_POOL_SIZE to "1" in the ConfigMap          → pool exhausted, genuine 503s from ledger (the mesh is not to blame)
//   - set DB_QUERY_MS to "4000"                          → slow ledger; payments' 3 s route timeout fires: 504 UT
//   - return { status: 500, body: {} } for some writes   → ledger returns real errors to payments-api

let active = 0; // connections in use
const waiting = []; // requests waiting for a connection

function getConnection(size, timeoutMs) {
  if (active < size) {
    active++;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const w = { resolve };
    w.timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(w), 1);
      resolve(false);
    }, timeoutMs);
    waiting.push(w);
  });
}

function releaseConnection(size) {
  active--;
  while (waiting.length > 0 && active < size) {
    const w = waiting.shift();
    clearTimeout(w.timer);
    active++;
    w.resolve(true);
  }
}

export async function handle(req, ctx) {
  const size = Number(ctx.config.DB_POOL_SIZE ?? 50);
  const queryMs = Number(ctx.config.DB_QUERY_MS ?? 60);
  const timeoutMs = Number(ctx.config.DB_POOL_TIMEOUT_MS ?? 1000);

  const got = await getConnection(size, timeoutMs);
  ctx.metrics.gauge("db_client_connections_usage", { state: "used", pool_max: String(size) }, active);
  ctx.metrics.gauge("db_client_connections_pending_requests", {}, waiting.length);
  if (!got) {
    ctx.log.error(
      `HikariPool-1 - Connection is not available, request timed out after ${timeoutMs}ms (total=${size}, active=${active}, idle=0, waiting=${waiting.length})`,
    );
    return { status: 503, body: { error: "database connection not available" } };
  }

  try {
    await ctx.sleep(queryMs * (0.5 + Math.random())); // the "query"
    if (req.method === "POST" && req.route === "/v1/ledger/entries") {
      return { status: 200, body: { id: `le-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` } };
    }
    if (req.method === "GET" && req.route === "/v1/ledger/entries") {
      return { status: 200, body: { id: req.query.id || "le-unknown", state: "settled" } };
    }
    return { status: 404, body: { error: `no route ${req.method} ${req.route}` } };
  } finally {
    releaseConnection(size);
  }
}
