import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { exports } from "cloudflare:workers";
import { env } from "./helpers";
import { uploadGuard } from "../src/gateway/limits";

const BUNDLE = env.APPLE_BUNDLE_ID;
const JWKS_URL = "https://appleid.apple.com/auth/keys";
const KID = "test-kid-1";

const b64 = (b: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const hex = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, "0")).join("");

let keys: CryptoKeyPair;
let spy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
  const doc = { keys: [{ kty: "RSA", kid: KID, use: "sig", alg: "RS256", n: jwk.n, e: jwk.e }] };
  const real = globalThis.fetch;
  spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === JWKS_URL) return new Response(JSON.stringify(doc), { headers: { "content-type": "application/json" } });
    return real(input as RequestInfo, init);
  });
});
afterAll(() => spy.mockRestore());

async function idToken(sub: string, nonce: string, over: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: "https://appleid.apple.com", aud: BUNDLE, sub, nonce: await hex(nonce), email: sub + "@privaterelay.test",
    is_private_email: "true", iat: now, exp: now + 600, ...over };
  const head = b64(JSON.stringify({ alg: "RS256", kid: KID }));
  const signing = head + "." + b64(JSON.stringify(payload));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(signing));
  return signing + "." + b64(sig);
}

const call = (method: string, path: string, body?: unknown, token?: string) =>
  exports.default.fetch(new Request("https://shop.test" + path, {
    method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: "Bearer " + token } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }));

async function signIn(sub: string, device = "iPhone", over: Record<string, unknown> = {}, name?: unknown) {
  const n = (await (await call("POST", "/v1/auth/apple/nonce")).json()) as { nonce: string };
  const res = await call("POST", "/v1/auth/apple", {
    identity_token: await idToken(sub, n.nonce, over), authorization_code: "code", nonce: n.nonce, device_name: device, name,
  });
  return { res, nonce: n.nonce };
}
type SignIn = { created: boolean; token: string; device: { id: number; current: boolean }; account: { id: string; household_id: string; role: string; plan: { state: string } }; household: { id: string; members: unknown[] } };

describe("public routes", () => {
  it("answers health, version, status and server-info", async () => {
    expect((await (await call("GET", "/healthz")).json())).toEqual({ status: "ok" });
    expect(((await (await call("GET", "/version")).json()) as { version: string }).version).toBeTruthy();
    expect(await (await call("GET", "/v1/auth/status")).json()).toMatchObject({ server: "shop", pairing_enabled: false });
    const info = (await (await call("GET", "/v1/server-info")).json()) as { mode: string; login_methods: string[]; limits: Record<string, number | null> };
    expect(info.mode).toBe("hosted");
    expect(info.login_methods).toEqual(["apple"]);
    expect(info.limits.max_upload_bytes).toBe(10 << 20);
    const plans = (await (await call("GET", "/v1/billing/plan-states")).json()) as { states: { state: string }[] };
    expect(plans.states.length).toBeGreaterThan(0);
  });
});

