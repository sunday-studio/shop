import { uploadGuard } from "../gateway/limits";
import type { Context, Hono } from "hono";
import type { Household, HEnv } from "../household";
import { now, ts } from "../db";
import { hEnv } from "../jobs";
import { ApiError, bad, notFound, pathId } from "../http";
import type { OcrResult } from "../receipt";
import { resultOk, resultStatus, type Glossary } from "../glossary/translate";
import { possibleDuplicate, possibleDuplicates, dismissDuplicate, undismissDuplicate, type Duplicate } from "../receipts/dupes";
import { cleanLine } from "../receipts/cleanline";
import { receiptHooks } from "../receipts/hooks";
import { suggestProducts } from "../receipts/matcher";
import * as svc from "../receipts/service";
import { type LineRow, type ReceiptRow, MAX_UPLOAD } from "../receipts/service";
import * as sug from "../receipts/shopsuggest";
import { localMidnight } from "../receipts/text";

// ---- JSON shapes (Go: toReceipt / toLine / toPossibleDuplicate / toShopSuggestion) ----

function toReceipt(r: ReceiptRow, extra: { line_count?: number; unlinked_count?: number } = {}): Record<string, unknown> {
  let reasons: unknown = [];
  if (r.review_reasons) { try { reasons = JSON.parse(r.review_reasons) ?? []; } catch { /* keep [] */ } }
  const out: Record<string, unknown> = { id: r.id, status: r.status, review_reasons: reasons, created_at: r.created_at, updated_at: r.updated_at };
  const opt: [string, unknown][] = [
    ["shop_id", r.shop_id], ["photo_taken_at", r.photo_taken_at], ["purchased_at", r.purchased_at], ["total_cents", r.total_cents],
    ["parsed_sum_cents", r.parsed_sum_cents], ["payment_method", r.payment_method], ["ocr_engine", r.ocr_engine], ["ocr_ms", r.ocr_ms],
    ["confirmed_at", r.confirmed_at], ["parser_version", r.parser_version],
  ];
  for (const [k, v] of opt) if (v !== null && v !== undefined) out[k] = v;
  Object.assign(out, extra);
  return out;
}

function toLine(l: LineRow, gloss: Glossary | null): Record<string, unknown> {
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
    if (l.match_score !== null) out.match_score = l.match_score;
  }
  if (l.kind === "item" && gloss) {
    const r = gloss.translate(l.raw_text);
    if (resultOk(r)) { out.text_en = r.text; out.text_en_unknown = r.complete ? [] : r.unknown; }
    else out.text_en_unknown = r.unknownInput;
    out.text_en_status = resultStatus(r);
  }
  return out;
}

function toDuplicate(h: Household, d: Duplicate | null | undefined): Record<string, unknown> | undefined {
  if (!d) return undefined;
  const out: Record<string, unknown> = {
    receipt_id: d.receiptId, purchased_at: d.purchasedAt, total_cents: d.totalCents, match: d.match,
    shared_lines: d.sharedLines, item_count: d.itemLines, other_item_count: d.otherItemLines, time_matches: d.timeMatches,
  };
  if (d.shopId !== null) {
    const sh = h.db.one<{ id: number; name: string; chain: string | null }>("SELECT id, name, chain FROM shops WHERE id = ? AND deleted_at IS NULL", d.shopId);
    if (sh) { out.shop = sh.chain ? { id: sh.id, name: sh.name, chain: sh.chain } : { id: sh.id, name: sh.name }; out.shop_name = sh.name; }
  }
  return out;
}

function toShopSuggestion(s: sug.Suggestion | null): Record<string, unknown> | null {
  if (!s) return null;
  const out: Record<string, unknown> = { kind: s.kind, name: s.name, key: s.key, confidence: s.conf, evidence: s.evidence ?? [], waiting_receipt_ids: s.waiting ?? [] };
  if (s.shopId !== null) out.shop_id = s.shopId;
  if (s.chain) out.chain = s.chain;
  if (s.branch) out.branch = s.branch;
  if (s.domain) out.domain = s.domain;
  return out;
}

