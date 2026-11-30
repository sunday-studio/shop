import { env as rawEnv } from "cloudflare:test";
import type { Env } from "../src/env";

export const env = rawEnv as unknown as Env & { TEST_MIGRATIONS: unknown[] };
import { exports } from "cloudflare:workers";
import { newToken, sha256Hex } from "../src/gateway/token";

export interface World { token: string; householdId: string; accountId: string }

/** A fresh household with one device token in the control database. */
export async function newWorld(label = crypto.randomUUID()): Promise<World> {
  const accountId = "acc-" + label, householdId = "hh-" + label, t = "2026-10-01T00:00:00Z";
  const token = newToken();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO accounts (id, apple_sub, app_account_token, support_code, created_at) VALUES (?,?,?,?,?)").bind(accountId, "sub-" + label, "aat-" + label, "sc-" + label, t),
    env.DB.prepare("INSERT INTO households (id, owner_account_id, created_at) VALUES (?,?,?)").bind(householdId, accountId, t),
    env.DB.prepare("INSERT INTO memberships (household_id, account_id, role, joined_at) VALUES (?,?,?,?)").bind(householdId, accountId, "owner", t),
    env.DB.prepare("INSERT INTO devices (account_id, token_hash, name, created_at) VALUES (?,?,?,?)").bind(accountId, await sha256Hex(token), "test phone", t),
  ]);
  return { token, householdId, accountId };
}

export function api(w: World) {
  return (method: string, path: string, body?: unknown, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer " + w.token);
    let payload: BodyInit | undefined = init.body ?? undefined;
    if (body !== undefined && !(body instanceof FormData)) {
      headers.set("content-type", "application/json");
      payload = JSON.stringify(body);
    } else if (body instanceof FormData) payload = body;
    return exports.default.fetch(new Request("https://shop.test" + path, { method, headers, body: payload }));
  };
}
