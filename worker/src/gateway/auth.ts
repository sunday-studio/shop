import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../env";
import { ApiError, problem } from "../http";
import { accountLocked, gerr, tokenInvalid } from "./errors";
import { sha256Hex, TOKEN_PREFIX } from "./token";

/** Who a bearer token belongs to. `householdId` is null for an account without a household. */
export interface Principal {
  accountId: string;
  deviceId: number;
  deviceName: string;
  deviceKind: string;
  householdId: string | null;
  householdStatus: string | null;
  role: "owner" | "member" | null;
}

/** Hono environment of the gateway Worker. */
export type GEnv = { Bindings: Env; Variables: { principal: Principal } };

interface Row {
  device_id: number; device_name: string; device_kind: string; account_id: string; account_status: string;
  household_id: string | null; hh_status: string | null; role: "owner" | "member" | null;
}

const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** Resolve a bearer token against the control database. Throws a problem ApiError (401 token_invalid, 403 account_locked). */
export async function authenticate(env: Env, authorization: string | undefined): Promise<Principal> {
  if (!authorization || !/^bearer\s/i.test(authorization)) throw tokenInvalid();
  const raw = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!raw.startsWith(TOKEN_PREFIX)) throw tokenInvalid();
  const row = await env.DB.prepare(
    `SELECT d.id AS device_id, d.name AS device_name, d.kind AS device_kind, d.account_id, a.status AS account_status,
            m.household_id, h.status AS hh_status, m.role
       FROM devices d
       JOIN accounts a ON a.id = d.account_id
  LEFT JOIN memberships m ON m.account_id = d.account_id
  LEFT JOIN households h ON h.id = m.household_id
      WHERE d.token_hash = ? AND d.revoked_at IS NULL`,
  ).bind(await sha256Hex(raw)).first<Row>();
  if (!row) throw tokenInvalid();
  if (row.account_status !== "active") {
    if (row.account_status === "locked" || row.account_status === "disabled") throw accountLocked();
    throw tokenInvalid();
  }
  return {
    accountId: row.account_id, deviceId: row.device_id, deviceName: row.device_name, deviceKind: row.device_kind,
    householdId: row.household_id, householdStatus: row.hh_status, role: row.role,
  };
}

/** Throttled last_used_at update: a write at most once a minute per device. */
export function touchDevice(c: Context, deviceId: number) {
  c.executionCtx.waitUntil(
    c.env.DB.prepare("UPDATE devices SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at < ?3)")
      .bind(iso(new Date()), deviceId, iso(new Date(Date.now() - 60_000))).run(),
  );
}

/** A 401 problem carries the WWW-Authenticate header. */
export function authProblem(e: ApiError): Response {
  const res = problem(e);
  if (e.status === 401) {
    res.headers.set("WWW-Authenticate", 'Bearer realm="shop", error="invalid_token"');
  }
  return res;
}

/** Middleware for gateway routes that need a device token (runs against the control D1, not the household DO). */
export const requireAuth: MiddlewareHandler<GEnv> = async (c, next) => {
  let p: Principal;
  try {
    p = await authenticate(c.env, c.req.header("authorization"));
  } catch (e) {
    if (e instanceof ApiError) return authProblem(e);
    throw e;
  }
  c.set("principal", p);
  touchDevice(c, p.deviceId);
  await next();
};

/** Owner-only guard, run after requireAuth. */
export function ownerOnly(p: Principal) {
  if (p.role !== "owner") throw gerr(403, "not_household_owner", "only the household owner can do this");
}
