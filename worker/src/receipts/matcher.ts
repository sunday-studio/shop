// Scan-time product matching (Go: receipts/scanmatch.go). The pure ranking lives in ../match; the SQL stays here.
import type { Household } from "../household";
import { finishCandidates, normalise, rankHits, searchPlan, type Candidate, type FtsHit, type ProductRow } from "../match";
import { cleanLine } from "./cleanline";
import type { Glossary } from "../glossary/translate";
import type { ParsedLine } from "../receipt";

export const AUTO_LINK_SCORE = 0.92;
export const SUGGEST_FLOOR = 0.75;
export const MAX_SUGGESTED = 3;

export interface Suggestion { product_id: number; score: number }
export interface LineMatch {
  productId: number;
  source: "alias" | "score" | "";
  score: number;
  suggestions: Suggestion[];
  ran: boolean; // false for lines that are not products (suggestions stay NULL)
}
export const noMatch = (): LineMatch => ({ productId: 0, source: "", score: 0, suggestions: [], ran: false });

const round3 = (f: number) => Math.round(f * 1000) / 1000;

/** Ranked candidates for a text (Go: Matcher.Search). Reads only. */
export function searchProducts(h: Household, text: string, shopId: number, limit: number, minScore: number): Candidate[] {
  const { norm, ftsMatch } = searchPlan(text);
  if (norm === "") return [];
  const hits = (ftsMatch !== null
    ? h.db.all<{ kind: string; ref_id: number; shop_id: number | null; text: string }>(
        "SELECT kind, ref_id, shop_id, text FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT 300", ftsMatch)
    : h.db.all<{ kind: string; ref_id: number; shop_id: number | null; text: string }>("SELECT kind, ref_id, shop_id, text FROM search_fts LIMIT 2000"))
    .map((r): FtsHit => ({ kind: r.kind, refId: r.ref_id, shopId: r.shop_id, text: r.text }));
  const best = rankHits(norm, hits, shopId);
  if (best.size === 0) return [];
  const ids = [...best.keys()];
  const products: ProductRow[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    products.push(...h.db.all<{ id: number; name: string; name_en: string; brand: string }>(
      `SELECT id, name, COALESCE(name_en,'') AS name_en, COALESCE(brand,'') AS brand FROM products WHERE deleted_at IS NULL AND id IN (${chunk.map(() => "?").join(",")})`, ...chunk)
      .map((r) => ({ id: r.id, name: r.name, nameEn: r.name_en, brand: r.brand })));
  }
  return finishCandidates(best, products, limit, minScore);
}

/** Up to 3 live suggestions for a line text (Go: Products.Suggest). */
export function suggestProducts(h: Household, shopId: number, text: string): Candidate[] {
  return searchProducts(h, text, shopId, 3, SUGGEST_FLOOR);
}

const uniqNonEmpty = (a: string, b: string) => (a === "" ? [b] : b === "" || a === b ? [a] : [a, b]);

/**
 * exact alias or score >= 0.92 -> linked; 0.75..0.92 -> best 3 stored as suggestions. No product is created and no
 * alias is learned here. Reads only, so it runs outside the write transaction.
 */
export function matchLines(h: Household, shopId: number | null, lines: ParsedLine[], gloss: Glossary | null): LineMatch[] {
  return lines.map((l) => {
    const norm = normalise(l.rawText);
    if (l.kind !== "item" || norm === "") return noMatch();
    const c = cleanLine(l.rawText, gloss);
    if (c.skip || c.norm === "") return noMatch();
    const m: LineMatch = { productId: 0, source: "", score: 0, suggestions: [], ran: true };
    for (const n of uniqNonEmpty(c.norm, norm)) {
      const r = h.db.one<{ product_id: number }>(
        `SELECT a.product_id FROM product_aliases a JOIN products p ON p.id = a.product_id AND p.deleted_at IS NULL
         WHERE a.norm_text = ? AND (a.shop_id = ? OR a.shop_id IS NULL) ORDER BY a.shop_id IS NULL LIMIT 1`, n, shopId);
      if (r) { m.productId = r.product_id; m.source = "alias"; m.score = 1; break; }
    }
    if (m.productId === 0) {
      const cands = searchProducts(h, c.name, 0, 20, SUGGEST_FLOOR);
      if (cands.length > 0 && cands[0].score >= AUTO_LINK_SCORE) {
        m.productId = cands[0].productId; m.source = "score"; m.score = round3(cands[0].score);
      } else {
        for (const cd of cands) {
          if (m.suggestions.length === MAX_SUGGESTED) break;
          m.suggestions.push({ product_id: cd.productId, score: round3(cd.score) });
        }
      }
    }
    return m;
  });
}
