import type { Db } from "../db";
import { ApiError } from "../http";
import { finishCandidates, rankHits, searchPlan, type FtsHit, type ProductRow } from "../match";

/** Go `shopping.ErrInvalid` wrapped with a message: 400 "invalid input". */
export const invalid = (msg: string) => new ApiError(400, "invalid input", `invalid input: ${msg}`);
/** Go `shopping.ErrConflict`: 409 "conflict". */
export const conflictErr = (msg: string) => new ApiError(409, "conflict", `conflict: ${msg}`);
/** Go `shopping.ErrGone`: 410. */
export const gone = () => new ApiError(410, "item was deleted", "this client_id's item has since been deleted");

export type Id = number;
export type Nullable<T> = T | null;

/** Go math.Round: halves away from zero. */
export const goRound = (x: number) => (x < 0 ? -Math.round(-x) : Math.round(x));

/** Run `fn` over chunks of at most `size` values (SQLite binds at most 100 parameters). */
export function chunks<T>(ids: T[], size = 90): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

export const qmarks = (n: number) => Array(n).fill("?").join(",");

export function uniq<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

/** Products a free text matches at `minScore` or better, best first (Go `Matcher.Search`). */
export function searchProducts(db: Db, text: string, shopId: number, limit: number, minScore: number) {
  const plan = searchPlan(text);
  if (plan.norm === "") return [];
  const hits = (
    plan.ftsMatch !== null
      ? db.all<{ kind: string; ref_id: number; shop_id: number | null; text: string }>(
          "SELECT kind, ref_id, shop_id, text FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT 300",
          plan.ftsMatch,
        )
      : db.all<{ kind: string; ref_id: number; shop_id: number | null; text: string }>(
          "SELECT kind, ref_id, shop_id, text FROM search_fts LIMIT 2000",
        )
  ).map((r): FtsHit => ({ kind: r.kind, refId: r.ref_id, shopId: r.shop_id, text: r.text }));
  const best = rankHits(plan.norm, hits, shopId);
  if (best.size === 0) return [];
  const ids = [...best.keys()];
  const products: ProductRow[] = [];
  for (const part of chunks(ids)) {
    for (const r of db.all<{ id: number; name: string; name_en: string; brand: string }>(
      `SELECT id, name, COALESCE(name_en, '') AS name_en, COALESCE(brand, '') AS brand FROM products WHERE deleted_at IS NULL AND id IN (${qmarks(part.length)})`,
      ...part,
    ))
      products.push({ id: r.id, name: r.name, nameEn: r.name_en, brand: r.brand });
  }
  return finishCandidates(best, products, limit, minScore);
}
