// Receipt lifecycle (Go: api/internal/receipts): ingest, OCR + parse (as an alarm job), review edits, requeue,
// requantify. Images live in R2; the `image_path` column keeps the R2 key.
import type { Household } from "../household";
import { now } from "../db";
import { ApiError, conflict, notFound } from "../http";
import { normalise } from "../match";
import { enqueueJobRow, hEnv, wakeJobs } from "../jobs";
import { PermanentError, registerJobHandler } from "./registry";
import { ocrConfigured, recognize } from "../ocr";
import { parse, PARSER_VERSION } from "../receipt";
import type { OcrResult, ParseResult } from "../receipt";
import { Glossary } from "../glossary/translate";
import { matchLines, noMatch, type LineMatch } from "./matcher";
import { storeHeader } from "./shopsuggest";
import { TZ } from "./text";

export const JOB_PROCESS = "process_receipt";
export const MAX_UPLOAD = 10 << 20;
/** Text recognised on the phone: a receipt has a few hundred lines at most. */
export const MAX_CLIENT_OCR_LINES = 3000;

export interface ReceiptRow {
  id: number; shop_id: number | null; purchased_at: string | null; photo_taken_at: string | null; total_cents: number | null;
  parsed_sum_cents: number | null; payment_method: string | null; image_path: string; image_sha256: string; status: string;
  review_reasons: string | null; ocr_engine: string | null; ocr_ms: number | null; raw_ocr_json: string | null;
  parser_version: number | null; confirmed_at: string | null; date_locked: number; header_edited: number;
  created_at: string; updated_at: string;
}
export interface LineRow {
  id: number; receipt_id: number; line_no: number; raw_text: string; norm_text: string; kind: string; qty: number; unit: string;
  unit_price_cents: number | null; line_total_cents: number; vat_code: string | null; parent_line_id: number | null;
  product_id: number | null; user_edited: number; match_source: string | null; match_score: number | null; suggestions: string | null;
}

// ---- errors (Go: ErrNotFound, ErrInvalid, ErrUnsupported, ErrEdited, DuplicateError) ----
export const invalid = (detail: string) => new ApiError(400, "invalid input", detail);
export const unsupported = (detail: string) => new ApiError(415, "unsupported media type", detail);

// ---- reads ----
export function getReceipt(h: Household, id: number): ReceiptRow {
  const r = h.db.one<ReceiptRow>("SELECT * FROM receipts WHERE id = ?", id);
  if (!r) throw notFound();
  return r;
}
export const listLines = (h: Household, id: number) => h.db.all<LineRow>("SELECT * FROM receipt_lines WHERE receipt_id = ? ORDER BY line_no, id", id);
const getLine = (h: Household, id: number) => h.db.one<LineRow>("SELECT * FROM receipt_lines WHERE id = ?", id);

/** The household's taught words, for English glosses and the line cleaner. */
export function loadGlossary(h: Household): Glossary {
  const g = new Glossary();
  const terms: Record<string, { english: string; keepAsIs: boolean }> = {};
  for (const r of h.db.all<{ dutch: string; english: string | null; keep_as_is: number }>("SELECT dutch, english, keep_as_is FROM glossary_terms"))
    terms[r.dutch] = { english: r.english ?? "", keepAsIs: r.keep_as_is !== 0 };
  g.set(terms);
  return g;
}

// ---- image types ----
export interface ImageType { ext: string; contentType: string }
function detectImage(b: Uint8Array): ImageType | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: ".jpg", contentType: "image/jpeg" };
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return { ext: ".png", contentType: "image/png" };
  const s = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (b.length >= 12 && s(0, 4) === "RIFF" && s(8, 12) === "WEBP") return { ext: ".webp", contentType: "image/webp" };
  return null;
}
function isHeif(b: Uint8Array): boolean {
  if (b.length < 12 || String.fromCharCode(...b.slice(4, 8)) !== "ftyp") return false;
  return ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(String.fromCharCode(...b.slice(8, 12)));
}
export const contentTypeOf = (key: string) => (key.endsWith(".png") ? "image/png" : key.endsWith(".webp") ? "image/webp" : "image/jpeg");

