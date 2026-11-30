/** Port of api/internal/search + httpapi/search.go: products, learned aliases and receipts in one call. */
import type { Db } from "../db";
import { normalise } from "../match";
import { matchSearch, searchAliases, type AliasHit } from "./match";
import { productSummaries } from "../stats/stats";

type Row = Record<string, any>;

const MAX_MATCHED_LINES = 3;
const round3 = (f: number) => Math.floor(f * 1000 + 0.5) / 1000;
const chunk = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));

function likePattern(s: string) {
  return "%" + s.replace(/[\\%_]/g, (m) => "\\" + m) + "%";
}

/** Same JSON as the Go `toProduct(p, nil)` (without English gloss detail, which belongs to the glossary port). */
function toProduct(p: Row, score: number) {
  const out: Record<string, unknown> = {
    id: p.id, name: p.name, has_image: p.image_path != null, created_at: p.created_at, updated_at: p.updated_at,
    created_via: p.created_via, needs_review: p.needs_review !== 0,
  };
  const set = (k: string, v: unknown) => { if (v != null) out[k] = v; };
  set("name_en", p.name_en); set("brand", p.brand); set("category_id", p.category_id); set("barcode", p.barcode);
  set("net_quantity", p.net_quantity); set("openfoodfacts_code", p.off_code); set("review_reason", p.review_reason);
  set("category_source", p.category_source); set("net_unit", p.net_unit); set("name_en_source", p.name_en_source);
  if (p.image_path != null) {
    const base = String(p.image_path).split("/").pop()!;
    const dot = base.lastIndexOf(".");
    const v = (dot > 0 ? base.slice(0, dot) : base).slice(0, 16);
    out.image_url = `/v1/products/${p.id}/image?v=${v}`;
    out.image_version = v;
  }
  out.score = score;
  return out;
}

function toReceipt(r: Row) {
  let reasons: unknown = [];
  try { if (r.review_reasons) reasons = JSON.parse(r.review_reasons); } catch { /* keep [] */ }
  const out: Record<string, unknown> = { id: r.id, status: r.status, review_reasons: reasons, created_at: r.created_at, updated_at: r.updated_at };
  for (const k of ["shop_id", "photo_taken_at", "purchased_at", "total_cents", "parsed_sum_cents", "payment_method", "ocr_engine", "ocr_ms", "confirmed_at", "parser_version"])
    if (r[k] != null) out[k] = r[k];
  return out;
}

function receiptHits(db: Db, q: string, productIds: number[], limit: number) {
  const norm = normalise(q);
  if (norm === "" && productIds.length === 0) return [];
  let cond = "l.norm_text LIKE ? ESCAPE '\\'";
  const args: unknown[] = [likePattern(norm)];
  if (norm === "") { cond = "0"; args.length = 0; }
  if (productIds.length > 0) {
    cond = `(${cond} OR l.product_id IN (${productIds.map(() => "?").join(",")}))`;
    args.push(...productIds);
  }
  const rows = db.all<{ receipt_id: number; raw_text: string }>(
    `SELECT l.receipt_id, l.raw_text FROM receipt_lines l
     WHERE l.kind = 'item' AND ${cond}
     ORDER BY l.receipt_id DESC, l.line_no LIMIT 2000`, ...args);
  const order: number[] = [];
  const lines = new Map<number, string[]>();
  for (const r of rows) {
    if (!lines.has(r.receipt_id)) {
      if (order.length === limit) continue;
      order.push(r.receipt_id);
      lines.set(r.receipt_id, []);
    }
    const ls = lines.get(r.receipt_id)!;
    if (ls.length < MAX_MATCHED_LINES) ls.push(r.raw_text);
  }
  return order.map((id) => ({
    receipt: toReceipt(db.one<Row>("SELECT * FROM receipts WHERE id = ?", id)!),
    matched_lines: lines.get(id)!,
  }));
}

export function search(db: Db, q: string, limit: number) {
  q = q.trim();
  // Products: fuzzy-ranked above 0.5.
  const cands = matchSearch(db, q, 0, 0, 0.5);
  const byId = new Map<number, Row>();
  for (const ids of chunk(cands.map((c) => c.productId), 90))
    for (const p of db.all<Row>(`SELECT * FROM products WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids)) byId.set(p.id, p);
  const found = cands.filter((c) => byId.has(c.productId)).slice(0, limit);
  const sums = productSummaries(db, found.map((c) => c.productId));
  const products = found.map((c) => {
    const out = toProduct(byId.get(c.productId)!, round3(c.score));
    const sm = sums.get(c.productId);
    out.purchases = sm?.purchases ?? 0;
    if (sm?.lastBoughtAt) out.last_bought_at = sm.lastBoughtAt;
    if (sm?.cheapest) out.cheapest = sm.cheapest;
    return out;
  });
  const aliases = searchAliases(db, q, limit, 0.6).map((a: AliasHit) => {
    const o: Record<string, unknown> = { text: a.text, product_id: a.productId, product_name: a.productName };
    if (a.shopId != null) o.shop_id = a.shopId;
    if (a.shopName) o.shop_name = a.shopName;
    o.score = round3(a.score);
    return o;
  });
  return { products, aliases, receipts: receiptHits(db, q, found.map((c) => c.productId), limit) };
}
