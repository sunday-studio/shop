import { Hono } from "hono";
import type { Env } from "./env";
import { ApiError, problem } from "./http";
import { CALLER_HEADERS } from "./household";
import { registerPublic } from "./gateway/public";
import { sha256Hex, TOKEN_PREFIX } from "./gateway/token";

export { Household } from "./household";

const app = new Hono<{ Bindings: Env }>();

app.onError((err) => {
  if (err instanceof ApiError) return problem(err);
  console.error("gateway error", err);
  return problem(new ApiError(500, "internal error"));
});
app.notFound(() => problem(new ApiError(404, "not found")));

registerPublic(app);

interface DeviceRow {
  device_id: number; device_name: string; device_kind: string; account_id: string; household_id: string; hh_status: string;
}

/** Everything else under /v1 needs a device token; the request then runs inside the caller's household. */
app.all("/v1/*", async (c) => {
  const raw = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!c.req.header("authorization")?.toLowerCase().startsWith("bearer ")) {
    return withAuthHeader(problem(new ApiError(401, "missing bearer token")), false);
  }
  if (!raw.startsWith(TOKEN_PREFIX)) return withAuthHeader(problem(new ApiError(401, "invalid token")), true);
  const row = await c.env.DB.prepare(
    `SELECT d.id AS device_id, d.name AS device_name, d.kind AS device_kind, d.account_id,
            m.household_id, h.status AS hh_status
       FROM devices d
       JOIN accounts a ON a.id = d.account_id AND a.status = 'active'
       JOIN memberships m ON m.account_id = d.account_id
       JOIN households h ON h.id = m.household_id
      WHERE d.token_hash = ? AND d.revoked_at IS NULL`,
  ).bind(await sha256Hex(raw)).first<DeviceRow>();
  if (!row || row.hh_status !== "active") return withAuthHeader(problem(new ApiError(401, "invalid token")), true);

  // Throttled: a write at most once a minute per device.
  c.executionCtx.waitUntil(
    c.env.DB.prepare(
      "UPDATE devices SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at < ?3)",
    ).bind(new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), row.device_id, new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z")).run(),
  );

  const headers = new Headers(c.req.raw.headers);
  for (const h of CALLER_HEADERS) headers.delete(h);
  headers.set("x-shop-household", row.household_id);
  headers.set("x-shop-account", row.account_id);
  headers.set("x-shop-device", String(row.device_id));
  headers.set("x-shop-device-name", row.device_name);
  headers.set("x-shop-device-kind", row.device_kind);
  const stub = c.env.HOUSEHOLD.get(c.env.HOUSEHOLD.idFromName("h:" + row.household_id));
  return stub.fetch(new Request(c.req.raw, { headers }));
});

function withAuthHeader(res: Response, invalid: boolean): Response {
  res.headers.set("WWW-Authenticate", invalid ? 'Bearer realm="shop", error="invalid_token"' : 'Bearer realm="shop"');
  return res;
}

export default app;
