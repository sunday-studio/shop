/** The search_fts-backed matcher (DB glue over the shared pure scoring in ../match). */
import type { Db } from "../db";
import { normalise, score, trigrams } from "../match";

// ------------------------------------------------------------- matcher

export interface Candidate { productId: number; score: number; via: string }

const sameShopBonus = 0.05;
const ftsQuery = (grams: string[]) => grams.map((g) => `"${g}"`).join(" OR ");
const chunks = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));

/** Rank products for free text (port of Matcher.Search). `shopId` 0 = any; `limit` 0 = unlimited. */
export function matchSearch(db: Db, text: string, shopId: number, limit: number, minScore: number): Candidate[] {
  const norm = normalise(text);
  if (norm === "") return [];
  const grams = trigrams(norm);
  const hits = grams.length > 0
    ? db.all<{ kind: string; ref_id: number; shop_id: number | null; text: string }>(
        "SELECT kind, ref_id, shop_id, text FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT 300", ftsQuery(grams))
    : db.all<{ kind: string; ref_id: number; shop_id: number | null; text: string }>(
        "SELECT kind, ref_id, shop_id, text FROM search_fts LIMIT 2000");
  const best = new Map<number, Candidate>();
  for (const h of hits) {
    let s = score(norm, normalise(h.text));
    if (h.kind === "alias" && shopId !== 0 && h.shop_id != null && h.shop_id === shopId) s = Math.min(1, s + sameShopBonus);
    const c = best.get(h.ref_id);
    if (!c || s > c.score) best.set(h.ref_id, { productId: h.ref_id, score: s, via: h.kind });
  }
  if (best.size === 0) return [];
  // Drops soft-deleted products.
  const live = new Set<number>();
  for (const ids of chunks([...best.keys()], 90)) {
    const rows = db.all<{ id: number }>(
      `SELECT id FROM products WHERE deleted_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`, ...ids);
    for (const r of rows) live.add(r.id);
  }
  let out = [...best.values()].filter((c) => live.has(c.productId) && c.score >= minScore);
  out.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.productId - b.productId));
  if (limit > 0 && out.length > limit) out = out.slice(0, limit);
  return out;
}

export interface AliasHit {
  text: string; productId: number; productName: string; shopId: number | null; shopName: string; score: number;
}

/** Learned receipt texts ("AH HALFV MELK" -> product) matching a search (port of SearchAliases). */
export function searchAliases(db: Db, text: string, limit: number, minScore: number): AliasHit[] {
  const norm = normalise(text);
  const grams = trigrams(norm);
  if (grams.length === 0) return [];
  const rows = db.all<{ text: string; ref_id: number; name: string; shop_id: number | null; shop_name: string }>(
    `SELECT f.text, f.ref_id, p.name, a.shop_id, COALESCE(s.name, '') AS shop_name
     FROM search_fts f
     JOIN products p ON p.id = f.ref_id AND p.deleted_at IS NULL
     JOIN product_aliases a ON a.product_id = f.ref_id AND a.norm_text = f.text AND a.shop_id IS f.shop_id
     LEFT JOIN shops s ON s.id = a.shop_id
     WHERE search_fts MATCH ? AND f.kind = 'alias'
     LIMIT 300`, ftsQuery(grams));
  let out: AliasHit[] = [];
  for (const r of rows) {
    const sc = score(norm, r.text);
    if (sc >= minScore) out.push({ text: r.text, productId: r.ref_id, productName: r.name, shopId: r.shop_id, shopName: r.shop_name, score: sc });
  }
  out.sort((a, b) => b.score - a.score); // Array.sort is stable
  if (limit > 0 && out.length > limit) out = out.slice(0, limit);
  return out;
}