function shopJson(r: sug.ShopRow) {
  const out: Record<string, unknown> = { id: r.id, name: r.name, created_at: r.created_at, updated_at: r.updated_at };
  for (const k of ["chain", "branch", "address", "city", "notes", "domain"] as const) if (r[k] !== null) out[k] = r[k];
  return out;
}

const round3 = (f: number) => Math.round(f * 1000) / 1000;

/** The single-receipt payload: lines with product names and link suggestions, shop suggestion, duplicate. */
function receiptOut(h: Household, id: number): Record<string, unknown> {
  const rec = svc.getReceipt(h, id);
  const lines = svc.listLines(h, id);
  const gloss = svc.loadGlossary(h);
  const items = lines.filter((l) => l.kind === "item");
  const out = toReceipt(rec, { line_count: items.length, unlinked_count: items.filter((l) => l.product_id === null).length });
  const s = toShopSuggestion(sug.suggest(h, id));
  if (s) out.shop_suggestion = s;
  const dup = toDuplicate(h, possibleDuplicate(h, id));
  if (dup) out.possible_duplicate_of = dup;

  const pids = [...new Set([...lines.map((l) => l.product_id), ...lines.flatMap((l) => storedSuggestions(l)?.map((x) => x.product_id) ?? [])].filter((x): x is number => x !== null))];
  const products = new Map<number, { id: number; name: string; name_en: string | null; brand: string | null; category_id: number | null }>();
  for (let i = 0; i < pids.length; i += 90) {
    const chunk = pids.slice(i, i + 90);
    for (const p of h.db.all<{ id: number; name: string; name_en: string | null; brand: string | null; category_id: number | null }>(
      `SELECT id, name, name_en, brand, category_id FROM products WHERE deleted_at IS NULL AND id IN (${chunk.map(() => "?").join(",")})`, ...chunk)) products.set(p.id, p);
  }
  out.lines = lines.map((l) => {
    const o = toLine(l, gloss);
    if (l.product_id !== null) {
      const p = products.get(l.product_id);
      if (p) {
        o.product_name = p.name;
        if (p.name_en !== null) o.product_name_en = p.name_en;
        if (p.category_id !== null) o.category_id = p.category_id;
      }
    } else if (l.kind === "item") o.suggestions = lineSuggestions(h, rec.shop_id ?? 0, l, products);
    return o;
  });
  return out;
}

function storedSuggestions(l: LineRow): { product_id: number; score: number }[] | null {
  if (l.suggestions === null) return null;
  try { const v = JSON.parse(l.suggestions); return Array.isArray(v) ? v : null; } catch { return null; }
}

/** Stored scan-time suggestions with the products' current names; lines the scan never looked at are matched now. */
function lineSuggestions(h: Household, shopId: number, l: LineRow, products: Map<number, { id: number; name: string; name_en: string | null; brand: string | null }>) {
  const stored = storedSuggestions(l);
  if (stored === null) {
    return suggestProducts(h, shopId, l.raw_text).map((c) => {
      const m: Record<string, unknown> = { product_id: c.productId, name: c.name, score: round3(c.score) };
      if (c.nameEn) m.name_en = c.nameEn;
      if (c.brand) m.brand = c.brand;
      return m;
    });
  }
  const out: Record<string, unknown>[] = [];
  for (const c of stored) {
    const p = products.get(c.product_id);
    if (!p) continue;
    const m: Record<string, unknown> = { product_id: p.id, name: p.name, score: c.score };
    if (p.name_en !== null) m.name_en = p.name_en;
    if (p.brand !== null) m.brand = p.brand;
    out.push(m);
  }
  return out;
}

// ---- request parsing ----

