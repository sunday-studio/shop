/** The product catalogue: CRUD, nutrition, images, listing, barcode lookup, aliases and line linking (port of api/internal/products). */
import type { Household } from "../household";
import type { Env } from "../env";
import { now, ts, isUniqueViolation } from "../db";
import { ApiError, conflict, notFound } from "../http";
import { gloss, productStatus } from "../glossary/english";
import { matchSearch, normalise, score, autoEnglish } from "./deps";
import * as off from "./off";

// ---- errors (the Go sentinel errors and how writeErr maps them) ----
export const invalid = (msg: string) => new ApiError(400, "invalid input", msg);
export const pConflict = (msg: string) => conflict("conflict", msg);
export const badImage = (msg = "unsupported or corrupt image; use JPEG or PNG") => new ApiError(415, "unsupported media type", msg);

// ---- rows ----
export interface ProductRow {
  id: number; name: string; brand: string | null; category_id: number | null; barcode: string | null;
  net_quantity: number | null; net_unit: string | null; image_path: string | null; off_code: string | null;
  created_at: string; updated_at: string; deleted_at: string | null; name_en: string | null; name_en_source: string | null;
  created_via: string; needs_review: number; review_reason: string | null; suggested_merge_id: number | null;
  merged_into_id: number | null; category_source: string | null; deleted_barcode: string | null;
}
export interface NutritionRow {
  product_id: number; per: string; energy_kcal: number | null; fat: number | null; saturated_fat: number | null;
  carbs: number | null; sugars: number | null; fibre: number | null; protein: number | null; salt: number | null; source: string;
}
export interface LineRow {
  id: number; receipt_id: number; line_no: number; raw_text: string; norm_text: string; kind: string; qty: number; unit: string;
  unit_price_cents: number | null; line_total_cents: number; vat_code: string | null; parent_line_id: number | null;
  product_id: number | null; user_edited: number; match_source: string | null; match_score: number | null;
}

export const round3 = (f: number) => Math.floor(f * 1000 + 0.5) / 1000;

/** `env` and `ctx` are protected on the Durable Object base class; the porting notes expect them readable. */
export const hEnv = (h: Household) => (h as unknown as { env: Env }).env;
export const hCtx = (h: Household) => (h as unknown as { ctx: DurableObjectState }).ctx;

const hids = new WeakMap<Household, string>();
/** The household id for R2 keys. Learned from a request's caller, then kept in `settings` for alarm-time work. */
export function rememberHousehold(h: Household, id: string) {
  if (!id || hids.get(h) === id) return;
  hids.set(h, id);
  h.db.run("INSERT INTO settings (key, value, updated_at) VALUES ('household_id', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", id, now());
}
export function householdId(h: Household): string {
  let id = hids.get(h);
  if (!id) {
    id = h.db.one<{ value: string }>("SELECT value FROM settings WHERE key = 'household_id'")?.value ?? "unknown";
    hids.set(h, id);
  }
  return id;
}

export const inPlaceholders = (n: number) => Array(n).fill("?").join(",");
/** Run `fn` over ids in chunks that stay under the 100-bound-parameter limit. */
export function chunked<T>(ids: T[], fn: (chunk: T[]) => void, size = 90) {
  for (let i = 0; i < ids.length; i += size) fn(ids.slice(i, i + size));
}

// ---- input ----
export interface NutritionInput {
  per?: string; source?: string;
  energy_kcal?: number | null; fat?: number | null; saturated_fat?: number | null; carbs?: number | null;
  sugars?: number | null; fibre?: number | null; protein?: number | null; salt?: number | null;
}
export interface ProductInput {
  name: string; name_en?: string | null; name_en_source?: string | null; brand?: string | null; category_id?: number | null;
  barcode?: string | null; net_quantity?: number | null; net_unit?: string | null; openfoodfacts_code?: string | null;
  image_url?: string | null; nutrition?: NutritionInput | null;
}

const PRODUCT_KEYS = new Set(["name", "name_en", "name_en_source", "brand", "category_id", "barcode", "net_quantity", "net_unit", "openfoodfacts_code", "image_url", "nutrition"]);
const NUTRITION_KEYS = new Set(["per", "source", "energy_kcal", "fat", "saturated_fat", "carbs", "sugars", "fibre", "protein", "salt"]);

