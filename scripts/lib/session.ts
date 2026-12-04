// Signed-in HTTP calls for the API check scripts. The API takes the acting person from the session cookie, never from
// a body `actor`, so the scripts sign in as the demo engineer and the demo admin (POST /api/auth/login) and send the
// matching cookie.
//
// The checks predate sign-in and name the old demo directory in `actor`. Those names are translated here: the on-call
// SRE ids become the engineer's session, and the approver ids (platform-engineer, service-owner,
// engineering-manager) become the admin's session. The legacy `actor` is then dropped from the body, and so is the
// role it used to imply. Any other `actor` is sent as written: agents act as agents, and a stranger's id is refused by
// the server (403 ACTOR_MISMATCH). A `role` that differs from the legacy one is also kept, so a role claim is still
// refused (403 ROLE_MISMATCH).
//
// Credentials: DEMO_ENGINEER_USER / DEMO_ENGINEER_PASSWORD and DEMO_ADMIN_USER / DEMO_ADMIN_PASSWORD, else the
// README's local-development defaults.

/* eslint-disable @typescript-eslint/no-explicit-any */

export type As = "engineer" | "admin" | "anon";

const LEGACY: Record<string, { as: Exclude<As, "anon">; role: string }> = {
  "sre-demo": { as: "engineer", role: "sre-on-call" },
  "sre-demo@kolapata.example": { as: "engineer", role: "sre-on-call" },
  "tanvir.hossain@kolapata.example": { as: "engineer", role: "sre-on-call" },
  "platform-demo": { as: "admin", role: "platform-engineer" },
  "rakib.hasan@kolapata.example": { as: "admin", role: "platform-engineer" },
  "owner-demo": { as: "admin", role: "service-owner" },
  "farhana.akter@kolapata.example": { as: "admin", role: "service-owner" },
  "manager-demo": { as: "admin", role: "engineering-manager" },
};

/** Settings and SLO changes by any legacy human go through the admin (raising autonomy needs an admin now). */
const ADMIN_PATHS = [/^\/api\/settings$/, /^\/api\/slo$/];

export interface CallResult {
  status: number;
  json: any;
  text: string;
  ms: number;
}

export function sessionClient(base: string) {
  const cookies: Partial<Record<Exclude<As, "anon">, string>> = {};
  const creds = (as: Exclude<As, "anon">) =>
    as === "admin"
      ? { username: process.env.DEMO_ADMIN_USER ?? "admin", password: process.env.DEMO_ADMIN_PASSWORD ?? "admin-dev-pass" }
      : { username: process.env.DEMO_ENGINEER_USER ?? "engineer", password: process.env.DEMO_ENGINEER_PASSWORD ?? "engineer-dev-pass" };

  async function signIn(as: Exclude<As, "anon">): Promise<string> {
    if (cookies[as]) return cookies[as]!;
    const res = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(creds(as)) });
    const set = res.headers.get("set-cookie") ?? "";
    const m = /cbo_session=([^;]+)/.exec(set);
    if (!res.ok || !m) {
      const text = await res.text().catch(() => "");
      throw new Error(`Could not sign in as the demo ${as} (${res.status} ${text.slice(0, 200)}). Set DEMO_${as.toUpperCase()}_PASSWORD, or run pnpm users:seed.`);
    }
    return (cookies[as] = `cbo_session=${m[1]}`);
  }

  /** Who a legacy body acts as, and the body to send. */
  function translate(path: string, body: unknown): { as: Exclude<As, "anon">; body: unknown } {
    if (!body || typeof body !== "object" || Array.isArray(body)) return { as: "engineer", body };
    const b = { ...(body as Record<string, unknown>) };
    const legacy = typeof b.actor === "string" ? LEGACY[b.actor] : undefined;
    if (!legacy) return { as: "engineer", body: b };
    delete b.actor;
    if (b.role === legacy.role) delete b.role;
    const as = ADMIN_PATHS.some((re) => re.test(path.split("?")[0])) ? "admin" : legacy.as;
    return { as, body: b };
  }

  /**
   * One request. `opts.as` forces a session (or none); otherwise it follows the body's legacy actor (engineer by
   * default). `raw` sends a body string as is (size and parse checks).
   */
  async function call(method: string, path: string, body?: unknown, opts: { as?: As; raw?: string } = {}): Promise<CallResult> {
    const t = translate(path, body);
    const as = opts.as ?? t.as;
    const headers: Record<string, string> = {};
    if (body !== undefined || opts.raw !== undefined) headers["content-type"] = "application/json";
    if (as !== "anon") headers.cookie = await signIn(as);
    const started = Date.now();
    const res = await fetch(`${base}${path}`, { method, headers, body: opts.raw ?? (body === undefined ? undefined : JSON.stringify(t.body)) });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* text body (metrics) */
    }
    return { status: res.status, json, text, ms: Date.now() - started };
  }

  return { call, signIn };
}