function rfc3339(v: string, field: string): string {
  const d = new Date(v);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v) || Number.isNaN(d.getTime())) throw bad(`${field} must be RFC3339`);
  return ts(d);
}

function localDate(v: string | undefined, addDays: number): string | undefined {
  if (!v) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw bad(`invalid date "${v}", want YYYY-MM-DD`);
  return ts(localMidnight(v, addDays));
}

async function optionalJson(c: Context): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (text.trim() === "") return {};
  try {
    const v = JSON.parse(text);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch { throw bad("invalid JSON body"); }
}

const only = (b: Record<string, unknown>, allowed: string[]) => {
  for (const k of Object.keys(b)) if (!allowed.includes(k)) throw bad(`unknown field "${k}"`);
};
const intField = (v: unknown, name: string): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) throw bad(`${name} must be an integer`);
  return v;
};

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  try {
    const v = await c.req.json();
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch { throw bad("body must be a JSON object"); }
}

const LINE_FIELDS = ["raw_text", "kind", "qty", "unit", "unit_price_cents", "line_total_cents", "vat_code", "parent_line_id"];
function lineInput(b: Record<string, unknown>): svc.LineInput {
  only(b, LINE_FIELDS);
  if (typeof b.raw_text !== "string") throw bad("raw_text is required");
  if (b.kind !== undefined && typeof b.kind !== "string") throw bad("kind must be a string");
  if (b.qty !== undefined && b.qty !== null && typeof b.qty !== "number") throw bad("qty must be a number");
  if (b.unit !== undefined && b.unit !== null && typeof b.unit !== "string") throw bad("unit must be a string");
  if (b.vat_code !== undefined && b.vat_code !== null && typeof b.vat_code !== "string") throw bad("vat_code must be a string");
  return {
    rawText: b.raw_text, kind: (b.kind as string) ?? "", qty: (b.qty as number) ?? 0, unit: (b.unit as string) ?? "",
    unitPriceCents: intField(b.unit_price_cents, "unit_price_cents") ?? null, lineTotalCents: intField(b.line_total_cents, "line_total_cents") ?? 0,
    vatCode: (b.vat_code as string) ?? "", parentLineId: intField(b.parent_line_id, "parent_line_id") ?? null,
  };
}

// ---- routes ----

