/** Port of api/internal/logos: shop logos from logo.dev by domain, cached in R2 under h/<household>/logos/<domain>. */
import { fold } from "./match";
import type { Env } from "./env";

export class DomainError extends Error {}

const domainRe = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

/** "ah.nl", "https://www.ah.nl/" or "AH.NL" become "ah.nl"; "" stays ""; anything else throws. */
export function normaliseDomain(input: string): string {
  let s = input.trim().toLowerCase();
  if (s === "") return "";
  if (s.includes("://")) {
    try { s = new URL(s).hostname; } catch { throw new DomainError("invalid domain"); }
  }
  s = s.replace(/\/$/, "").replace(/^www\./, "");
  if (!domainRe.test(s)) throw new DomainError(`invalid domain: "${s}"`);
  return s;
}

const knownChains: Record<string, string> = {
  "albert heijn": "ah.nl", ah: "ah.nl", jumbo: "jumbo.com", lidl: "lidl.nl", aldi: "aldi.nl",
  plus: "plus.nl", dirk: "dirk.nl", "dirk van den broek": "dirk.nl", coop: "coop.nl",
  spar: "spar.nl", vomar: "vomar.nl", hoogvliet: "hoogvliet.com", dekamarkt: "dekamarkt.nl",
  poiesz: "poiesz-supermarkten.nl", ekoplaza: "ekoplaza.nl", marqt: "marqt.com",
  picnic: "picnic.app", crisp: "crisp.nl", action: "action.com", kruidvat: "kruidvat.nl",
  etos: "etos.nl", hema: "hema.nl", "gall & gall": "gall.nl", gall: "gall.nl",
  makro: "makro.nl", sligro: "sligro.nl", nettorama: "nettorama.nl", boni: "boni.nl",
  "jan linders": "janlinders.nl", mcd: "mcdsupermarkt.nl", deen: "deen.nl", "ah to go": "ah.nl",
};

/** The domain of a known chain from the shop's chain or name ("Albert Heijn Zuid" -> ah.nl), or "". */
export function guessDomain(name: string, chain: string): string {
  for (const s of [chain, name]) {
    const f = fold(s).trim();
    if (Object.hasOwn(knownChains, f)) return knownChains[f];
    let best = "", domain = "";
    for (const [k, d] of Object.entries(knownChains)) {
      if (f.startsWith(k + " ") && k.length > best.length) { best = k; domain = d; }
    }
    if (domain) return domain;
  }
  return "";
}

const MISS_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_BYTES = 2 << 20;

export type LogoResult =
  | { kind: "ok"; body: ArrayBuffer; contentType: string }
  | { kind: "none" }
  | { kind: "unavailable" };

type LogoEnv = Pick<Env, "IMAGES"> & { LOGO_DEV_TOKEN?: string; LOGO_DEV_URL?: string };

/** The logo for a domain: from R2 when cached, else fetched from logo.dev (misses are remembered for a week). */
export async function getLogo(env: LogoEnv, householdId: string, rawDomain: string): Promise<LogoResult> {
  const token = env.LOGO_DEV_TOKEN;
  if (!token) return { kind: "none" }; // logos disabled
  let domain: string;
  try { domain = normaliseDomain(rawDomain); } catch { return { kind: "none" }; }
  if (!domain) return { kind: "none" };

  const key = `h/${householdId}/logos/${domain}`;
  const cached = await env.IMAGES.get(key);
  if (cached) {
    const missAt = Number(cached.customMetadata?.miss ?? 0);
    if (missAt) {
      if (Date.now() - missAt < MISS_TTL_MS) return { kind: "none" };
    } else {
      return { kind: "ok", body: await cached.arrayBuffer(), contentType: cached.httpMetadata?.contentType ?? "image/png" };
    }
  }

  const base = (env.LOGO_DEV_URL || "https://img.logo.dev").replace(/\/+$/, "");
  const url = `${base}/${encodeURIComponent(domain)}?token=${encodeURIComponent(token)}&size=128&format=png&fallback=404`;
  let resp: Response;
  try {
    resp = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    console.warn("logo.dev:", String(e).replaceAll(encodeURIComponent(token), "REDACTED").replaceAll(token, "REDACTED"));
    return { kind: "unavailable" };
  }
  if (resp.status === 404) {
    await resp.body?.cancel();
    await env.IMAGES.put(key, new Uint8Array(0), { customMetadata: { miss: String(Date.now()) } });
    return { kind: "none" };
  }
  if (resp.status !== 200) { await resp.body?.cancel(); return { kind: "unavailable" }; }
  const ct = resp.headers.get("content-type") ?? "";
  if (ct && !ct.startsWith("image/")) { await resp.body?.cancel(); return { kind: "unavailable" }; }
  const body = await resp.arrayBuffer();
  if (body.byteLength > MAX_BYTES) return { kind: "unavailable" };
  const contentType = ct || "image/png";
  await env.IMAGES.put(key, body, { httpMetadata: { contentType } });
  return { kind: "ok", body, contentType };
}
