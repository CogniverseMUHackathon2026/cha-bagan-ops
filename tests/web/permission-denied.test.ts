// Feature 4: a 403 from the API is shown as a permission decision ("Permission denied"), with the server's code and
// a note that nothing changed; other errors keep the server's status and code word for word.
import { describe, expect, it } from "vitest";
import { apiError } from "../../apps/web/src/components/api-result";

describe("API error view", () => {
  it("403 ADMIN_REQUIRED reads as permission denied and says nothing changed", () => {
    const v = apiError({ status: 403, ok: false, json: { error: "ADMIN_REQUIRED", message: "Approving requires an admin" } });
    expect(v.head).toBe("403 Permission denied · ADMIN_REQUIRED");
    expect(v.message).toBe("Approving requires an admin");
    expect(v.detail).toMatch(/Nothing was changed/);
  });

  it("the server's own detail wins when it sends one", () => {
    const v = apiError({ status: 403, ok: false, json: { error: "ACTOR_MISMATCH", message: "m", detail: "act as yourself" } });
    expect(v.detail).toBe("act as yourself");
  });

  it("other errors keep status + code verbatim", () => {
    expect(apiError({ status: 409, ok: false, json: { error: "KILL_SWITCH", message: "kill switch engaged" } }).head).toBe("409 KILL_SWITCH");
    expect(apiError({ status: 0, ok: false, json: { error: "NETWORK_ERROR", message: "offline" } }).head).toBe("— NETWORK_ERROR");
  });
});
