import type { Hono } from "hono";
import { body } from "../http";
import { accountView, acceptInvite, createInvite, deviceView, getAccount, householdView, leaveHousehold, listDevices, removeMember, revokeDevice, revokeInvite } from "./control";
import { requireAuth, type GEnv } from "./auth";
import { invalid, notFoundCode } from "./errors";
import type { GatewayEnv } from "./public";
import { deleteAccount } from "./deletion";

const DEFAULT_INVITE_BASE = "https://shop.example.com/join";

/** Authenticated routes answered by the gateway from the control D1 (never forwarded to the household DO). */
export function registerAccountRoutes(app: Hono<GEnv>) {
  const auth = requireAuth;

  app.get("/v1/auth/me", auth, async (c) => {
    const p = c.get("principal");
    return c.json({ name: p.deviceName, kind: "device", account_id: p.accountId, household_id: p.householdId });
  });

  app.get("/v1/auth/devices", auth, async (c) => {
    const p = c.get("principal");
    return c.json((await listDevices(c.env, p.accountId)).map((d) => deviceView(d, p.deviceId)));
  });

  app.delete("/v1/auth/devices/:id", auth, async (c) => {
    const id = Number(c.req.param("id"));
    if (!/^\d+$/.test(c.req.param("id")) || !Number.isSafeInteger(id)) throw notFoundCode();
    if (!(await revokeDevice(c.env, id, c.get("principal").accountId))) throw notFoundCode();
    return c.body(null, 204);
  });

  app.get("/v1/account", auth, async (c) => {
    const acc = await getAccount(c.env, c.get("principal").accountId);
    if (!acc) throw notFoundCode();
    return c.json(await accountView(c.env, acc, true));
  });

  app.patch("/v1/account", auth, async (c) => {
    const p = c.get("principal");
    const b = await body<{ display_name?: string | null }>(c);
    if (b.display_name === undefined || b.display_name === null) throw invalid("display_name is required");
    const name = String(b.display_name).trim();
    if (!name || [...name].length > 60) throw invalid("display_name must be 1 to 60 characters");
    await c.env.DB.prepare("UPDATE accounts SET display_name = ? WHERE id = ?").bind(name, p.accountId).run();
    return c.json(await accountView(c.env, (await getAccount(c.env, p.accountId))!, true));
  });

  app.delete("/v1/account", auth, async (c) => {
    const b = await body<{ confirm?: string; delete_household?: boolean }>(c);
    await deleteAccount(c.env, c.get("principal").accountId, String(b.confirm ?? ""), b.delete_household === true);
    return c.json({ status: "deleted" });
  });

  app.get("/v1/household", auth, async (c) => c.json(await householdView(c.env, c.get("principal").accountId, true)));

  app.post("/v1/household/invites", auth, async (c) => {
    const base = (c.env as GatewayEnv).INVITE_BASE_URL || DEFAULT_INVITE_BASE;
    return c.json(await createInvite(c.env, c.get("principal").accountId, base), 201);
  });

  app.delete("/v1/household/invites/:id", auth, async (c) => {
    await revokeInvite(c.env, c.get("principal").accountId, c.req.param("id"));
    return c.body(null, 204);
  });

  app.post("/v1/household/invites/:code/accept", auth, async (c) => {
    const p = c.get("principal");
    await acceptInvite(c.env, p.accountId, c.req.param("code"));
    const acc = (await getAccount(c.env, p.accountId))!;
    return c.json({ household: await householdView(c.env, p.accountId, false), account: await accountView(c.env, acc) });
  });

  app.delete("/v1/household/members/:account_id", auth, async (c) => {
    await removeMember(c.env, c.get("principal").accountId, c.req.param("account_id"));
    return c.body(null, 204);
  });

  app.post("/v1/household/leave", auth, async (c) => {
    await leaveHousehold(c.env, c.get("principal").accountId);
    return c.body(null, 204);
  });
}