async function sha256(b: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ---- ingest ----
export interface IngestInput {
  householdId: string;
  shopId: number | null;
  purchasedAt: string | null;
  photoTakenAt: string | null;
  image: Uint8Array;
  clientOcr: OcrResult | null;
}

/** Stores the image, creates a pending receipt and queues processing. Throws 409 duplicate / 415 / 400. */
export async function ingest(h: Household, a: IngestInput): Promise<ReceiptRow> {
  if (a.clientOcr) {
    const n = a.clientOcr.lines?.length ?? 0;
    if (n < 1 || n > MAX_CLIENT_OCR_LINES) throw invalid(`ocr must have 1 to ${MAX_CLIENT_OCR_LINES} lines`);
  }
  const type = detectImage(a.image);
  if (!type) {
    if (isHeif(a.image)) throw unsupported("unsupported image type; use JPEG or PNG: HEIC/HEIF is not accepted; convert the photo to JPEG before uploading");
    throw unsupported("unsupported image type; use JPEG or PNG");
  }
  if (a.shopId !== null && !h.db.one("SELECT 1 AS x FROM shops WHERE id = ? AND deleted_at IS NULL", a.shopId)) throw invalid(`shop ${a.shopId} does not exist`);
  const sha = await sha256(a.image);
  const dup = h.db.one<{ id: number }>("SELECT id FROM receipts WHERE image_sha256 = ?", sha);
  if (dup) throw conflict("duplicate receipt", String(dup.id));

  const key = `h/${a.householdId}/receipts/${sha.slice(0, 2)}/${sha}${type.ext}`;
  await hEnv(h).IMAGES.put(key, a.image, { httpMetadata: { contentType: type.contentType } });

  const id = h.db.tx(() => {
    const t = now();
    const rid = h.db.insert(
      "INSERT INTO receipts (shop_id, purchased_at, photo_taken_at, date_locked, image_path, image_sha256, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
      a.shopId, a.purchasedAt, a.photoTakenAt, a.purchasedAt !== null ? 1 : 0, key, sha, t, t);
    if (a.clientOcr) {
      h.db.run("UPDATE receipts SET ocr_engine = ?, ocr_ms = ?, raw_ocr_json = ?, updated_at = ? WHERE id = ?", a.clientOcr.engine, Math.round(a.clientOcr.ms ?? 0), JSON.stringify(a.clientOcr), t, rid);
    }
    enqueueJobRow(h.db, JOB_PROCESS, { receipt_id: rid, ocr: a.clientOcr === null });
    return rid;
  });
  await wakeJobs(h);
  return getReceipt(h, id);
}

/** Schedules a re-parse (withOcr=false) or re-OCR. Confirmed or edited receipts need force. */
export async function requeue(h: Household, id: number, withOcr: boolean, force: boolean): Promise<ReceiptRow> {
  const rec = getReceipt(h, id);
  if (!force && isEdited(h, rec)) throw conflict("receipt edited", "receipt was confirmed or edited; use force to discard edits");
  if (!withOcr && rec.raw_ocr_json === null) withOcr = true;
  h.db.tx(() => {
    if (force) h.db.run("UPDATE receipts SET header_edited = 0, confirmed_at = NULL, updated_at = ? WHERE id = ?", now(), id);
    h.db.run("UPDATE receipts SET status = 'pending', updated_at = ? WHERE id = ?", now(), id);
    enqueueJobRow(h.db, JOB_PROCESS, { receipt_id: id, ocr: withOcr });
  });
  await wakeJobs(h);
  return getReceipt(h, id);
}

function isEdited(h: Household, rec: ReceiptRow): boolean {
  if (rec.confirmed_at !== null || rec.header_edited !== 0) return true;
  return !!h.db.one("SELECT 1 AS x FROM receipt_lines WHERE receipt_id = ? AND user_edited = 1 LIMIT 1", rec.id);
}

// ---- processing (runs from the alarm) ----
interface ProcessPayload { receipt_id: number; ocr: boolean }

async function runJob(h: Household, p: ProcessPayload): Promise<void> {
  if (!p || typeof p.receipt_id !== "number") throw new PermanentError("bad payload");
  await processReceipt(h, p.receipt_id, !!p.ocr);
}

function onJobFail(h: Household, p: ProcessPayload): void {
  if (p && typeof p.receipt_id === "number") h.db.run("UPDATE receipts SET status = 'failed', updated_at = ? WHERE id = ?", now(), p.receipt_id);
}

registerJobHandler(JOB_PROCESS, { run: runJob, onFail: onJobFail });

/** OCR order: device text already stored -> parse only; else the OCR service when configured; else needs_review. */
export async function processReceipt(h: Household, id: number, withOcr: boolean): Promise<void> {
  const rec = h.db.one<ReceiptRow>("SELECT * FROM receipts WHERE id = ?", id);
  if (!rec) throw new PermanentError(`receipt ${id}: not found`);
  h.db.run("UPDATE receipts SET status = 'processing', updated_at = ? WHERE id = ?", now(), id);

  let res: OcrResult;
  if ((withOcr || rec.raw_ocr_json === null) && ocrConfigured(hEnv(h))) {
    const obj = await hEnv(h).IMAGES.get(rec.image_path);
    if (!obj) throw new PermanentError(`image ${rec.image_path} is missing`);
    res = await recognize(hEnv(h), rec.image_path.split("/").pop() ?? "receipt.jpg", new Uint8Array(await obj.arrayBuffer()), obj.httpMetadata?.contentType ?? contentTypeOf(rec.image_path));
  } else if (rec.raw_ocr_json !== null) {
    try { res = JSON.parse(rec.raw_ocr_json) as OcrResult; } catch (e) { throw new PermanentError(`no stored OCR output: ${e}`); }
  } else {
    // No OCR engine: never fail the upload. The user fills the receipt in by hand.
    console.warn("no OCR available for receipt", id);
    h.db.run("UPDATE receipts SET status = 'needs_review', review_reasons = ?, updated_at = ? WHERE id = ?", JSON.stringify(["no_total", "no_date"]), now(), id);
    return;
  }
  const parsed = parse(res, { timeZone: TZ, now: new Date() });
  persist(h, rec, res, parsed);
}

interface UserLink { productId: number; norm: string; total: number; used: boolean }

/** Product links the user (or confirm) made, kept across a re-parse. */
function collectUserLinks(h: Household, receiptId: number): UserLink[] {
  const out: UserLink[] = [];
  for (const l of listLines(h, receiptId)) {
    if (l.kind !== "item" || l.product_id === null || l.match_source !== null) continue;
    if (!h.db.one("SELECT 1 AS x FROM products WHERE id = ? AND deleted_at IS NULL", l.product_id)) continue;
    out.push({ productId: l.product_id, norm: l.norm_text, total: l.line_total_cents, used: false });
  }
  return out;
}

function takeUserLink(links: UserLink[], norm: string, total: number): number {
  for (const l of links) if (!l.used && l.norm === norm && l.total === total) { l.used = true; return l.productId; }
  const same = links.filter((l) => !l.used && l.norm === norm);
  if (same.length === 1) { same[0].used = true; return same[0].productId; }
  return 0;
}

function persist(h: Household, rec: ReceiptRow, res: OcrResult, parsed: ParseResult): void {
  const status = parsed.reasons.length > 0 ? "needs_review" : "ok";
  let matches: LineMatch[];
  try { matches = matchLines(h, rec.shop_id, parsed.lines, loadGlossary(h)); }
  catch (e) { console.warn("scan matching failed", rec.id, String(e)); matches = parsed.lines.map(noMatch); }

  h.db.tx(() => {
    const t = now();
    h.db.run("UPDATE receipts SET ocr_engine = ?, ocr_ms = ?, raw_ocr_json = ?, updated_at = ? WHERE id = ?", res.engine || null, Math.round(res.ms ?? 0), JSON.stringify(res), t, rec.id);
    storeHeader(h.db, rec.id, parsed.rows.map((r) => r.raw));
    const kept = collectUserLinks(h, rec.id);
    h.db.run("DELETE FROM receipt_lines WHERE receipt_id = ?", rec.id);
    const ids: number[] = [];
    parsed.lines.forEach((l, i) => {
      const norm = normalise(l.rawText);
      const parent = l.parent >= 0 && l.parent < i ? ids[l.parent] : null;
      const keptProduct = l.kind === "item" && norm !== "" ? takeUserLink(kept, norm, l.lineTotalCents) : 0;
      const m = matches[i] ?? noMatch();
      let productId: number | null = null, source: string | null = null, score: number | null = null, suggestions: string | null = null;
      if (keptProduct !== 0) { productId = keptProduct; suggestions = "[]"; }
      else if (m.productId !== 0) { productId = m.productId; source = m.source; score = m.score; suggestions = "[]"; }
      else if (m.ran) suggestions = JSON.stringify(m.suggestions);
      ids[i] = h.db.insert(
        `INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, unit_price_cents, line_total_cents, vat_code,
           parent_line_id, product_id, user_edited, match_source, match_score, suggestions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        rec.id, i + 1, l.rawText, norm, l.kind, l.qty, l.unit, l.unitPriceCents, l.lineTotalCents, l.vatCode || null, parent, productId, source, score, suggestions);
    });
    h.db.run(
      `UPDATE receipts SET purchased_at = CASE WHEN date_locked = 1 THEN purchased_at ELSE COALESCE(?, purchased_at) END,
         total_cents = ?, parsed_sum_cents = ?, payment_method = ?, status = ?, review_reasons = ?, parser_version = ?, updated_at = ? WHERE id = ?`,
      parsed.purchasedAt, parsed.totalCents, parsed.sumCents, parsed.paymentMethod || null, status, JSON.stringify(parsed.reasons), PARSER_VERSION, t, rec.id);
  });
}

// ---- delete ----
export async function deleteReceipt(h: Household, id: number): Promise<void> {
  const rec = getReceipt(h, id);
  h.db.tx(() => {
    h.db.run("DELETE FROM receipt_lines WHERE receipt_id = ?", id);
    h.db.run("DELETE FROM receipt_duplicate_dismissals WHERE receipt_id = ?", id);
    h.db.run("DELETE FROM receipts WHERE id = ?", id);
  });
  try { await hEnv(h).IMAGES.delete(rec.image_path); } catch (e) { console.warn("remove receipt image", rec.image_path, String(e)); }
}

// ---- review edits ----
export interface HeaderPatch { shopId?: number; purchasedAt?: string; totalCents?: number }

export function updateHeader(h: Household, id: number, p: HeaderPatch): ReceiptRow {
  const rec = getReceipt(h, id);
  let shop = rec.shop_id, at = rec.purchased_at, locked = rec.date_locked, total = rec.total_cents;
  if (p.shopId !== undefined) {
    if (!h.db.one("SELECT 1 AS x FROM shops WHERE id = ? AND deleted_at IS NULL", p.shopId)) throw invalid(`shop ${p.shopId} does not exist`);
    shop = p.shopId;
  }
  if (p.purchasedAt !== undefined) { at = p.purchasedAt; locked = 1; }
  if (p.totalCents !== undefined) total = p.totalCents;
  h.db.run("UPDATE receipts SET shop_id = ?, purchased_at = ?, date_locked = ?, total_cents = ?, header_edited = 1, updated_at = ? WHERE id = ?", shop, at, locked, total, now(), id);
  return refreshReview(h, id);
}

export function confirmReceipt(h: Household, id: number): ReceiptRow {
  getReceipt(h, id);
  const t = now();
  h.db.run("UPDATE receipts SET status = 'ok', confirmed_at = ?, updated_at = ? WHERE id = ?", t, t, id);
  return getReceipt(h, id);
}

export interface LineInput {
  rawText: string; kind: string; qty: number; unit: string; unitPriceCents: number | null;
  lineTotalCents: number; vatCode: string; parentLineId: number | null;
}

function validateLine(h: Household, inp: LineInput, receiptId: number, self: number): void {
  if (!["item", "discount", "deposit", "bag", "other"].includes(inp.kind)) throw invalid(`kind "${inp.kind}"`);
  if (inp.unit === "") inp.unit = "pc";
  if (!["pc", "kg", "l"].includes(inp.unit)) throw invalid(`unit "${inp.unit}"`);
  if (inp.qty === 0) inp.qty = 1;
  if (inp.qty < 0) throw invalid("qty must be positive");
  if (inp.parentLineId !== null) {
    if (inp.parentLineId === self) throw invalid("line cannot be its own parent");
    const p = getLine(h, inp.parentLineId);
    if (!p || p.receipt_id !== receiptId) throw invalid(`parent line ${inp.parentLineId} not on this receipt`);
  }
}

export function createLine(h: Household, receiptId: number, inp: LineInput): LineRow {
  getReceipt(h, receiptId);
  validateLine(h, inp, receiptId, 0);
  const id = h.db.tx(() => {
    const n = h.db.one<{ n: number }>("SELECT CAST(COALESCE(MAX(line_no), 0) AS INTEGER) AS n FROM receipt_lines WHERE receipt_id = ?", receiptId)!.n;
    return h.db.insert(
      `INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, unit_price_cents, line_total_cents, vat_code, parent_line_id, user_edited)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      receiptId, n + 1, inp.rawText, normalise(inp.rawText), inp.kind, inp.qty, inp.unit, inp.unitPriceCents, inp.lineTotalCents, inp.vatCode || null, inp.parentLineId);
  });
  refreshReview(h, receiptId);
  return getLine(h, id)!;
}

export function updateLine(h: Household, lineId: number, inp: LineInput): LineRow {
  const cur = getLine(h, lineId);
  if (!cur) throw notFound();
  validateLine(h, inp, cur.receipt_id, lineId);
  h.db.run(
    `UPDATE receipt_lines SET raw_text = ?, norm_text = ?, kind = ?, qty = ?, unit = ?, unit_price_cents = ?, line_total_cents = ?, vat_code = ?, parent_line_id = ?, user_edited = 1 WHERE id = ?`,
    inp.rawText, normalise(inp.rawText), inp.kind, inp.qty, inp.unit, inp.unitPriceCents, inp.lineTotalCents, inp.vatCode || null, inp.parentLineId, lineId);
  refreshReview(h, cur.receipt_id);
  return getLine(h, lineId)!;
}

export function deleteLine(h: Household, lineId: number): void {
  const cur = getLine(h, lineId);
  if (!cur) throw notFound();
  h.db.run("DELETE FROM receipt_lines WHERE id = ?", lineId);
  // Mark the receipt as edited so a reparse doesn't silently restore the line.
  h.db.run("UPDATE receipts SET header_edited = 1, updated_at = ? WHERE id = ?", now(), cur.receipt_id);
  refreshReview(h, cur.receipt_id);
}

/** Recomputes the sum and the arithmetic review reasons from the current lines. */
export function refreshReview(h: Household, id: number): ReceiptRow {
  const rec = getReceipt(h, id);
  let sum = 0, lineMath = false;
  for (const l of listLines(h, id)) {
    sum += l.line_total_cents;
    if (l.kind === "item" && l.unit_price_cents !== null) {
      const want = Math.trunc(l.qty * l.unit_price_cents + 0.5);
      const tol = l.unit !== "pc" ? 1 : 0;
      if (Math.abs(want - l.line_total_cents) > tol) lineMath = true;
    }
  }
  const reasons: string[] = [];
  if (rec.total_cents === null) reasons.push("no_total");
  else if (Math.abs(sum - rec.total_cents) > 1) reasons.push("total_mismatch");
  if (lineMath) reasons.push("line_math");
  if (rec.purchased_at === null) reasons.push("no_date");
  let status = rec.status;
  if (rec.confirmed_at === null && (status === "ok" || status === "needs_review")) status = reasons.length > 0 ? "needs_review" : "ok";
  h.db.run("UPDATE receipts SET parsed_sum_cents = ?, review_reasons = ?, status = ?, updated_at = ? WHERE id = ?", sum, JSON.stringify(reasons), status, now(), id);
  return getReceipt(h, id);
}

// ---- list / counts ----
export interface ListFilter { shopId?: number; status?: string; from?: string; to?: string; beforeId?: number; limit: number }

export function listReceipts(h: Household, f: ListFilter) {
  const n = (v: unknown) => (v === undefined ? null : v);
  return h.db.all<ReceiptRow & { line_count: number; unlinked_count: number }>(
    `SELECT r.*,
       CAST((SELECT COUNT(*) FROM receipt_lines l WHERE l.receipt_id = r.id AND l.kind = 'item') AS INTEGER) AS line_count,
       CAST((SELECT COUNT(*) FROM receipt_lines l WHERE l.receipt_id = r.id AND l.kind = 'item' AND l.product_id IS NULL) AS INTEGER) AS unlinked_count
     FROM receipts r
     WHERE (?1 IS NULL OR shop_id = ?1) AND (?2 IS NULL OR status = ?2) AND (?3 IS NULL OR purchased_at >= ?3)
       AND (?4 IS NULL OR purchased_at < ?4) AND (?5 IS NULL OR id < ?5)
     ORDER BY id DESC LIMIT ?6`,
    n(f.shopId), n(f.status), n(f.from), n(f.to), n(f.beforeId), f.limit);
}

export function counts(h: Household): Record<string, number> {
  const out: Record<string, number> = { pending: 0, processing: 0, needs_review: 0, ok: 0, failed: 0 };
  let total = 0;
  for (const r of h.db.all<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM receipts GROUP BY status")) { out[r.status] = r.n; total += r.n; }
  out.total = total;
  return out;
}

// ---- requantify (Go: requantify.go) ----
const SETTING_REQUANTIFY = "requantify_parser_version";

/** Brings the quantities of receipts read by an older parser up to the current rules, once per parser version. */
export function requantifyOnce(h: Household): number {
  const want = String(PARSER_VERSION);
  const cur = h.db.one<{ value: string }>("SELECT value FROM settings WHERE key = ?", SETTING_REQUANTIFY);
  if (cur?.value === want) return 0;
  const n = requantify(h);
  h.db.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", SETTING_REQUANTIFY, want, now());
  return n;
}

export function requantify(h: Household): number {
  let changed = 0;
  for (const { id } of h.db.all<{ id: number }>("SELECT id FROM receipts WHERE raw_ocr_json IS NOT NULL AND COALESCE(parser_version, 0) < ? ORDER BY id", PARSER_VERSION))
    changed += requantifyReceipt(h, id);
  return changed;
}

function requantifyReceipt(h: Household, id: number): number {
  const rec = h.db.one<ReceiptRow>("SELECT * FROM receipts WHERE id = ?", id);
  if (!rec || rec.raw_ocr_json === null) return 0;
  let res: OcrResult;
  try { res = JSON.parse(rec.raw_ocr_json); } catch { return 0; }
  const parsed = parse(res, { timeZone: TZ, now: new Date() });
  const key = (kind: string, norm: string, total: number) => `${kind}\u0000${norm}\u0000${total}`;
  const byKey = new Map<string, typeof parsed.lines>();
  for (const l of parsed.lines) {
    const k = key(l.kind, normalise(l.rawText), l.lineTotalCents);
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(l);
  }
  let changed = 0;
  h.db.tx(() => {
    for (const l of listLines(h, id)) {
      if (l.user_edited !== 0 || !["item", "deposit", "bag"].includes(l.kind)) continue;
      const cands = byKey.get(key(l.kind, l.norm_text, l.line_total_cents));
      if (!cands || cands.length === 0 || cands[0].unitPriceCents === null) continue;
      const first = cands[0];
      if (!cands.every((c) => c.unitPriceCents !== null && c.qty === first.qty && c.unit === first.unit && c.unitPriceCents === first.unitPriceCents)) continue;
      if (first.qty === l.qty && first.unit === l.unit && l.unit_price_cents === first.unitPriceCents) continue;
      h.db.run("UPDATE receipt_lines SET qty = ?, unit = ?, unit_price_cents = ? WHERE id = ? AND user_edited = 0", first.qty, first.unit, first.unitPriceCents, l.id);
      changed++;
    }
  });
  return changed;
}

/** Rows changed by the last statement (`rowsWritten` also counts index rows). */
export const changes = (h: Household): number => h.db.one<{ n: number }>("SELECT changes() AS n")!.n;
