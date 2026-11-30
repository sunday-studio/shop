import { gerr, appleTokenInvalid } from "./errors";

/** Sign in with Apple identity-token verification with Web Crypto (Go `hosted/appleauth`). */
export const APPLE_ISSUER = "https://appleid.apple.com";
export const APPLE_JWKS_DEFAULT = "https://appleid.apple.com/auth/keys";

export interface AppleClaims {
  sub: string; email: string; isPrivateEmail: boolean; nonce: string; jti: string; events: string;
}

interface Jwk { kty: string; kid: string; alg?: string; n?: string; e?: string; crv?: string; x?: string; y?: string }
interface Cached { key: CryptoKey; alg: "RS256" | "ES256" }

// Per isolate: keys by kid, refetched after an hour or on an unknown kid (at most once a minute).
let cache = new Map<string, Cached>();
let fetchedAt = 0;
let lastTry = 0;
const TTL = 3600_000, MIN_REFETCH = 60_000;

/** Test hook. */
export function resetAppleKeys() { cache = new Map(); fetchedAt = 0; lastTry = 0; }

async function refresh(url: string) {
  lastTry = Date.now();
  let doc: { keys?: Jwk[] };
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error("status " + res.status);
    doc = await res.json();
  } catch (e) {
    throw gerr(502, "apple_unavailable", "Apple is unavailable", { retry_after_seconds: 30 });
  }
  const next = new Map<string, Cached>();
  for (const j of doc.keys ?? []) {
    if (!j.kid) continue;
    try {
      if (j.kty === "RSA") {
        const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: j.n, e: j.e, alg: "RS256", ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
        next.set(j.kid, { key, alg: "RS256" });
      } else if (j.kty === "EC" && j.crv === "P-256") {
        const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: j.x, y: j.y, ext: true },
          { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        next.set(j.kid, { key, alg: "ES256" });
      }
    } catch { /* skip an unusable key */ }
  }
  cache = next;
  fetchedAt = Date.now();
}

async function keyFor(kid: string, url: string): Promise<Cached> {
  const now = Date.now();
  if (!cache.size || now - fetchedAt > TTL) await refresh(url);
  let k = cache.get(kid);
  if (!k && Date.now() - lastTry >= MIN_REFETCH) {
    await refresh(url);
    k = cache.get(kid);
  }
  if (!k) throw appleTokenInvalid("unknown key id");
  return k;
}

function b64url(s: string): Uint8Array {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const dec = new TextDecoder();
const asBool = (v: unknown) => v === true || v === "true";

/** Verify signature (algorithm comes from the key, header must agree), iss, aud and exp. */
export async function verifyAppleToken(token: string, audience: string, jwksUrl: string | undefined, needExp = true): Promise<AppleClaims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw appleTokenInvalid("not a JWT");
  let header: { alg?: string; kid?: string };
  let payload: Record<string, unknown>;
  let sig: Uint8Array;
  try {
    header = JSON.parse(dec.decode(b64url(parts[0])));
    sig = b64url(parts[2]);
  } catch { throw appleTokenInvalid("header encoding"); }
  if (!header.kid) throw appleTokenInvalid("header");
  const k = await keyFor(header.kid, jwksUrl || APPLE_JWKS_DEFAULT);
  if (header.alg !== k.alg) throw appleTokenInvalid(`algorithm ${header.alg} does not fit the key`);
  const data = new TextEncoder().encode(parts[0] + "." + parts[1]);
  const ok = k.alg === "RS256"
    ? await crypto.subtle.verify("RSASSA-PKCS1-v1_5", k.key, sig, data)
    : sig.length === 64 && await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k.key, sig, data);
  if (!ok) throw appleTokenInvalid("signature");
  try { payload = JSON.parse(dec.decode(b64url(parts[1]))); } catch { throw appleTokenInvalid("payload"); }

  const now = Date.now() / 1000, leeway = 30;
  if (payload.iss !== APPLE_ISSUER) throw appleTokenInvalid("issuer");
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audience || !aud.includes(audience)) throw appleTokenInvalid("audience");
  const exp = Number(payload.exp ?? 0), iat = Number(payload.iat ?? 0);
  if (!exp && needExp) throw appleTokenInvalid("missing exp");
  if (exp && now >= exp + leeway) throw appleTokenInvalid("expired");
  if (iat && iat > now + leeway) throw appleTokenInvalid("issued in the future");
  const ev = payload.events;
  return {
    sub: String(payload.sub ?? ""), email: String(payload.email ?? ""), isPrivateEmail: asBool(payload.is_private_email),
    nonce: String(payload.nonce ?? ""), jti: String(payload.jti ?? ""),
    events: typeof ev === "string" ? ev : ev && typeof ev === "object" ? JSON.stringify(ev) : "",
  };
}
