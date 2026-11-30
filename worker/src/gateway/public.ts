import type { Hono } from "hono";
import type { Env } from "../env";
import { ApiError, body } from "../http";
import { verifyAppleToken } from "./apple";
import { registerAccountRoutes } from "./account";
import type { GEnv } from "./auth";
import { FREE_PLAN_STATES, deviceView, handleAppleEvent, householdView, accountView, invitePreview, issueNonce, signInAccount, displayName, consumeNonce } from "./control";
import { appleNonceInvalid, appleTokenInvalid, gerr, invalid } from "./errors";
import { DEFAULT_LIMITS, publicLimits } from "./limits";
import { newToken, sha256Hex } from "./token";

export const SERVER_VERSION = "worker-dev";
export const API_LEVEL = 8;
export const MIN_APP_BUILD = 1;

export type GatewayEnv = Env & { APPLE_JWKS_URL?: string; INVITE_BASE_URL?: string };

/** Routes the gateway answers itself: health, server info, Sign in with Apple, invite preview, and the authenticated account routes. */
export function registerPublic(app: Hono<GEnv>) {
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.get("/version", (c) => c.json({ version: SERVER_VERSION, commit: "", schema_version: 0 }));
  app.get("/v1/auth/status", (c) => c.json({ server: "shop", version: SERVER_VERSION, pairing_enabled: false }));

  app.get("/v1/server-info", (c) => {
    c.header("Cache-Control", "public, max-age=60");
    return c.json({
      server: "shop", version: SERVER_VERSION, api_level: API_LEVEL, mode: "hosted",
      login_methods: ["apple"], pairing_enabled: false, min_app_build: MIN_APP_BUILD,
      features: { households: true, billing: false, account_deletion: false, async_export: false, mcp: false },
      limits: publicLimits(DEFAULT_LIMITS),
    });
  });

  app.get("/v1/billing/plan-states", (c) => {
    c.header("Cache-Control", "public, max-age=3600");
    return c.json({ states: FREE_PLAN_STATES });
  });

  app.post("/v1/auth/apple/nonce", async (c) => {
    const { nonce, expires } = await issueNonce(c.env);
    c.header("Cache-Control", "no-store");
    return c.json({ nonce, expires_at: expires }, 201);
  });

  app.post("/v1/auth/apple", async (c) => {
    const env = c.env as GatewayEnv;
    const b = await body<{
      identity_token?: string; authorization_code?: string; nonce?: string; device_name?: string;
      name?: { given_name?: string; family_name?: string } | null;
    }>(c);
    const deviceName = (b.device_name ?? "").trim();
    if (!b.identity_token || !b.authorization_code || !b.nonce || !deviceName || [...deviceName].length > 60) {
      throw invalid("identity_token, authorization_code, nonce and device_name (max 60) are required");
    }
    // The nonce is consumed first: a replay burns it even when the token turns out bad.
    if (!(await consumeNonce(env, b.nonce))) throw appleNonceInvalid();
    const claims = await verifyAppleToken(b.identity_token, env.APPLE_BUNDLE_ID, env.APPLE_JWKS_URL);
    if (!claims.sub) throw appleTokenInvalid("missing subject");
    if (claims.nonce !== (await sha256Hex(b.nonce))) throw appleTokenInvalid("nonce claim does not match");
    // The authorization code is required but not exchanged: the Worker keeps no Apple refresh token.
    const res = await signInAccount(env, claims.sub, claims.email, claims.isPrivateEmail,
      displayName(b.name?.given_name ?? "", b.name?.family_name ?? ""), deviceName, newToken);
    const account = await accountView(env, res.account);
    c.header("Cache-Control", "no-store");
    return c.json({
      created: res.created, token: res.token, device: deviceView(res.device, res.device.id), account,
      household: account.household_id ? await householdView(env, res.account.id, false) : null,
    }, res.created ? 201 : 200);
  });

  app.post("/v1/auth/apple/events", async (c) => {
    const env = c.env as GatewayEnv;
    let payload = "";
    try { payload = String(((await c.req.json()) as { payload?: string }).payload ?? ""); } catch { /* below */ }
    if (!payload) return c.json({ status: 400, title: "Invalid request", detail: "payload is required", code: "invalid_request" }, 400);
    let claims;
    try {
      claims = await verifyAppleToken(payload, env.APPLE_BUNDLE_ID, env.APPLE_JWKS_URL, false);
    } catch (e) {
      if (e instanceof ApiError && e.code === "apple_token_invalid") throw gerr(400, "apple_token_invalid", e.detail ?? "");
      throw e;
    }
    let ev: { type?: string; sub?: string } = {};
    try { ev = JSON.parse(claims.events); } catch { /* below */ }
    if (!ev.type || !ev.sub) throw gerr(400, "apple_token_invalid", "identity token is invalid: events claim");
    await handleAppleEvent(env, ev.type, ev.sub, claims.jti || "sig:" + (await sha256Hex(payload)));
    return c.json({});
  });

  app.get("/v1/household/invites/:code", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await invitePreview(c.env, c.req.param("code")));
  });

  registerAccountRoutes(app);
}