describe("sign in with Apple", () => {
  it("creates account, household and token; the token works through the gateway", async () => {
    const { res } = await signIn("sub-create", "Ama's iPhone", {}, { given_name: "Ama", family_name: "Boateng" });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const out = (await res.json()) as SignIn;
    expect(out.created).toBe(true);
    expect(out.token).toMatch(/^st_/);
    expect(out.device.current).toBe(true);
    expect(out.account.role).toBe("owner");
    expect(out.account.plan.state).toBeTruthy();
    expect(out.household.members).toHaveLength(1);

    const shops = await call("GET", "/v1/shops", undefined, out.token);
    expect(shops.status).toBe(200);
    expect(await shops.json()).toEqual([]);
    const me = (await (await call("GET", "/v1/auth/me", undefined, out.token)).json()) as { name: string; household_id: string; account_id: string };
    expect(me).toMatchObject({ name: "Ama's iPhone", account_id: out.account.id, household_id: out.household.id });

    const acct = (await (await call("GET", "/v1/account", undefined, out.token)).json()) as { display_name: string; usage: { members: number }; limits: { household_members: number } };
    expect(acct.display_name).toBe("Ama B.");
    expect(acct.usage.members).toBe(1);
    expect(acct.limits.household_members).toBe(4);
  });

  it("a second sign-in is a second device on the same account", async () => {
    const a = (await (await signIn("sub-two", "phone")).res.json()) as SignIn;
    const { res } = await signIn("sub-two", "ipad");
    expect(res.status).toBe(200);
    const b = (await res.json()) as SignIn;
    expect(b.created).toBe(false);
    expect(b.account.id).toBe(a.account.id);
    expect(b.household.id).toBe(a.household.id);
    expect(b.token).not.toBe(a.token);
    const list = (await (await call("GET", "/v1/auth/devices", undefined, a.token)).json()) as { id: number; name: string; current: boolean }[];
    expect(list.map((d) => d.name)).toEqual(["phone", "ipad"]);
    expect(list.find((d) => d.current)!.name).toBe("phone");
  });

  it("revoking a device makes its token fail with 401", async () => {
    const a = (await (await signIn("sub-revoke", "phone")).res.json()) as SignIn;
    const b = (await (await signIn("sub-revoke", "ipad")).res.json()) as SignIn;
    expect((await call("GET", "/v1/shops", undefined, b.token)).status).toBe(200);
    expect((await call("DELETE", `/v1/auth/devices/${b.device.id}`, undefined, a.token)).status).toBe(204);
    const gone = await call("GET", "/v1/shops", undefined, b.token);
    expect(gone.status).toBe(401);
    expect(((await gone.json()) as { code: string }).code).toBe("token_invalid");
    expect((await call("GET", "/v1/auth/me", undefined, b.token)).status).toBe(401);
    expect((await call("DELETE", `/v1/auth/devices/${b.device.id}`, undefined, a.token)).status).toBe(404);
    expect((await call("DELETE", "/v1/auth/devices/abc", undefined, a.token)).status).toBe(404);
  });

  it("rejects a replayed nonce", async () => {
    const n = (await (await call("POST", "/v1/auth/apple/nonce")).json()) as { nonce: string };
    const body = { identity_token: await idToken("sub-replay", n.nonce), authorization_code: "c", nonce: n.nonce, device_name: "x" };
    expect((await call("POST", "/v1/auth/apple", body)).status).toBe(201);
    const again = await call("POST", "/v1/auth/apple", body);
    expect(again.status).toBe(401);
    expect(((await again.json()) as { code: string }).code).toBe("apple_nonce_invalid");
  });

  it("rejects an unknown nonce, a wrong audience, a wrong nonce claim, an expired and a forged token", async () => {
    const unknown = await call("POST", "/v1/auth/apple", { identity_token: await idToken("s", "nope"), authorization_code: "c", nonce: "nope", device_name: "x" });
    expect(((await unknown.json()) as { code: string }).code).toBe("apple_nonce_invalid");

    for (const over of [{ aud: "com.other.app" }, { nonce: "not-the-hash" }, { exp: Math.floor(Date.now() / 1000) - 3600 }, { iss: "https://evil.test" }]) {
      const n = (await (await call("POST", "/v1/auth/apple/nonce")).json()) as { nonce: string };
      const res = await call("POST", "/v1/auth/apple", { identity_token: await idToken("sub-bad", n.nonce, over), authorization_code: "c", nonce: n.nonce, device_name: "x" });
      expect(res.status, JSON.stringify(over)).toBe(401);
      expect(((await res.json()) as { code: string }).code).toBe("apple_token_invalid");
    }
    const n = (await (await call("POST", "/v1/auth/apple/nonce")).json()) as { nonce: string };
    const good = await idToken("sub-forged", n.nonce);
    const forged = good.slice(0, -4) + "AAAA";
    const res = await call("POST", "/v1/auth/apple", { identity_token: forged, authorization_code: "c", nonce: n.nonce, device_name: "x" });
    expect(((await res.json()) as { code: string }).code).toBe("apple_token_invalid");
  });

  it("validates the request body", async () => {
    const res = await call("POST", "/v1/auth/apple", { identity_token: "x" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_request");
  });
});

describe("auth guard", () => {
  it("answers 401 with WWW-Authenticate for missing and unknown tokens", async () => {
    const none = await call("GET", "/v1/auth/me");
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("Bearer");
    expect((await call("GET", "/v1/auth/devices", undefined, "st_unknown")).status).toBe(401);
  });
});

describe("invites", () => {
  it("previews, creates, accepts and removes", async () => {
    const owner = (await (await signIn("sub-owner", "o-phone", {}, { given_name: "Kofi", family_name: "Mensah" })).res.json()) as SignIn;
    const guest = (await (await signIn("sub-guest", "g-phone")).res.json()) as SignIn;

    const inv = await call("POST", "/v1/household/invites", {}, owner.token);
    expect(inv.status).toBe(201);
    const made = (await inv.json()) as { id: string; code: string; url: string; expires_at: string };
    expect(made.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(made.url.endsWith("/" + made.code)).toBe(true);

    const preview = (await (await call("GET", `/v1/household/invites/${made.code}`)).json()) as { valid: boolean; owner_display_name: string };
    expect(preview).toEqual({ valid: true, owner_display_name: "Kofi M." });
    expect(await (await call("GET", "/v1/household/invites/ZZZZ-ZZZZ-ZZZZ")).json()).toEqual({ valid: false, owner_display_name: null });

    // members cannot create invites
    const hh0 = (await (await call("GET", "/v1/household", undefined, owner.token)).json()) as { pending_invites: unknown[]; pending_invites_count: number };
    expect(hh0.pending_invites_count).toBe(1);

    const accept = await call("POST", `/v1/household/invites/${made.code.toLowerCase()}/accept`, {}, guest.token);
    expect(accept.status).toBe(200);
    const joined = (await accept.json()) as { household: { id: string; members: { role: string; is_you: boolean }[] }; account: { role: string } };
    expect(joined.household.id).toBe(owner.household.id);
    expect(joined.household.members).toHaveLength(2);
    expect(joined.account.role).toBe("member");

    // repeat is idempotent, a used invite is gone for others
    expect((await call("POST", `/v1/household/invites/${made.code}/accept`, {}, guest.token)).status).toBe(200);
    expect(await (await call("GET", `/v1/household/invites/${made.code}`)).json()).toEqual({ valid: false, owner_display_name: null });

    // the guest's token now reaches the owner's household data
    await call("POST", "/v1/shops", { name: "Shared" }, owner.token);
    const shops = (await (await call("GET", "/v1/shops", undefined, guest.token)).json()) as { name: string }[];
    expect(shops.map((s) => s.name)).toEqual(["Shared"]);

    // a member may not invite or remove
    const denied = await call("POST", "/v1/household/invites", {}, guest.token);
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string }).code).toBe("not_household_owner");

    // owner removes the member; the member has no household afterwards
    expect((await call("DELETE", `/v1/household/members/${guest.account.id}`, undefined, owner.token)).status).toBe(204);
    expect((await call("GET", "/v1/household", undefined, guest.token)).status).toBe(404);
    const noHh = await call("GET", "/v1/shops", undefined, guest.token);
    expect(noHh.status).toBe(403);
  });

  it("enforces the household cap, open invite cap and revoke", async () => {
    const owner = (await (await signIn("sub-cap-owner")).res.json()) as SignIn;
    const codes: { id: string; code: string }[] = [];
    for (let i = 0; i < 3; i++) codes.push((await (await call("POST", "/v1/household/invites", {}, owner.token)).json()) as { id: string; code: string });
    const full = await call("POST", "/v1/household/invites", {}, owner.token);
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({ code: "household_full", limit: "household_members", limit_value: 4, current: 4 });
    expect((await call("DELETE", `/v1/household/invites/${codes[0].id}`, undefined, owner.token)).status).toBe(204);
    expect((await call("DELETE", `/v1/household/invites/${codes[0].id}`, undefined, owner.token)).status).toBe(404);
    expect(await (await call("GET", `/v1/household/invites/${codes[0].code}`)).json()).toMatchObject({ valid: false });
    expect((await call("POST", "/v1/household/invites", {}, owner.token)).status).toBe(201);
  });

  it("refuses an invalid code and joining twice", async () => {
    const a = (await (await signIn("sub-x-a")).res.json()) as SignIn;
    const b = (await (await signIn("sub-x-b")).res.json()) as SignIn;
    const bad = await call("POST", "/v1/household/invites/AAAA-AAAA-AAAA/accept", {}, a.token);
    expect(bad.status).toBe(404);
    expect(((await bad.json()) as { code: string }).code).toBe("invite_invalid");
    // b has a shared household with a third person, so b cannot switch
    const c = (await (await signIn("sub-x-c")).res.json()) as SignIn;
    const ib = (await (await call("POST", "/v1/household/invites", {}, b.token)).json()) as { code: string };
    await call("POST", `/v1/household/invites/${ib.code}/accept`, {}, c.token);
    const ia = (await (await call("POST", "/v1/household/invites", {}, a.token)).json()) as { code: string };
    const twice = await call("POST", `/v1/household/invites/${ia.code}/accept`, {}, b.token);
    expect(twice.status).toBe(409);
    expect(((await twice.json()) as { code: string }).code).toBe("already_in_household");
  });
});