function checkKeys(o: Record<string, unknown>, allowed: Set<string>) {
  for (const k of Object.keys(o)) if (!allowed.has(k)) throw new ApiError(400, "bad request", `invalid JSON: unknown field "${k}"`);
}
function optStr(o: Record<string, unknown>, k: string): string | null | undefined {
  const v = o[k];
  if (v === undefined || v === null) return v as null | undefined;
  if (typeof v !== "string") throw new ApiError(400, "bad request", `invalid JSON: "${k}" must be a string`);
  return v;
}
function optNum(o: Record<string, unknown>, k: string): number | null | undefined {
  const v = o[k];
  if (v === undefined || v === null) return v as null | undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ApiError(400, "bad request", `invalid JSON: "${k}" must be a number`);
  return v;
}

export function parseNutrition(raw: unknown): NutritionInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ApiError(400, "bad request", "invalid JSON: nutrition must be an object");
  const o = raw as Record<string, unknown>;
  checkKeys(o, NUTRITION_KEYS);
  const out: NutritionInput = {};
  const per = optStr(o, "per"), source = optStr(o, "source");
  if (per !== undefined && per !== null) out.per = per;
  if (source !== undefined && source !== null) out.source = source === "openfoodfacts" ? "off" : "manual";
  for (const k of ["energy_kcal", "fat", "saturated_fat", "carbs", "sugars", "fibre", "protein", "salt"] as const) out[k] = optNum(o, k);
  return out;
}

/** Decode a product body the way Go's strict `decode` does: unknown fields and wrong types are 400. */
export function parseProductInput(b: Record<string, unknown>): ProductInput {
  checkKeys(b, PRODUCT_KEYS);
  const name = b.name;
  if (name !== undefined && typeof name !== "string") throw new ApiError(400, "bad request", `invalid JSON: "name" must be a string`);
  const out: ProductInput = { name: (name as string | undefined) ?? "" };
  out.name_en = optStr(b, "name_en");
  out.name_en_source = optStr(b, "name_en_source");
  out.brand = optStr(b, "brand");
  out.barcode = optStr(b, "barcode");
  out.net_unit = optStr(b, "net_unit");
  out.openfoodfacts_code = optStr(b, "openfoodfacts_code");
  out.image_url = optStr(b, "image_url");
  out.category_id = optNum(b, "category_id");
  out.net_quantity = optNum(b, "net_quantity");
  if (b.nutrition !== undefined && b.nutrition !== null) out.nutrition = parseNutrition(b.nutrition);
  return out;
}

interface Clean {
  name: string; brand: string | null; categoryId: number | null; barcode: string | null; netQuantity: number | null; netUnit: string | null;
  offCode: string | null; nameEn: string | null | undefined; nameEnSource: string; imageUrl: string | null; nutrition: Required<NutritionInput> | null;
}

function validateNutrition(n: NutritionInput): Required<NutritionInput> {
  const per = n.per || "100g";
  if (per !== "100g" && per !== "100ml") throw invalid("nutrition per must be 100g or 100ml");
  const source = n.source || "manual";
  if (source !== "manual" && source !== "off") throw invalid("nutrition source must be manual or off");
  const vals = [n.energy_kcal, n.fat, n.saturated_fat, n.carbs, n.sugars, n.fibre, n.protein, n.salt];
  if (vals.some((v) => v !== null && v !== undefined && v < 0)) throw invalid("nutrition values must be >= 0");
  return {
    per, source, energy_kcal: n.energy_kcal ?? null, fat: n.fat ?? null, saturated_fat: n.saturated_fat ?? null, carbs: n.carbs ?? null,
    sugars: n.sugars ?? null, fibre: n.fibre ?? null, protein: n.protein ?? null, salt: n.salt ?? null,
  };
}