export function registerReceipts(app: Hono<HEnv>, h: Household) {
  app.get("/v1/receipts", (c) => {
    const q = c.req.query();
    let limit = 50;
    if (q.limit) {
      const n = Number(q.limit);
      if (!Number.isInteger(n) || n < 1 || n > 200) throw bad("limit must be 1..200");
      limit = n;
    }
    const int = (v: string | undefined, what: string) => {
      if (!v) return undefined;
      const n = Number(v);
      if (!Number.isInteger(n)) throw bad(`invalid ${what}`);
      return n;
    };
    const recs = svc.listReceipts(h, {
      limit, shopId: int(q.shop_id, "shop_id"), status: q.status || undefined, beforeId: int(q.cursor, "cursor"),
      from: localDate(q.from, 0), to: localDate(q.to, 1), // inclusive end date
    });
    const dups = possibleDuplicates(h);
    const page: Record<string, unknown> = {
      items: recs.map((r) => {
        const o = toReceipt(r, { line_count: r.line_count, unlinked_count: r.unlinked_count });
        const d = toDuplicate(h, dups.get(r.id));
        if (d) o.possible_duplicate_of = d;
        return o;
      }),
    };
    if (recs.length === limit) page.next_cursor = String(recs[recs.length - 1].id);
    return c.json(page);
  });

  app.post("/v1/receipts", async (c) => {
    const len = Number(c.req.header("content-length") ?? 0);
    if (len > MAX_UPLOAD + (1 << 20)) throw new ApiError(413, "image too large", "max 10 MB");
    let form: FormData;
    try { form = await c.req.formData(); } catch (e) { throw bad(`invalid multipart form: ${e instanceof Error ? e.message : e}`); }
    const str = (k: string) => { const v = form.get(k); return typeof v === "string" ? v : ""; };

    let shopId: number | null = null;
    if (str("shop_id")) {
      const n = Number(str("shop_id"));
      if (!Number.isInteger(n)) throw bad("shop_id must be an integer");
      shopId = n;
    }
    const photoTaken = str("photo_taken_at") ? rfc3339(str("photo_taken_at"), "photo_taken_at") : null;
    const purchased = str("purchased_at") ? rfc3339(str("purchased_at"), "purchased_at") : null;
    // Optional, experimental: text the app recognised on the device, in the OCR result shape.
    let clientOcr: OcrResult | null = null;
    if (str("ocr")) {
      try {
        const r = JSON.parse(str("ocr")) as OcrResult;
        if (r === null || typeof r !== "object" || Array.isArray(r)) throw new Error("not an object");
        if (r.lines !== undefined && r.lines !== null && !Array.isArray(r.lines)) throw new Error("lines must be an array");
        r.lines = r.lines ?? [];
        r.engine = "device:" + String(r.engine ?? "").replace(/^device:/, "");
        clientOcr = r;
      } catch (e) { throw bad(`ocr must be a JSON OCR result: ${e instanceof Error ? e.message : e}`); }
    }
    const file = form.get("image");
    if (file === null || typeof file === "string") throw bad("image file is required");
    const image = new Uint8Array(await (file as File).arrayBuffer());
    if (image.length > MAX_UPLOAD) throw new ApiError(413, "image too large", "max 10 MB");

    const caller = c.get("caller");
    const guard = await uploadGuard(hEnv(h), caller.householdId, image.length);
    if (!guard.ok) return guard.response;
    let rec;
    try {
      rec = await svc.ingest(h, { householdId: caller.householdId, shopId, purchasedAt: purchased, photoTakenAt: photoTaken, image, clientOcr });
    } catch (e) {
      await guard.finish(false);
      throw e;
    }
    await guard.finish(true);
    return new Response(JSON.stringify(toReceipt(rec)), { status: 202, headers: { "content-type": "application/json", location: `/v1/receipts/${rec.id}` } });
  });

  app.get("/v1/receipts/counts", (c) => c.json({ ...svc.counts(h), possible_duplicates: possibleDuplicates(h).size }));

  app.get("/v1/receipts/:id", (c) => c.json(receiptOut(h, pathId(c))));

  app.patch("/v1/receipts/:id", async (c) => {
    const id = pathId(c);
    const b = await jsonBody(c);
    only(b, ["purchased_at", "shop_id", "total_cents"]);
    const patch: svc.HeaderPatch = {};
    if (b.purchased_at !== undefined && b.purchased_at !== null) {
      if (typeof b.purchased_at !== "string") throw bad("purchased_at must be RFC3339");
      patch.purchasedAt = rfc3339(b.purchased_at, "purchased_at");
    }
    patch.shopId = intField(b.shop_id, "shop_id");
    patch.totalCents = intField(b.total_cents, "total_cents");
    svc.updateHeader(h, id, patch);
    return c.json(receiptOut(h, id));
  });

  app.delete("/v1/receipts/:id", async (c) => {
    const id = pathId(c);
    svc.getReceipt(h, id);
    await safeHook("revert", id, () => receiptHooks.onRevert?.(h, id)); // put the list back before the receipt (and its checks) go
    await svc.deleteReceipt(h, id);
    return c.body(null, 204);
  });

  app.get("/v1/receipts/:id/image", async (c) => {
    const rec = svc.getReceipt(h, pathId(c));
    const obj = await hEnv(h).IMAGES.get(rec.image_path);
    if (!obj) throw notFound();
    return new Response(obj.body, {
      headers: { "content-type": obj.httpMetadata?.contentType ?? svc.contentTypeOf(rec.image_path), "cache-control": "private, max-age=31536000, immutable", "content-length": String(obj.size) },
    });
  });

  app.post("/v1/receipts/:id/confirm", async (c) => {
    const id = pathId(c);
    svc.confirmReceipt(h, id);
    // Auto products and shopping-list checks (hooks set by those areas): a failure never fails the confirm.
    let extra: Record<string, unknown> | undefined;
    try { extra = await receiptHooks.onConfirm?.(h, id); } catch (e) { console.warn("confirm hook", id, String(e)); }
    return c.json({ ...receiptOut(h, id), ...(extra ?? {}) });
  });

  const requeue = (withOcr: boolean) => async (c: Context<HEnv>) => {
    const id = pathId(c);
    const force = c.req.query("force") === "true";
    const rec = await svc.requeue(h, id, withOcr, force);
    if (force) await safeHook("revert", id, () => receiptHooks.onRevert?.(h, id)); // a forced re-parse unconfirms the receipt
    return c.json(toReceipt(rec), 202);
  };
  app.post("/v1/receipts/:id/reparse", requeue(false));
  app.post("/v1/receipts/:id/reocr", requeue(true));

  app.post("/v1/receipts/:id/duplicate/keep", (c) => { const id = pathId(c); svc.getReceipt(h, id); dismissDuplicate(h, id); return c.body(null, 204); });
  app.delete("/v1/receipts/:id/duplicate/keep", (c) => { const id = pathId(c); svc.getReceipt(h, id); undismissDuplicate(h, id); return c.body(null, 204); });

  // ---- shop suggestion ----
  app.get("/v1/receipts/:id/shop-suggestion", (c) => {
    const id = pathId(c);
    return c.json({ receipt_id: id, suggestion: toShopSuggestion(sug.suggest(h, id)) });
  });
  app.post("/v1/receipts/:id/shop-suggestion/accept", async (c) => {
    const id = pathId(c);
    const b = await optionalJson(c);
    const sv = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
    const apply = b.apply_to_waiting === undefined || b.apply_to_waiting === null || b.apply_to_waiting === true;
    const r = sug.accept(h, id, intField(b.shop_id, "shop_id") ?? null, sv("name"), sv("branch"), sv("domain"), apply);
    return c.json({ shop: shopJson(r.shop), linked_receipt_ids: r.moved });
  });
  app.post("/v1/receipts/:id/shop-suggestion/reject", (c) => { sug.reject(h, pathId(c)); return c.body(null, 204); });

  // ---- lines ----
  app.post("/v1/receipts/:id/lines", async (c) => {
    const l = svc.createLine(h, pathId(c), lineInput(await jsonBody(c)));
    return c.json(toLine(l, svc.loadGlossary(h)), 201);
  });
  app.patch("/v1/lines/:id", async (c) => {
    const l = svc.updateLine(h, pathId(c), lineInput(await jsonBody(c)));
    return c.json(toLine(l, svc.loadGlossary(h)));
  });
  app.delete("/v1/lines/:id", (c) => { svc.deleteLine(h, pathId(c)); return c.body(null, 204); });

  // Link (or clear, with a null product_id) a line's product; remember = also learn the text as a shop alias.
  app.put("/v1/lines/:id/product", async (c) => {
    const id = pathId(c);
    const b = await jsonBody(c);
    only(b, ["product_id", "remember"]);
    const productId = intField(b.product_id, "product_id") ?? null;
    const remember = b.remember === undefined || b.remember === null || b.remember === true;
    const line = h.db.one<LineRow>("SELECT * FROM receipt_lines WHERE id = ?", id);
    if (!line) throw notFound();
    if (productId !== null && !h.db.one("SELECT 1 AS x FROM products WHERE id = ? AND deleted_at IS NULL", productId)) throw svc.invalid(`product ${productId} does not exist`);
    const rec = svc.getReceipt(h, line.receipt_id);
    let alsoLinked = 0, aliasCreated = false;
    h.db.tx(() => {
      h.db.run("UPDATE receipt_lines SET product_id = ? WHERE id = ?", productId, id);
      // No shop yet (unassigned receipt): nothing to scope an alias to, so only this line is linked.
      if (productId === null || !remember || line.norm_text === "" || rec.shop_id === null) return;
      h.db.run("INSERT INTO product_aliases (shop_id, norm_text, product_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (shop_id, norm_text) DO UPDATE SET product_id = excluded.product_id", rec.shop_id, line.norm_text, productId, now());
      aliasCreated = true;
      h.db.run("UPDATE receipt_lines SET product_id = ? WHERE product_id IS NULL AND kind = 'item' AND norm_text = ? AND receipt_id IN (SELECT id FROM receipts WHERE shop_id = ?)", productId, line.norm_text, rec.shop_id);
      alsoLinked = svc.changes(h);
    });
    const out = h.db.one<LineRow>("SELECT * FROM receipt_lines WHERE id = ?", id)!;
    return c.json({ line: toLine(out, svc.loadGlossary(h)), also_linked: alsoLinked, alias_created: aliasCreated });
  });

  // Give a line (and the lines that share its text at this shop) a product of its own (Go: autoprod.Split).
  // TODO(products task): the response `product` should be the full product payload (productFull); this returns the row.
  app.post("/v1/lines/:id/split-product", async (c) => {
    const id = pathId(c);
    const b = await optionalJson(c);
    const given = typeof b.name === "string" ? b.name.trim() : "";
    const result = h.db.tx(() => {
      const line = h.db.one<LineRow>("SELECT * FROM receipt_lines WHERE id = ?", id);
      if (!line) throw notFound();
      if (line.kind !== "item") throw new ApiError(422, "cannot do that", "only item lines can be split into a product");
      if (line.product_id === null) throw notFound();
      const rec = svc.getReceipt(h, line.receipt_id);
      const old = line.product_id;
      const cl = cleanLine(line.raw_text, svc.loadGlossary(h));
      const name = given || cl.name || line.raw_text.trim();
      const t = now();
      const pid = h.db.insert("INSERT INTO products (name, created_via, created_at, updated_at) VALUES (?, 'manual', ?, ?)", name, t, t);
      const ids = h.db.all<{ id: number }>("SELECT l.id FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id WHERE l.product_id = ? AND l.norm_text = ? AND r.shop_id IS ?", old, line.norm_text, rec.shop_id).map((r) => r.id);
      if (!ids.includes(id)) ids.push(id);
      for (const lid of ids) h.db.run("UPDATE receipt_lines SET product_id = ? WHERE id = ? AND product_id IS ?", pid, lid, old);
      const aliasIds = h.db.all<{ id: number }>("SELECT id FROM product_aliases WHERE product_id = ? AND shop_id IS ? AND norm_text IN (?, ?)", old, rec.shop_id, line.norm_text, cl.norm).map((r) => r.id);
      for (const aid of aliasIds) h.db.run("UPDATE product_aliases SET product_id = ? WHERE id = ? AND product_id = ?", pid, aid, old);
      const mergeId = h.db.insert(
        "INSERT INTO product_merges (from_product_id, into_product_id, line_ids, alias_ids, alias_rows, into_fields_before, from_review_before, kind, created_at) VALUES (?, ?, ?, ?, '[]', '{}', '{}', 'split', ?)",
        pid, old, JSON.stringify(ids), JSON.stringify(aliasIds), t);
      const p = h.db.one<Record<string, unknown>>("SELECT * FROM products WHERE id = ?", pid)!;
      return { merge_id: mergeId, kind: "split", product: Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null)), lines_moved: ids.length };
    });
    return c.json(result, 201);
  });
}

async function safeHook(what: string, id: number, fn: () => unknown): Promise<void> {
  try { await fn(); } catch (e) { console.warn(`receipt ${what} hook`, id, String(e)); }
}