describe("Apple server-to-server events", () => {
  it("revokes devices on consent-revoked and is idempotent", async () => {
    const u = (await (await signIn("sub-event")).res.json()) as SignIn;
    const now = Math.floor(Date.now() / 1000);
    const head = b64(JSON.stringify({ alg: "RS256", kid: KID }));
    const payload = b64(JSON.stringify({ iss: "https://appleid.apple.com", aud: BUNDLE, iat: now, jti: "evt-1", events: JSON.stringify({ type: "consent-revoked", sub: "sub-event" }) }));
    const sig = b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(head + "." + payload)));
    const jwt = `${head}.${payload}.${sig}`;
    expect((await call("POST", "/v1/auth/apple/events", { payload: jwt })).status).toBe(200);
    expect((await call("POST", "/v1/auth/apple/events", { payload: jwt })).status).toBe(200);
    expect((await call("GET", "/v1/auth/me", undefined, u.token)).status).toBe(401);
    expect((await call("POST", "/v1/auth/apple/events", { payload: "garbage" })).status).toBe(400);
    expect((await call("POST", "/v1/auth/apple/events", {})).status).toBe(400);
  });
});

describe("upload guard", () => {
  it("refuses a big file, counts receipts and releases on failure", async () => {
    const u = (await (await signIn("sub-limits")).res.json()) as SignIn;
    const hid = u.household.id;
    const big = await uploadGuard(env, hid, (10 << 20) + 1);
    expect(big.ok).toBe(false);
    if (!big.ok) {
      expect(big.response.status).toBe(413);
      expect(await big.response.json()).toMatchObject({ code: "file_too_large", limit: "max_upload_bytes", limit_value: 10 << 20 });
    }
    const g = await uploadGuard(env, hid, 1000);
    expect(g.ok).toBe(true);
    const usage = async () => ((await (await call("GET", "/v1/account", undefined, u.token)).json()) as { usage: { receipts_today: number; storage_bytes: number } }).usage;
    expect(await usage()).toMatchObject({ receipts_today: 1, storage_bytes: 1000 });
    if (g.ok) await g.finish(false);
    expect(await usage()).toMatchObject({ receipts_today: 0, storage_bytes: 0 });
  });

  it("hits receipts_per_day with 429 limit_reached and a reset time", async () => {
    const u = (await (await signIn("sub-daily")).res.json()) as SignIn;
    const hid = u.household.id;
    for (let i = 0; i < 25; i++) expect((await uploadGuard(env, hid, 10)).ok).toBe(true);
    const r = await uploadGuard(env, hid, 10);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.response.status).toBe(429);
      expect(await r.response.json()).toMatchObject({ code: "limit_reached", limit: "receipts_per_day", limit_value: 25, current: 25 });
    }
  });

  it("honours a per-household override", async () => {
    const u = (await (await signIn("sub-override")).res.json()) as SignIn;
    await env.DB.prepare("UPDATE households SET limits_override = ? WHERE id = ?").bind('{"max_upload_bytes": 100, "receipts_per_day": null}', u.household.id).run();
    const r = await uploadGuard(env, u.household.id, 101);
    expect(r.ok).toBe(false);
    for (let i = 0; i < 30; i++) expect((await uploadGuard(env, u.household.id, 10)).ok).toBe(true);
  });
});

describe("account deletion", () => {
  it("erases the household and revokes the token", async () => {
    const { api: mk, newWorld: nw } = await import("./helpers");
    const w = await nw("del");
    const call = mk(w);
    await call("POST", "/v1/shops", { name: "Gone" });
    expect((await call("DELETE", "/v1/account", { confirm: "nope", delete_household: true })).status).toBe(400);
    const owner409 = await call("DELETE", "/v1/account", { confirm: "delete my account" });
    expect(owner409.status).toBe(409);
    expect((await call("DELETE", "/v1/account", { confirm: "delete my account", delete_household: true })).status).toBe(200);
    expect((await call("GET", "/v1/shops")).status).toBe(401);
  });
});
