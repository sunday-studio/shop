import { Hono } from "hono";
import { routeTrace, traceparent } from "./telemetry-http";
import { logError } from "./telemetry";
import { ApiError, problem } from "./http";
import { CALLER_HEADERS } from "./household";
import { registerPublic } from "./gateway/public";
import { authenticate, authProblem, touchDevice, type GEnv } from "./gateway/auth";
import { gerr } from "./gateway/errors";

export { Household } from "./household";

const app = new Hono<GEnv>();

app.onError((err) => {
  if (err instanceof ApiError) return problem(err);
  console.error("gateway error", err);
  logError("gateway error");
  return problem(new ApiError(500, "internal error"));
});
app.notFound(() => problem(new ApiError(404, "not found")));

app.use("*", routeTrace);
registerPublic(app);

/** Everything else under /v1 needs a device token; the request then runs inside the caller's household. */
app.all("/v1/*", async (c) => {
  let p;
  try {
    p = await authenticate(c.env, c.req.header("authorization"));
  } catch (e) {
    if (e instanceof ApiError) return authProblem(e);
    throw e;
  }
  if (!p.householdId) return problem(gerr(403, "plan_required", "Start the free trial to use Shop.", { plan_state: "none" }));
  if (p.householdStatus !== "active") return authProblem(gerr(401, "token_invalid", "The token is missing, unknown or revoked."));
  touchDevice(c, p.deviceId);
  const row = { household_id: p.householdId, account_id: p.accountId, device_id: p.deviceId, device_name: p.deviceName, device_kind: p.deviceKind };

  const headers = new Headers(c.req.raw.headers);
  for (const h of CALLER_HEADERS) headers.delete(h);
  const trace = traceparent();
  if (trace) headers.set("traceparent", trace);
  headers.set("x-shop-household", row.household_id);
  headers.set("x-shop-account", row.account_id);
  headers.set("x-shop-device", String(row.device_id));
  headers.set("x-shop-device-name", row.device_name);
  headers.set("x-shop-device-kind", row.device_kind);
  const stub = c.env.HOUSEHOLD.get(c.env.HOUSEHOLD.idFromName("h:" + row.household_id));
  return stub.fetch(new Request(c.req.raw, { headers }));
});

export default app;