function validate(h: Household, in_: ProductInput): Clean {
  const name = (in_.name ?? "").trim();
  if (!name) throw invalid("name is required");
  let barcode: string | null = null;
  if (in_.barcode != null) {
    const b = in_.barcode.trim();
    if (b !== "") {
      if (!off.validBarcode(b)) throw invalid("barcode must be 8 or 12-14 digits");
      barcode = b;
    }
  }
  const netUnit = in_.net_unit ?? null, netQuantity = in_.net_quantity ?? null;
  if (netUnit !== null && !["g", "ml", "pc"].includes(netUnit)) throw invalid("net_unit must be g, ml or pc");
  if ((netQuantity === null) !== (netUnit === null)) throw invalid("net_quantity and net_unit go together");
  if (netQuantity !== null && netQuantity <= 0) throw invalid("net_quantity must be positive");
  const categoryId = in_.category_id ?? null;
  if (categoryId !== null && !h.db.one("SELECT 1 FROM categories WHERE id = ? AND deleted_at IS NULL", categoryId)) throw invalid(`category ${categoryId} does not exist`);
  const src = in_.name_en_source ?? "";
  if (src !== "" && src !== "manual" && src !== "openfoodfacts") throw invalid("name_en_source must be manual or openfoodfacts");
  if (in_.image_url != null && !off.allowedImageURL(in_.image_url)) throw invalid("image_url must be an https Open Food Facts image");
  return {
    name, brand: in_.brand ?? null, categoryId, barcode, netQuantity, netUnit, offCode: in_.openfoodfacts_code ?? null,
    nameEn: in_.name_en, nameEnSource: src, imageUrl: in_.image_url ?? null,
    nutrition: in_.nutrition ? validateNutrition(in_.nutrition) : null,
  };
}

/** Decide the stored English name (Go: Service.englishName). `cur` is the stored product on update. */
function englishName(h: Household, c: Clean, cur: ProductRow | null): { en: string | null; source: string | null } {
  if (c.nameEn !== undefined && c.nameEn !== null) {
    const v = c.nameEn.trim();
    if (v !== "") return { en: v, source: c.nameEnSource || "manual" };
  } else if (cur && cur.name_en_source && cur.name_en_source !== "dictionary") {
    return { en: cur.name_en, source: cur.name_en_source }; // keep what the user or Open Food Facts gave
  }
  const t = autoEnglish(h.db, c.name);
  return t ? { en: t.en, source: t.source } : { en: null, source: null };
}

function upsertNutrition(h: Household, id: number, n: Required<NutritionInput>) {
  h.db.run(
    `INSERT INTO nutrition (product_id, per, energy_kcal, fat, saturated_fat, carbs, sugars, fibre, protein, salt, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (product_id) DO UPDATE SET
       per = excluded.per, energy_kcal = excluded.energy_kcal, fat = excluded.fat,
       saturated_fat = excluded.saturated_fat, carbs = excluded.carbs, sugars = excluded.sugars,
       fibre = excluded.fibre, protein = excluded.protein, salt = excluded.salt, source = excluded.source`,
    id, n.per, n.energy_kcal, n.fat, n.saturated_fat, n.carbs, n.sugars, n.fibre, n.protein, n.salt, n.source,
  );
}

export const getProductRow = (h: Household, id: number) => h.db.one<ProductRow>("SELECT * FROM products WHERE id = ? AND deleted_at IS NULL", id);
export const getProductAny = (h: Household, id: number) => h.db.one<ProductRow>("SELECT * FROM products WHERE id = ?", id);
export const getNutrition = (h: Household, id: number) => h.db.one<NutritionRow>("SELECT * FROM nutrition WHERE product_id = ?", id);

export function getProduct(h: Household, id: number): { p: ProductRow; n: NutritionRow | null } {
  const p = getProductRow(h, id);
  if (!p) throw notFound();
  return { p, n: getNutrition(h, id) };
}

