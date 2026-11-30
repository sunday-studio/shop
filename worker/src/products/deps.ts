/** Glue between the products code and the pure matcher / glossary modules: the SQL halves of Go's `match.Matcher`. */
import type { Db } from "../db";
import { finishCandidates, rankHits, searchPlan, SUGGEST_THRESHOLD, type Candidate, type FtsHit, type ProductRow } from "../match";
import { glossaryFor } from "../glossary/english";
import { resultOk, translate } from "../glossary/translate";

export { fold, normalise, score, expandAbbreviation } from "../match";
export type { Candidate } from "../match";

/** Matcher.Search: ranked products for free text. shopId 0 = any shop. */
export function matchSearch(db: Db, text: string, shopId: number, limit: number, minScore: number): Candidate[] {
  const { norm, ftsMatch } = searchPlan(text);
  if (norm === "") return [];
  const rows = ftsMatch
    ? db.all<{ kind: string; ref_id: number; shop_id: number | null; text: string }>(
        "SELECT kind, ref_id, shop_id, text FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT 300", ftsMatch)
    : db.all<{ kind: string; ref_id: number; shop_id: number | null; text: string }>(
        "SELECT kind, ref_id, shop_id, text FROM search_fts LIMIT 2000");
  const hits: FtsHit[] = rows.map((r) => ({ kind: r.kind, refId: Number(r.ref_id), shopId: r.shop_id === null ? null : Number(r.shop_id), text: r.text }));
  const best = rankHits(norm, hits, shopId);
  if (best.size === 0) return [];
  const ids = [...best.keys()];
  const products: ProductRow[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    for (const p of db.all<{ id: number; name: string; en: string; brand: string }>(
      `SELECT id, name, COALESCE(name_en, '') AS en, COALESCE(brand, '') AS brand FROM products WHERE deleted_at IS NULL AND id IN (${chunk.map(() => "?").join(",")})`, ...chunk)) {
      products.push({ id: p.id, name: p.name, nameEn: p.en, brand: p.brand });
    }
  }
  return finishCandidates(best, products, limit, minScore);
}

/** Matcher.Suggest: up to 3 link suggestions for a receipt line. */
export const matchSuggest = (db: Db, shopId: number, rawText: string) => matchSearch(db, rawText, shopId, 3, SUGGEST_THRESHOLD);

/** What an automatic English name is stored as (Go: translate result, `OK()` then `Text`). */
export function autoEnglish(db: Db, name: string): { en: string; source: string } | null {
  const t = glossaryFor(db).translate(name);
  return resultOk(t) ? { en: t.text, source: "dictionary" } : null;
}

/** True when the glossary (built-in plus the household's words) knows every letter-word of w. */
export function glossaryKnows(db: Db | null, w: string): boolean {
  const r = db ? glossaryFor(db).translate(w) : translate(w);
  return r.words > 0 && r.known === r.words;
}