export async function createProduct(h: Household, in_: ProductInput) {
  const c = validate(h, in_);
  let id: number;
  try {
    id = h.db.tx(() => {
      const t = now();
      const en = englishName(h, c, null);
      const pid = h.db.insert(
        `INSERT INTO products (name, name_en, name_en_source, brand, category_id, barcode, net_quantity, net_unit, off_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        c.name, en.en, en.source, c.brand, c.categoryId, c.barcode, c.netQuantity, c.netUnit, c.offCode, t, t,
      );
      if (c.nutrition) upsertNutrition(h, pid, c.nutrition);
      return pid;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw pConflict(`a product with barcode ${c.barcode} exists`);
    throw e;
  }
  if (c.imageUrl) {
    // Best effort: the product is useful without its photo.
    try { await setImage(h, id, await off.fetchImage(c.imageUrl)); } catch (e) { console.warn("off image", id, String(e)); }
  }
  return getProduct(h, id);
}

export function updateProduct(h: Household, id: number, in_: ProductInput) {
  const cur = getProduct(h, id).p;
  const c = validate(h, in_);
  const en = englishName(h, c, cur);
  try {
    h.db.tx(() => {
      h.db.run(
        `UPDATE products SET name = ?, name_en = ?, name_en_source = ?, brand = ?, category_id = ?, barcode = ?, net_quantity = ?, net_unit = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
        c.name, en.en, en.source, c.brand, c.categoryId, c.barcode, c.netQuantity, c.netUnit, now(), id,
      );
      if (c.nutrition) upsertNutrition(h, id, c.nutrition);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw pConflict("barcode already used by another product");
    throw e;
  }
  return getProduct(h, id);
}

/** Soft delete; frees the barcode so the product can be re-created from a scan. */
export function deleteProduct(h: Household, id: number) {
  const t = now();
  const r = h.db.run("UPDATE products SET deleted_at = ?, deleted_barcode = barcode, barcode = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NULL", t, t, id);
  if (r.rowsWritten === 0) throw notFound();
}

export const RESTORE_WINDOW_MS = 30 * 24 * 3600 * 1000;

/** Undo a manual delete within 30 days. The barcode returns only if nobody took it since. */
export function restoreProduct(h: Household, id: number) {
  const p = getProductAny(h, id);
  if (!p) throw notFound();
  if (!p.deleted_at) throw pConflict("the product is not deleted");
  if (p.merged_into_id !== null) throw pConflict("the product was merged into another one; undo the merge instead");
  const r = h.db.run(
    `UPDATE products SET deleted_at = NULL,
       barcode = CASE WHEN deleted_barcode IS NOT NULL AND NOT EXISTS (SELECT 1 FROM products o WHERE o.barcode = products.deleted_barcode AND o.deleted_at IS NULL) THEN deleted_barcode ELSE NULL END,
       deleted_barcode = NULL, updated_at = ?
     WHERE products.id = ? AND products.deleted_at IS NOT NULL AND products.merged_into_id IS NULL AND products.deleted_at >= ?`,
    now(), id, ts(new Date(Date.now() - RESTORE_WINDOW_MS)),
  );
  if (r.rowsWritten === 0) throw pConflict("deleted more than 30 days ago");
  return getProduct(h, id);
}

export function setNutrition(h: Household, id: number, n: NutritionInput | null) {
  getProduct(h, id);
  if (n === null) h.db.run("DELETE FROM nutrition WHERE product_id = ?", id);
  else upsertNutrition(h, id, validateNutrition(n));
  return getProduct(h, id);
}

// ---- images ----
export const MAX_UPLOAD = 20 << 20;
const MAX_DECODE_PIXELS = 40_000_000;

/** Which format the bytes are, and for a PNG its declared size (so absurd dimensions are refused up front). */
function sniffImage(d: Uint8Array): { ext: "jpg" | "png"; type: string } {
  if (d.length > 12 && d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff) return { ext: "jpg", type: "image/jpeg" };
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (d.length > 24 && png.every((b, i) => d[i] === b)) {
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const w = v.getUint32(16), hgt = v.getUint32(20);
    if (w > 0 && hgt > 0 && w * hgt <= MAX_DECODE_PIXELS) return { ext: "png", type: "image/png" };
  }
  throw badImage();
}

async function sha256Hex(d: Uint8Array): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", d);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Store a product picture in R2, content-addressed under h/<household>/products/<xx>/<sha256>.<ext>.
 * The Go service re-encoded every picture as a JPEG of at most 1024 px; the Worker has no image codec, so the
 * validated bytes are stored as they came (JPEG or PNG).
 */
export async function setImage(h: Household, id: number, data: Uint8Array) {
  const cur = getProduct(h, id).p;
  if (data.length === 0 || data.length > MAX_UPLOAD) throw badImage();
  const kind = sniffImage(data);
  const sum = await sha256Hex(data);
  const key = `h/${householdId(h)}/products/${sum.slice(0, 2)}/${sum}.${kind.ext}`;
  if (!(await hEnv(h).IMAGES.head(key))) await hEnv(h).IMAGES.put(key, data, { httpMetadata: { contentType: kind.type } });
  h.db.run("UPDATE products SET image_path = ?, updated_at = ? WHERE id = ?", key, now(), id);
  if (cur.image_path && cur.image_path !== key) {
    // Content-addressed, so two products can share it (same OFF photo, a merge): delete only when nobody else points at it.
    const n = h.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM products WHERE image_path = ? AND id != ?", cur.image_path, id)!.n;
    if (n === 0) await hEnv(h).IMAGES.delete(cur.image_path);
  }
  return getProduct(h, id);
}

/** Changes exactly when the picture does (the stored key is named after the SHA-256 of its bytes). */
export function imageVersion(p: { image_path: string | null }): string {
  if (!p.image_path) return "";
  const base = p.image_path.slice(p.image_path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(0, dot) : base).slice(0, 16);
}

// ---- listing ----
export interface Searched { p: ProductRow; score: number }

export function listProducts(h: Household, query: string, categoryId: number | null, limit: number, offset: number, sortBy: string): Searched[] {
  if (query.trim() === "") {
    const order = sortBy || "name";
    const cat = categoryId;
    let sql: string;
    switch (order) {
      case "recent":
        sql = `SELECT p.* FROM products p LEFT JOIN (
                 SELECT l.product_id AS pid, MAX(COALESCE(r.purchased_at, r.created_at)) AS last_at
                 FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
                 WHERE l.kind = 'item' AND l.product_id IS NOT NULL AND r.status IN ('ok', 'needs_review') GROUP BY l.product_id
               ) b ON b.pid = p.id
               WHERE p.deleted_at IS NULL AND (? IS NULL OR p.category_id = ?)
               ORDER BY b.last_at IS NULL, b.last_at DESC, p.name LIMIT ? OFFSET ?`;
        break;
      case "purchases":
        sql = `SELECT p.* FROM products p LEFT JOIN (
                 SELECT l.product_id AS pid, COUNT(DISTINCT r.id) AS n
                 FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
                 WHERE l.kind = 'item' AND l.product_id IS NOT NULL AND r.status IN ('ok', 'needs_review') GROUP BY l.product_id
               ) b ON b.pid = p.id
               WHERE p.deleted_at IS NULL AND (? IS NULL OR p.category_id = ?)
               ORDER BY b.n IS NULL, b.n DESC, p.name LIMIT ? OFFSET ?`;
        break;
      case "name":
        sql = `SELECT * FROM products WHERE deleted_at IS NULL AND (? IS NULL OR category_id = ?) ORDER BY name LIMIT ? OFFSET ?`;
        break;
      default:
        throw invalid("sort must be name, recent or purchases");
    }
    return h.db.all<ProductRow>(sql, cat, cat, limit, offset).map((p) => ({ p, score: 1 }));
  }

  const cands = matchSearch(h.db, query, 0, 0, 0.5);
  if (cands.length === 0) return [];
  const byId = new Map<number, ProductRow>();
  chunked(cands.map((c) => c.productId), (ids) => {
    for (const p of h.db.all<ProductRow>(`SELECT * FROM products WHERE deleted_at IS NULL AND id IN (${inPlaceholders(ids.length)})`, ...ids)) byId.set(p.id, p);
  });
  let out: Searched[] = [];
  for (const c of cands) {
    const p = byId.get(c.productId);
    if (!p || (categoryId !== null && p.category_id !== categoryId)) continue;
    out.push({ p, score: c.score });
  }
  if (offset >= out.length) return [];
  out = out.slice(offset);
  return limit > 0 && out.length > limit ? out.slice(0, limit) : out;
}

/** Purchases and last purchase for many products (the `purchases` / `last_bought_at` of a listing). */
export function purchaseSummaries(h: Household, ids: number[]): Map<number, { purchases: number; last: string | null }> {
  const out = new Map<number, { purchases: number; last: string | null }>();
  chunked(ids, (chunk) => {
    for (const r of h.db.all<{ pid: number; purchases: number; last_at: string }>(
      `SELECT l.product_id AS pid, CAST(COUNT(DISTINCT r.id) AS INTEGER) AS purchases, CAST(MAX(COALESCE(r.purchased_at, r.created_at)) AS TEXT) AS last_at
       FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
       WHERE l.kind = 'item' AND r.status IN ('ok', 'needs_review') AND l.product_id IN (${inPlaceholders(chunk.length)})
       GROUP BY l.product_id`, ...chunk)) out.set(r.pid, { purchases: r.purchases, last: r.last_at });
  });
  return out;
}

// ---- barcode ----
export async function barcodeLookup(h: Household, code: string): Promise<{ local?: { p: ProductRow; n: NutritionRow | null }; prefill?: off.OffProduct }> {
  if (!off.validBarcode(code)) throw invalid("barcode must be 8 or 12-14 digits");
  const p = h.db.one<ProductRow>("SELECT * FROM products WHERE barcode = ? AND deleted_at IS NULL", code);
  if (p) return { local: getProduct(h, p.id) };
  try {
    return { prefill: await off.lookup(code) };
  } catch (e) {
    if (e instanceof off.OffNotFound) throw notFound();
    throw e;
  }
}

// ---- aliases ----
export interface AliasRow { id: number; shop_id: number | null; norm_text: string; product_id: number; created_at: string }

export function listAliases(h: Household, productId: number) {
  getProduct(h, productId);
  return h.db.all<AliasRow & { shop_name: string | null }>(
    `SELECT a.*, s.name AS shop_name FROM product_aliases a LEFT JOIN shops s ON s.id = a.shop_id
     WHERE a.product_id = ? ORDER BY a.created_at DESC`, productId);
}

export function deleteAlias(h: Household, id: number) {
  if (h.db.run("DELETE FROM product_aliases WHERE id = ?", id).rowsWritten === 0) throw notFound();
}

/** shop_id NULL is not covered by UNIQUE(shop_id, norm_text), so global aliases are deduplicated by hand. */
export function upsertAlias(h: Household, shopId: number | null, norm: string, productId: number, at: string) {
  if (shopId !== null) {
    h.db.run(
      `INSERT INTO product_aliases (shop_id, norm_text, product_id, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (shop_id, norm_text) DO UPDATE SET product_id = excluded.product_id`, shopId, norm, productId, at);
    return;
  }
  if (h.db.one("SELECT 1 FROM product_aliases WHERE shop_id IS NULL AND norm_text = ?", norm)) return;
  h.db.run("INSERT INTO product_aliases (shop_id, norm_text, product_id, created_at) VALUES (NULL, ?, ?, ?)", norm, productId, at);
}

// ---- line output (Go toLine) ----
export function lineOut(h: Household, l: LineRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: l.id, receipt_id: l.receipt_id, line_no: l.line_no, raw_text: l.raw_text, kind: l.kind, qty: l.qty, unit: l.unit,
    line_total_cents: l.line_total_cents, user_edited: l.user_edited !== 0,
  };
  if (l.unit_price_cents !== null) out.unit_price_cents = l.unit_price_cents;
  if (l.vat_code !== null) out.vat_code = l.vat_code;
  if (l.parent_line_id !== null) out.parent_line_id = l.parent_line_id;
  if (l.product_id !== null) {
    out.product_id = l.product_id;
    out.matched_by = l.match_source ?? "user";
    if (l.match_source && l.match_score !== null) out.match_score = l.match_score;
  }
  if (l.kind === "item") {
    const g = gloss(h.db, l.raw_text);
    if (g.text_en !== null) out.text_en = g.text_en;
    out.text_en_status = g.status;
    out.text_en_unknown = g.unknown;
  }
  return out;
}

// ---- linking and unmatched lines ----
export function linkLine(h: Household, lineId: number, productId: number | null, remember: boolean) {
  const line = h.db.one<LineRow>("SELECT * FROM receipt_lines WHERE id = ?", lineId);
  if (!line) throw notFound();
  if (productId !== null && !getProductRow(h, productId)) throw invalid(`product ${productId} does not exist`);
  const rec = h.db.one<{ shop_id: number | null }>("SELECT shop_id FROM receipts WHERE id = ?", line.receipt_id);
  if (!rec) throw notFound();
  return h.db.tx(() => {
    h.db.run("UPDATE receipt_lines SET product_id = ? WHERE id = ?", productId, lineId);
    const res = { line: h.db.one<LineRow>("SELECT * FROM receipt_lines WHERE id = ?", lineId)!, alsoLinked: 0, aliasCreated: false };
    // No shop yet (unassigned receipt): nothing to scope an alias to, so only this line is linked.
    if (productId === null || !remember || line.norm_text === "" || rec.shop_id === null) return res;
    upsertAlias(h, rec.shop_id, line.norm_text, productId, now());
    res.aliasCreated = true;
    h.db.run(
      `UPDATE receipt_lines SET product_id = ?
       WHERE product_id IS NULL AND kind = 'item' AND norm_text = ? AND receipt_id IN (SELECT id FROM receipts WHERE shop_id = ?)`,
      productId, line.norm_text, rec.shop_id);
    res.alsoLinked = h.db.one<{ n: number }>("SELECT changes() AS n")!.n; // rowsWritten would count index and trigger writes too
    return res;
  });
}

export interface UnmatchedRow extends LineRow { shop_id: number | null; purchased_at: string | null; shop_name: string }
export interface Unmatched extends UnmatchedRow { score: number }

export function recentUnmatched(h: Household, since: string): UnmatchedRow[] {
  return h.db.all<UnmatchedRow>(
    `SELECT l.*, r.shop_id, r.purchased_at, CAST(COALESCE(s.name, 'Unassigned') AS TEXT) AS shop_name
     FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id LEFT JOIN shops s ON s.id = r.shop_id
     WHERE l.product_id IS NULL AND l.kind = 'item' AND COALESCE(r.purchased_at, r.created_at) >= ?
     ORDER BY COALESCE(r.purchased_at, r.created_at) DESC, l.line_no LIMIT 500`, since);
}

export function unmatchedLinesFor(h: Household, productId: number, days: number): Unmatched[] {
  const { p } = getProduct(h, productId);
  const since = ts(new Date(Date.now() - days * 86400000));
  const name = normalise((p.name + " " + (p.brand ?? "")));
  const nameOnly = normalise(p.name);
  const nameEN = normalise(p.name_en ?? "");
  const rows = recentUnmatched(h, since).map((r) => ({ ...r, score: Math.max(score(r.norm_text, name), score(r.norm_text, nameOnly), score(r.norm_text, nameEN)) }));
  return rows.sort((a, b) => b.score - a.score); // stable
}

export function unmatchedOut(h: Household, u: Unmatched): Record<string, unknown> {
  const out: Record<string, unknown> = { line: lineOut(h, u), shop_name: u.shop_name, score: round3(u.score) };
  if (u.shop_id !== null) out.shop_id = u.shop_id;
  if (u.purchased_at !== null) out.purchased_at = u.purchased_at;
  return out;
}

// ---- JSON mapping ----
export function nutritionOut(n: NutritionRow): Record<string, unknown> {
  const out: Record<string, unknown> = { per: n.per, source: n.source === "off" ? "openfoodfacts" : "manual" };
  for (const k of ["energy_kcal", "fat", "saturated_fat", "carbs", "sugars", "fibre", "protein", "salt"] as const) if (n[k] !== null) out[k] = n[k];
  return out;
}

export function productOut(h: Household, p: ProductRow, n: NutritionRow | null = null): Record<string, unknown> {
  const out: Record<string, unknown> = { id: p.id, name: p.name, has_image: p.image_path !== null, created_at: p.created_at, updated_at: p.updated_at };
  const set = (k: string, v: unknown) => { if (v !== null && v !== undefined) out[k] = v; };
  set("name_en", p.name_en); set("brand", p.brand); set("category_id", p.category_id); set("barcode", p.barcode);
  set("net_quantity", p.net_quantity); set("openfoodfacts_code", p.off_code);
  out.created_via = p.created_via;
  out.needs_review = p.needs_review !== 0;
  set("review_reason", p.review_reason);
  set("category_source", p.category_source);
  const v = imageVersion(p);
  if (v) { out.image_url = `/v1/products/${p.id}/image?v=${v}`; out.image_version = v; }
  set("net_unit", p.net_unit);
  set("name_en_source", p.name_en_source);
  const st = productStatus(h.db, p);
  out.name_en_status = st.status;
  out.name_en_unknown = st.unknown;
  if (n) out.nutrition = nutritionOut(n);
  return out;
}

/** Adds purchases and last purchase to listed products (cheapest shop: left to the stats port). */
export function withSummaries(h: Household, outs: Record<string, unknown>[]) {
  if (outs.length === 0) return;
  const sums = purchaseSummaries(h, outs.map((o) => o.id as number));
  for (const o of outs) {
    const s = sums.get(o.id as number);
    o.purchases = s?.purchases ?? 0;
    if (s?.last) o.last_bought_at = s.last;
  }
}

export function toPrefill(p: off.OffProduct): Record<string, unknown> {
  const out: Record<string, unknown> = { code: p.code, name: p.name };
  if (p.brand) out.brand = p.brand;
  if (p.name_en) out.name_en = p.name_en;
  if (p.net_quantity !== undefined) out.net_quantity = p.net_quantity;
  if (p.net_unit) out.net_unit = p.net_unit;
  if (p.image_url) out.image_url = p.image_url;
  if (p.nutrition) out.nutrition = { ...p.nutrition, source: "openfoodfacts" };
  return out;
}
