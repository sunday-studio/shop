/**
 * Automatic products: create-or-link from receipt lines, barcode scans, the review queue, merge / discard / split
 * with undo, and the backfill (port of api/internal/autoprod).
 */
import type { Household } from "../household";
import { now, ts } from "../db";
import { ApiError, conflict, notFound } from "../http";
import { registerJobHandler } from "../receipts/registry";
import { receiptHooks } from "../receipts/hooks";
import { matchSearch, normalise, score, autoEnglish } from "./deps";
import { cleanLine, categoryIdByName, guessCategory } from "./clean";
import * as off from "./off";
import { hCtx, hEnv, getNutrition, getProductAny, getProductRow, setImage, unmatchedLinesFor, upsertAlias, type LineRow, type ProductRow, type Unmatched } from "./service";

// ---- errors (the autoprod sentinels as writeErr maps them) ----
export const aInvalid = (msg: string) => new ApiError(422, "cannot do that", msg);
export const aConflict = (msg: string) => conflict("conflict", msg);
export const ErrDifferentBarcodes = () => new ApiError(409, "These two have different barcodes.");

// Thresholds from docs/PRODUCT-AUTOPOPULATE.md §3.2.
export const AUTO_LINK_SCORE = 0.92;
export const REVIEW_SCORE = 0.75;
export const UNDO_WINDOW_DAYS = 30;

export const ReasonNearMatch = "near_match";
export const ReasonBarcodeName = "barcode_name_match";
export const ReasonOddName = "odd_name";
export const ReasonNoCategory = "no_category";
export const ReasonBarcodeMinimal = "barcode_minimal";
export const ReasonOFFUnavailable = "barcode_off_unavailable";
export const REASONS = [ReasonNearMatch, ReasonBarcodeName, ReasonOddName, ReasonNoCategory, ReasonBarcodeMinimal, ReasonOFFUnavailable];

export const JOB_OFF_REFRESH = "off_refresh";
export const JOB_BACKFILL = "autopop_backfill";
const BACKFILL_SETTING = "autopop_backfill_state";
const MAX_REFRESH_TRIES = 5;
const OFF_TIMEOUT_MS = 5000;
const OFF_RETRY_AFTER_MS = 10 * 60 * 1000;
/** Receipts one backfill job processes before it re-queues itself (a Worker invocation has little CPU). */
export const BACKFILL_CHUNK = 3;
export const MAX_NAMES = 200;

// ---- the AUTO_PRODUCTS flag ----
/** On by default; the env var AUTO_PRODUCTS=off or a stored setting turns it off (the setting wins). */
export function autoEnabled(h: Household): boolean {
  const s = h.db.one<{ value: string }>("SELECT value FROM settings WHERE key = 'auto_products'")?.value;
  if (s === "on") return true;
  if (s === "off") return false;
  const v = String((hEnv(h) as unknown as Record<string, unknown>).AUTO_PRODUCTS ?? "on").toLowerCase();
  return !["off", "0", "false", "no"].includes(v);
}
export function setAutoEnabled(h: Household, on: boolean) {
  h.db.run("INSERT INTO settings (key, value, updated_at) VALUES ('auto_products', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", on ? "on" : "off", now());
}
const requireEnabled = (h: Household) => { if (!autoEnabled(h)) throw aConflict("automatic products are off"); };

// ---- jobs (rows in the household `jobs` table; the job runner dispatches to runProductJob) ----
export function enqueueJob(h: Household, kind: string, payload: unknown, delayMs = 0) {
  const at = new Date(Date.now() + delayMs);
  const t = now();
  h.db.run("INSERT INTO jobs (kind, payload, status, run_after, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?)", kind, JSON.stringify(payload), ts(at), t, t);
  const id = h.db.one<{ id: number }>("SELECT last_insert_rowid() AS id")!.id;
  void scheduleAlarm(h, at.getTime());
  return id;
}
async function scheduleAlarm(h: Household, at: number) {
  try {
    const cur = await hCtx(h).storage.getAlarm();
    if (cur === null || cur > at) await hCtx(h).storage.setAlarm(at);
  } catch (e) { console.warn("alarm", String(e)); }
}

/** Handlers for the household job runner (src/jobs.ts drains the `jobs` table from the DO alarm). */
registerJobHandler(JOB_BACKFILL, {
  async run(h, payload) { await runBackfillStep(h, Boolean(payload?.dry_run), (payload?.skip_receipt_ids as number[] | null) ?? []); },
  onFail(h, _payload, err) {
    const st = loadBackfill(h);
    st.state = "failed"; st.error = err instanceof Error ? err.message : String(err);
    saveBackfill(h, st);
  },
});
registerJobHandler(JOB_OFF_REFRESH, {
  async run(h, payload) {
    const id = Number(payload?.product_id), tries = Number(payload?.tries ?? 1);
    try {
      const { status } = await refresh(h, id);
      if (status === "unavailable" && tries < MAX_REFRESH_TRIES) enqueueJob(h, JOB_OFF_REFRESH, { product_id: id, tries: tries + 1 }, OFF_RETRY_AFTER_MS);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 422)) return; // product gone or no barcode: nothing to refresh
      throw e;
    }
  },
});

/** Automatic products on receipt confirm (Go: Auto.ProcessReceipt in the confirm handler). A failure never fails the confirm. */
export function autoOnConfirm(h: Household, receiptId: number): Record<string, unknown> | undefined {
  if (!autoEnabled(h)) return undefined;
  const summary: Record<string, unknown> = { created: 0, linked: 0, needs_review: 0 };
  try {
    const st = processReceipt(h, receiptId, "receipt");
    summary.created = st.created; summary.linked = st.linked; summary.needs_review = st.needs_review;
  } catch (e) {
    console.warn("auto products on confirm", receiptId, String(e));
    summary.error = e instanceof Error ? e.message : String(e);
  }
  return { auto_products: summary };
}

let hooked = false;
/** Chain autoOnConfirm into the receipts confirm hook (keeps whatever another area already installed). */
export function installConfirmHook() {
  if (hooked) return;
  hooked = true;
  const prev = receiptHooks.onConfirm;
  receiptHooks.onConfirm = async (h, id) => {
    const extra = autoOnConfirm(h, id);
    const other = prev ? await prev(h, id) : undefined;
    return extra || other ? { ...other, ...extra } : undefined;
  };
}

// ---- inserting products ----
interface NewProduct {
  name: string; brand?: string; barcode?: string; offCode?: string; netQty?: number | null; netUnit?: string;
  nameEN?: string; createdVia: string; reason?: string; suggested?: number; odd?: boolean; noReview?: boolean;
  noCategoryRule?: boolean; categoryId?: number | null; catSource?: string;
}

/** Creates the row with category, English name and review state per §3.2. */
function insertProduct(h: Household, in_: NewProduct, at: string): ProductRow {
  let nameEn: string | null = null, nameEnSource: string | null = null;
  if (in_.nameEN) { nameEn = in_.nameEN; nameEnSource = "openfoodfacts"; }
  else { const t = autoEnglish(h.db, in_.name); if (t) { nameEn = t.en; nameEnSource = t.source; } }
  let categoryId: number | null = null, categorySource: string | null = null;
  if (in_.categoryId) { categoryId = in_.categoryId; categorySource = in_.catSource ?? null; }
  else if (!in_.noCategoryRule) {
    const id = guessCategory(h.db, in_.name);
    if (id !== null) { categoryId = id; categorySource = "rule"; }
  }
  let reason = in_.reason ?? "";
  if (reason === "" && in_.odd) reason = ReasonOddName;
  if (reason === "" && categoryId === null) reason = ReasonNoCategory;
  if (in_.noReview) reason = "";
  const id = h.db.insert(
    `INSERT INTO products (name, name_en, name_en_source, brand, category_id, barcode, net_quantity, net_unit, off_code,
                           created_via, needs_review, review_reason, suggested_merge_id, category_source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    in_.name, nameEn, nameEnSource, in_.brand || null, categoryId, in_.barcode || null,
    in_.netQty != null ? in_.netQty : null, in_.netQty != null ? (in_.netUnit || null) : null, in_.offCode || null,
    in_.createdVia, reason !== "" ? 1 : 0, reason || null, in_.suggested || null, categorySource, at, at,
  );
  return getProductAny(h, id)!;
}

/** Similarity of two product names. */
export const similarity = (a: string, b: string) => score(normalise(a), normalise(b));

// ---- create-or-link from receipt lines ----
export interface LineOutcome {
  line_id: number; raw_text: string; action: string; product_id?: number; product_name?: string;
  needs_review?: boolean; review_reason?: string; skip_reason?: string;
}
export interface Stats { linked: number; created: number; needs_review: number; skipped: number; lines: LineOutcome[] }

interface Step {
  line: LineRow; skip?: boolean; skipWhy?: string; existing: number; pending: number; create?: boolean;
  in?: NewProduct; sugExist: number; sugPend: number; norms: string[]; viaAlias?: boolean;
}
interface ReceiptRow { id: number; shop_id: number | null; status: string; confirmed_at: string | null }

function discardedLines(h: Household): Set<number> {
  const out = new Set<number>();
  for (const r of h.db.all<{ line_ids: string }>("SELECT line_ids FROM product_merges WHERE kind = 'discard' AND undone_at IS NULL")) {
    try { for (const id of JSON.parse(r.line_ids) as number[]) out.add(id); } catch { /* unreadable: ignore */ }
  }
  return out;
}

const uniq = (a: string, b: string) => (a === b ? [a] : [a, b]);

function planLinks(h: Household, rec: ReceiptRow, lines: LineRow[], via: string): { steps: Step[]; creates: string[] } {
  const steps: Step[] = [];
  const creates: string[] = []; // normalised names of the products the plan creates, in order
  const localAlias = new Map<string, number>(); // norm -> 1-based index into creates
  const discarded = discardedLines(h);
  for (const line of lines) {
    if (discarded.has(line.id)) { steps.push({ line, skip: true, skipWhy: "discarded", existing: 0, pending: 0, sugExist: 0, sugPend: 0, norms: [] }); continue; }
    const c = cleanLine(h.db, line.raw_text);
    if (c.skip || c.norm === "") { steps.push({ line, skip: true, skipWhy: "not_a_product", existing: 0, pending: 0, sugExist: 0, sugPend: 0, norms: [] }); continue; }
    const st: Step = { line, existing: 0, pending: 0, sugExist: 0, sugPend: 0, norms: uniq(c.norm, line.norm_text).filter((n) => n !== "") };

    // 1. alias on the cleaned or the raw text
    let found = false;
    for (const norm of st.norms) {
      const idx = localAlias.get(norm);
      if (idx !== undefined) { st.pending = idx; found = true; break; }
      const a = h.db.one<{ product_id: number }>(
        `SELECT a.product_id FROM product_aliases a JOIN products p ON p.id = a.product_id AND p.deleted_at IS NULL
         WHERE a.norm_text = ? AND (a.shop_id = ? OR a.shop_id IS NULL) ORDER BY a.shop_id IS NULL LIMIT 1`, norm, rec.shop_id);
      if (a) { st.existing = a.product_id; found = true; break; }
    }
    if (found) { st.viaAlias = true; steps.push(st); continue; }

    // 2. fuzzy: against the catalogue and against products this receipt is about to create.
    // shopId 0: the same-shop alias bonus (+0.05) would push a 0.87 near match over the 0.92 auto-link line.
    const cands = matchSearch(h.db, c.name, 0, 20, REVIEW_SCORE);
    let bestScore = 0, bestExist = 0, bestPend = 0;
    if (cands.length > 0) { bestScore = cands[0]!.score; bestExist = cands[0]!.productId; }
    creates.forEach((n, i) => {
      const sc = score(c.norm, n);
      if (sc > bestScore && sc >= REVIEW_SCORE) { bestScore = sc; bestExist = 0; bestPend = i + 1; }
    });
    if (bestScore >= AUTO_LINK_SCORE) {
      st.existing = bestExist; st.pending = bestPend;
      if (bestPend > 0) for (const norm of st.norms) localAlias.set(norm, bestPend);
      steps.push(st);
      continue;
    }

    // 3. create
    st.create = true;
    st.in = { name: c.name, createdVia: via, odd: c.odd };
    if (bestScore >= REVIEW_SCORE) { st.in.reason = ReasonNearMatch; st.sugExist = bestExist; st.sugPend = bestPend; }
    creates.push(c.norm);
    for (const norm of st.norms) localAlias.set(norm, creates.length);
    steps.push(st);
  }
  return { steps, creates };
}

function applyPlan(h: Household, rec: ReceiptRow, pl: { steps: Step[] }, via: string): Stats {
  void via;
  const at = now();
  const st: Stats = { linked: 0, created: 0, needs_review: 0, skipped: 0, lines: [] };
  const created: number[] = [];
  const link = (lineId: number, productId: number) => h.db.run("UPDATE receipt_lines SET product_id = ? WHERE id = ?", productId, lineId);
  const aliases = (norms: string[], productId: number) => { for (const n of norms) upsertAlias(h, rec.shop_id, n, productId, at); };
  for (const step of pl.steps) {
    if (step.skip) {
      st.skipped++;
      st.lines.push({ line_id: step.line.id, raw_text: step.line.raw_text, action: "skipped", skip_reason: step.skipWhy });
    } else if (step.create) {
      const in_ = { ...step.in! };
      if (step.sugPend > 0) in_.suggested = created[step.sugPend - 1];
      else if (step.sugExist > 0) in_.suggested = step.sugExist;
      const p = insertProduct(h, in_, at);
      created.push(p.id);
      link(step.line.id, p.id);
      aliases(step.norms, p.id);
      st.created++;
      if (p.needs_review !== 0) st.needs_review++;
      const o: LineOutcome = { line_id: step.line.id, raw_text: step.line.raw_text, action: "created", product_id: p.id, product_name: p.name };
      if (p.needs_review !== 0) o.needs_review = true;
      if (p.review_reason) o.review_reason = p.review_reason;
      st.lines.push(o);
    } else {
      let pid = step.existing;
      let target: ProductRow | null;
      if (step.pending > 0) { pid = created[step.pending - 1]!; target = getProductRow(h, pid); if (!target) throw new Error("planned product missing"); }
      else {
        target = getProductRow(h, pid);
        if (!target) { // merged or deleted since the plan was made: leave the line, the next run decides again
          st.skipped++;
          st.lines.push({ line_id: step.line.id, raw_text: step.line.raw_text, action: "skipped", skip_reason: "product_gone" });
          continue;
        }
      }
      link(step.line.id, pid);
      // a link found through an alias already has its alias; a fuzzy link learns this spelling
      if (!step.viaAlias) aliases(step.norms, pid);
      st.linked++;
      st.lines.push({ line_id: step.line.id, raw_text: step.line.raw_text, action: "linked", product_id: pid, product_name: target.name });
    }
  }
  return st;
}

/** Plan and apply in the caller's transaction (everything here is synchronous: it is atomic in the household object). */
function processReceiptNow(h: Household, receiptId: number, via: string): Stats {
  const rec = h.db.one<ReceiptRow>("SELECT * FROM receipts WHERE id = ?", receiptId);
  if (!rec) throw notFound();
  const lines = h.db.all<LineRow>("SELECT * FROM receipt_lines WHERE receipt_id = ? AND kind = 'item' AND product_id IS NULL AND user_edited = 0 ORDER BY line_no", receiptId);
  return applyPlan(h, rec, planLinks(h, rec, lines, via), via);
}

/** Links or creates a product for every unlinked item line of a receipt. via is "receipt" or "backfill". */
export function processReceipt(h: Household, receiptId: number, via: string): Stats {
  return h.db.tx(() => processReceiptNow(h, receiptId, via));
}

class Rollback<T> extends Error { constructor(public value: T) { super("rollback"); } }
/** Run `fn` in a transaction that is always rolled back, returning what it returned (dry runs). */
function dryRun<T>(h: Household, fn: () => T): T {
  try { h.db.tx(() => { throw new Rollback(fn()); }); } catch (e) { if (e instanceof Rollback) return e.value as T; throw e; }
  throw new Error("unreachable");
}

export interface ReceiptLoad {
  receipt_id: number; dry_run: boolean; confirmed: boolean; linked: number; created: number; needs_review: number; skipped: number; lines: LineOutcome[];
}

/**
 * Create-or-link over one receipt's item lines on request. Works on a confirmed receipt and on one not confirmed yet,
 * as long as it was read (status ok or needs_review). Idempotent. With dryRun nothing is written.
 */
export function loadFromReceipt(h: Household, receiptId: number, dry: boolean): ReceiptLoad {
  requireEnabled(h);
  const rec = h.db.one<ReceiptRow>("SELECT * FROM receipts WHERE id = ?", receiptId);
  if (!rec) throw notFound();
  switch (rec.status) {
    case "ok": case "needs_review": break;
    case "failed": throw aConflict("this receipt could not be read; fix or re-read it first");
    default: throw aConflict("this receipt is still being read");
  }
  const st = dry ? dryRun(h, () => processReceiptNow(h, receiptId, "receipt")) : processReceipt(h, receiptId, "receipt");
  return {
    receipt_id: receiptId, dry_run: dry, confirmed: rec.confirmed_at !== null, linked: st.linked, created: st.created,
    needs_review: st.needs_review, skipped: st.skipped, lines: st.lines,
  };
}

// ---- barcode scan (§4.3) ----
const OFF_CATEGORY_RULES: [string, string][] = [
  ["en:frozen", "Frozen"],
  ["en:beverages", "Drinks"], ["en:waters", "Drinks"], ["en:sodas", "Drinks"],
  ["en:dairies", "Dairy"], ["en:milks", "Dairy"], ["en:cheeses", "Dairy"], ["en:yogurts", "Dairy"], ["en:eggs", "Dairy"],
  ["en:meats", "Meat & fish"], ["en:fishes", "Meat & fish"], ["en:seafood", "Meat & fish"], ["en:poultry", "Meat & fish"],
  ["en:breads", "Bakery"], ["en:pastries", "Bakery"], ["en:biscuits-and-cakes", "Bakery"],
  ["en:fruits", "Produce"], ["en:vegetables", "Produce"],
  ["en:cleaning", "Household"], ["en:household", "Household"],
  ["en:hygiene", "Personal care"], ["en:cosmetics", "Personal care"],
  ["en:snacks", "Pantry"], ["en:groceries", "Pantry"], ["en:sauces", "Pantry"], ["en:cereals-and-potatoes", "Pantry"], ["en:canned-foods", "Pantry"],
];

/** Maps Open Food Facts categories_tags to one of our category names. */
export function offCategory(tags: string[] | undefined): string | null {
  const t = tags ?? [];
  const has = (p: string) => t.some((x) => x.startsWith(p));
  for (const [prefix, cat] of OFF_CATEGORY_RULES) if (has(prefix)) return cat;
  if (has("en:plant-based-foods") && has("en:fresh")) return "Produce"; // plant-based counts as Produce only when also fresh
  return null;
}

export interface SuggestedMerge { product_id: number; name: string; name_en: string; brand: string; score: number }

export interface BarcodeOutcome {
  status: "known" | "created" | "created_minimal"; createdNow: boolean; offStatus: string; product: ProductRow;
  mergeSuggestion: SuggestedMerge | null; unmatched: Unmatched[];
}

const last4 = (s: string) => (s.length <= 4 ? s : s.slice(-4));

function upsertOffNutrition(h: Household, id: number, n: off.OffNutrition) {
  h.db.run(
    `INSERT INTO nutrition (product_id, per, energy_kcal, fat, saturated_fat, carbs, sugars, fibre, protein, salt, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'off')
     ON CONFLICT (product_id) DO UPDATE SET per = excluded.per, energy_kcal = excluded.energy_kcal, fat = excluded.fat,
       saturated_fat = excluded.saturated_fat, carbs = excluded.carbs, sugars = excluded.sugars, fibre = excluded.fibre,
       protein = excluded.protein, salt = excluded.salt, source = excluded.source`,
    id, n.per, n.energy_kcal ?? null, n.fat ?? null, n.saturated_fat ?? null, n.carbs ?? null, n.sugars ?? null, n.fibre ?? null, n.protein ?? null, n.salt ?? null,
  );
}

/** POST /v1/barcodes/{code}/product. Idempotent: a known barcode returns the existing product. OFF failures never fail it. */
export async function createFromBarcode(h: Household, code: string): Promise<BarcodeOutcome> {
  if (!off.validBarcode(code)) throw aInvalid("barcode must be 8 or 12-14 digits");
  const known = h.db.one<ProductRow>("SELECT * FROM products WHERE barcode = ? AND deleted_at IS NULL", code);
  if (known) return { status: "known", createdNow: false, offStatus: "", product: known, mergeSuggestion: null, unmatched: [] };

  let pre: off.OffProduct | null = null;
  let status: "found" | "not_found" | "unavailable" = "found";
  try { pre = await off.lookup(code, OFF_TIMEOUT_MS); } catch (e) {
    if (e instanceof off.OffNotFound) status = "not_found";
    else { status = "unavailable"; console.warn("open food facts unavailable for a scan", code, String(e)); }
  }

  const at = now();
  let p: ProductRow;
  try {
    p = h.db.tx(() => {
      const in_: NewProduct = { createdVia: "barcode", barcode: code, name: "" };
      if (status === "found" && pre) {
        in_.name = pre.name;
        in_.brand = pre.brand; // kept as its own field; the name is not changed to repeat it
        in_.offCode = code;
        in_.nameEN = pre.name_en;
        if (pre.net_quantity !== undefined) { in_.netQty = pre.net_quantity; in_.netUnit = pre.net_unit; }
        const cat = offCategory(pre.category_hint);
        if (cat) { const id = categoryIdByName(h.db, cat); if (id) { in_.categoryId = id; in_.catSource = "off"; } }
      } else {
        in_.name = "Unknown product " + last4(code);
        in_.reason = status === "unavailable" ? ReasonOFFUnavailable : ReasonBarcodeMinimal;
        in_.noCategoryRule = true;
      }
      const row = insertProduct(h, in_, at);
      if (status === "found" && pre?.nutrition) upsertOffNutrition(h, row.id, pre.nutrition);
      if (status === "unavailable") enqueueJob(h, JOB_OFF_REFRESH, { product_id: row.id, tries: 1 }, OFF_RETRY_AFTER_MS);
      return row;
    });
  } catch (e) {
    if (String(e).includes("UNIQUE constraint failed")) { // lost a race with a concurrent scan of the same code
      const ex = h.db.one<ProductRow>("SELECT * FROM products WHERE barcode = ? AND deleted_at IS NULL", code);
      if (ex) return { status: "known", createdNow: false, offStatus: "", product: ex, mergeSuggestion: null, unmatched: [] };
    }
    throw e;
  }
  if (status === "found" && pre?.image_url) {
    try { await setImage(h, p.id, await off.fetchImage(pre.image_url)); } catch (e) { console.warn("off image", p.id, String(e)); }
  }
  const out: BarcodeOutcome = {
    status: status === "found" ? "created" : "created_minimal", createdNow: true, offStatus: status, product: p, mergeSuggestion: null, unmatched: [],
  };
  out.mergeSuggestion = barcodeNameMatch(h, p);
  out.product = getProductRow(h, p.id)!;
  try { out.unmatched = unmatchedLinesFor(h, p.id, 14).slice(0, 5); } catch { /* best effort */ }
  return out;
}

/** A receipt-born product (no barcode) that is probably the same thing: stored as suggested_merge_id, reason barcode_name_match. */
function barcodeNameMatch(h: Household, p: ProductRow): SuggestedMerge | null {
  for (const c of matchSearch(h.db, p.name, 0, 20, REVIEW_SCORE)) {
    if (c.productId === p.id) continue;
    const o = getProductRow(h, c.productId);
    if (!o || o.barcode !== null || o.created_via === "barcode") continue;
    const [a, b] = p.id < o.id ? [p.id, o.id] : [o.id, p.id];
    if (h.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM product_distinct WHERE a_id = ? AND b_id = ?", a, b)!.n > 0) continue;
    setReview(h, p.id, 1, ReasonBarcodeName, o.id, now());
    return { product_id: o.id, name: o.name, name_en: o.name_en ?? "", brand: o.brand ?? "", score: c.score };
  }
  return null;
}

function setReview(h: Household, id: number, needs: number, reason: string | null, suggested: number | null, at: string) {
  h.db.run("UPDATE products SET needs_review = ?, review_reason = ?, suggested_merge_id = ?, updated_at = ? WHERE id = ?", needs, reason, suggested, at, id);
}

/** Retry Open Food Facts for a product with a barcode. Fills only empty fields; a typed name is never replaced. */
export async function refresh(h: Household, id: number): Promise<{ p: ProductRow; status: string }> {
  let p = getProductRow(h, id);
  if (!p) throw notFound();
  if (p.barcode === null) throw aInvalid("this product has no barcode");
  let pre: off.OffProduct | null = null;
  try { pre = await off.lookup(p.barcode, OFF_TIMEOUT_MS); } catch (e) {
    const at = now();
    if (e instanceof off.OffNotFound) {
      if (p.review_reason === ReasonOFFUnavailable) setReview(h, id, 1, ReasonBarcodeMinimal, null, at);
      return { p: getProductRow(h, id)!, status: "not_found" };
    }
    return { p, status: "unavailable" };
  }
  const info = pre;
  const cur = p;
  const at = now();
  h.db.tx(() => {
    if (cur.name.startsWith("Unknown product ") && info.name !== "") h.db.run("UPDATE products SET name = ?, updated_at = ? WHERE id = ?", info.name, at, id);
    let brand = cur.brand, netQ = cur.net_quantity, netU = cur.net_unit, offCode = cur.off_code, cat = cur.category_id, catSrc = cur.category_source;
    if (brand === null && info.brand) brand = info.brand;
    if (netQ === null && info.net_quantity !== undefined) { netQ = info.net_quantity; netU = info.net_unit ?? null; }
    if (offCode === null) offCode = cur.barcode;
    if (cat === null) {
      const c = offCategory(info.category_hint);
      if (c) { const cid = categoryIdByName(h.db, c); if (cid) { cat = cid; catSrc = "off"; } }
    }
    h.db.run(
      `UPDATE products SET barcode = ?, brand = ?, image_path = ?, net_quantity = ?, net_unit = ?, off_code = ?, category_id = ?, category_source = ?, updated_at = ? WHERE id = ?`,
      cur.barcode, brand, cur.image_path, netQ, netU, offCode, cat, catSrc, at, id);
    if (info.name_en && cur.name_en_source === null) {
      h.db.run("UPDATE products SET name_en = ?, name_en_source = 'openfoodfacts' WHERE id = ?", info.name_en, id);
    }
    if (!getNutrition(h, id) && info.nutrition) upsertOffNutrition(h, id, info.nutrition);
    // the reason is answered once the details are in
    if (cur.review_reason === ReasonOFFUnavailable || cur.review_reason === ReasonBarcodeMinimal) {
      if (cat === null) setReview(h, id, 1, ReasonNoCategory, cur.suggested_merge_id, at);
      else setReview(h, id, 0, null, cur.suggested_merge_id, at);
    }
  });
  if (p.image_path === null && info.image_url) {
    try { await setImage(h, id, await off.fetchImage(info.image_url)); } catch { /* best effort */ }
  }
  p = getProductRow(h, id)!;
  return { p, status: "found" };
}

// ---- review queue (§4.4) ----
export interface SourceLine { line_id: number; receipt_id: number; raw_text: string; shop_name: string; purchased_at: string; line_total_cents: number }
export interface QueueItem { product: ProductRow; reason: string; suggestedMerge: SuggestedMerge | null; sourceLineCount: number; sourceLines: SourceLine[] }
export interface Queue { total: number; counts: Record<string, number>; items: QueueItem[] }

export function suggestedMergeFor(h: Household, p: ProductRow): SuggestedMerge | null {
  if (p.suggested_merge_id === null) return null;
  const sp = getProductRow(h, p.suggested_merge_id);
  if (!sp) return null;
  return { product_id: sp.id, name: sp.name, name_en: sp.name_en ?? "", brand: sp.brand ?? "", score: similarity(p.name, sp.name) };
}

export function reviewQueue(h: Household, limit: number, offset: number, reason: string): Queue {
  const out: Queue = { total: 0, counts: {}, items: [] };
  for (const r of REASONS) out.counts[r] = 0;
  for (const r of h.db.all<{ reason: string; n: number }>(
    "SELECT CAST(COALESCE(review_reason, '') AS TEXT) AS reason, COUNT(*) AS n FROM products WHERE needs_review = 1 AND deleted_at IS NULL GROUP BY review_reason")) {
    out.counts[r.reason] = r.n;
    out.total += r.n;
  }
  if (reason !== "" && !REASONS.includes(reason)) throw aInvalid(`unknown reason "${reason}"`);
  if (limit <= 0) return out;
  const rsn = reason === "" ? null : reason;
  const ps = h.db.all<ProductRow>(
    `SELECT p.* FROM products p WHERE p.needs_review = 1 AND p.deleted_at IS NULL AND (? IS NULL OR p.review_reason = ?)
     ORDER BY CASE p.review_reason WHEN 'near_match' THEN 1 WHEN 'barcode_name_match' THEN 2 WHEN 'odd_name' THEN 3
              WHEN 'no_category' THEN 4 WHEN 'barcode_minimal' THEN 5 ELSE 6 END, p.id DESC
     LIMIT ? OFFSET ?`, rsn, rsn, limit, offset);
  for (const p of ps) {
    const it: QueueItem = { product: p, reason: p.review_reason ?? "", suggestedMerge: suggestedMergeFor(h, p), sourceLineCount: 0, sourceLines: [] };
    it.sourceLineCount = h.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM receipt_lines WHERE product_id = ? AND kind = 'item'", p.id)!.n;
    for (const l of h.db.all<{ line_id: number; receipt_id: number; raw_text: string; line_total_cents: number; shop_name: string; purchased_at: string | null; created_at: string }>(
      `SELECT l.id AS line_id, l.receipt_id, l.raw_text, l.line_total_cents, CAST(COALESCE(s.name, 'Unassigned') AS TEXT) AS shop_name, r.purchased_at, r.created_at
       FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id LEFT JOIN shops s ON s.id = r.shop_id
       WHERE l.product_id = ? AND l.kind = 'item' ORDER BY COALESCE(r.purchased_at, r.created_at) DESC, l.id DESC LIMIT 3`, p.id)) {
      it.sourceLines.push({ line_id: l.line_id, receipt_id: l.receipt_id, raw_text: l.raw_text, shop_name: l.shop_name, purchased_at: l.purchased_at ?? l.created_at, line_total_cents: l.line_total_cents });
    }
    out.items.push(it);
  }
  return out;
}

export interface ReviewInput { action: string; category_id?: number | null; name?: string | null; into_product_id?: number | null }
export interface MergeResult {
  mergeId: number; kind: string; product: ProductRow; mergedAway?: { id: number; name: string }; linesMoved: number; aliasesMoved: number;
}
export interface ReviewResult { product: ProductRow; merge?: MergeResult; discard?: MergeResult }

export function review(h: Household, id: number, in_: ReviewInput): ReviewResult {
  return h.db.tx(() => {
    const p = getProductRow(h, id);
    if (!p) throw notFound();
    if (p.needs_review === 0) throw aConflict("this product is no longer waiting for review");
    const at = now();
    const clear = (pid: number) => setReview(h, pid, 0, null, null, at);
    const res: ReviewResult = { product: p };
    switch (in_.action) {
      case "accept": {
        if (in_.category_id != null) {
          if (!h.db.one("SELECT 1 FROM categories WHERE id = ? AND deleted_at IS NULL", in_.category_id)) throw aInvalid(`category ${in_.category_id} does not exist`);
          h.db.run("UPDATE products SET category_id = ?, category_source = 'manual', updated_at = ? WHERE id = ?", in_.category_id, at, id);
        }
        if (in_.name != null && in_.name.trim() !== "") {
          const name = in_.name.trim();
          h.db.run("UPDATE products SET name = ?, updated_at = ? WHERE id = ?", name, at, id);
          if (p.name_en_source !== "manual" && p.name_en_source !== "openfoodfacts") {
            const t = autoEnglish(h.db, name);
            h.db.run("UPDATE products SET name_en = ?, name_en_source = ? WHERE id = ?", t?.en ?? null, t?.source ?? null, id);
          }
        }
        clear(id);
        break;
      }
      case "keep_separate": {
        if (p.suggested_merge_id !== null) {
          const [a, b] = id < p.suggested_merge_id ? [id, p.suggested_merge_id] : [p.suggested_merge_id, id];
          h.db.run("INSERT INTO product_distinct (a_id, b_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", a, b, at);
        }
        clear(id);
        break;
      }
      case "merge": {
        let other = p.suggested_merge_id ?? 0;
        if (in_.into_product_id != null) other = in_.into_product_id;
        if (other === 0) throw aInvalid("no product to merge with: pass into_product_id");
        let from = id, into = other;
        if (p.review_reason === ReasonBarcodeName) { from = other; into = id; } // the barcode product on the card survives
        const m = mergeTx(h, from, into);
        if (m.product.id === id) { // the card survived: its question is answered unless it still has no category
          if (m.product.category_id === null) setReview(h, id, 1, ReasonNoCategory, null, at);
          else clear(id);
          m.product = getProductRow(h, id)!;
        }
        res.merge = m;
        res.product = m.product;
        return res;
      }
      case "discard": {
        res.discard = discardTx(h, p);
        res.product = p;
        return res;
      }
      default: throw aInvalid("action must be accept, merge, keep_separate or discard");
    }
    res.product = getProductRow(h, id)!;
    return res;
  });
}

// ---- merge / discard / split / undo ----
interface ReviewBefore { needs_review: number; reason: string; suggested: number; barcode: string }
interface Filled {
  barcode?: string; brand?: string; image_path?: string; net_quantity?: number; net_unit?: string; off_code?: string;
  category_id?: number; category_source?: string; nutrition?: boolean; name_en?: string; name_en_source?: string; prev_name_en?: string; prev_name_en_source?: string;
}

const reviewOf = (p: ProductRow): ReviewBefore => ({ needs_review: p.needs_review, reason: p.review_reason ?? "", suggested: p.suggested_merge_id ?? 0, barcode: p.barcode ?? "" });

const lineIdsOf = (h: Household, productId: number) => h.db.all<{ id: number }>("SELECT id FROM receipt_lines WHERE product_id = ? ORDER BY id", productId).map((r) => r.id);
const moveLineIfLinked = (h: Household, id: number, to: number | null, expected: number | null) =>
  h.db.run("UPDATE receipt_lines SET product_id = ? WHERE id = ? AND product_id IS ?", to, id, expected).rowsWritten;
const moveAliasIfOwned = (h: Household, id: number, to: number, expected: number) =>
  h.db.run("UPDATE product_aliases SET product_id = ? WHERE id = ? AND product_id = ?", to, id, expected).rowsWritten;

function clearSuggestionsPointingAt(h: Household, id: number, at: string) {
  h.db.run(
    `UPDATE products SET needs_review = CASE WHEN review_reason = 'near_match' THEN 0 ELSE needs_review END,
                         review_reason = CASE WHEN review_reason = 'near_match' THEN NULL ELSE review_reason END,
                         suggested_merge_id = NULL, updated_at = ? WHERE suggested_merge_id = ?`, at, id);
}

function insertMerge(h: Household, v: { from: number; into: number | null; lineIds: unknown; aliasIds: unknown; aliasRows: unknown; before: unknown; review: unknown; kind: string; at: string }): number {
  return h.db.insert(
    `INSERT INTO product_merges (from_product_id, into_product_id, line_ids, alias_ids, alias_rows, into_fields_before, from_review_before, kind, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    v.from, v.into, JSON.stringify(v.lineIds), JSON.stringify(v.aliasIds), JSON.stringify(v.aliasRows), JSON.stringify(v.before), JSON.stringify(v.review), v.kind, v.at);
}

/** Makes `from` disappear into `into`: lines and aliases move over, empty fields of `into` are filled from `from`. Reversible. */
export function merge(h: Household, fromId: number, intoId: number): MergeResult {
  return h.db.tx(() => mergeTx(h, fromId, intoId));
}

function mergeTx(h: Household, fromId: number, intoId: number): MergeResult {
  if (fromId === intoId) throw aInvalid("a product cannot be merged into itself");
  const from = getProductRow(h, fromId);
  if (!from) throw notFound();
  const into = getProductRow(h, intoId);
  if (!into) throw notFound();
  if (from.barcode !== null && into.barcode !== null && from.barcode !== into.barcode) throw ErrDifferentBarcodes();
  const at = now();

  const lineIds = lineIdsOf(h, fromId);
  const aliases = h.db.all<{ id: number }>("SELECT id FROM product_aliases WHERE product_id = ? ORDER BY id", fromId);
  for (const id of lineIds) moveLineIfLinked(h, id, intoId, fromId);
  const aliasIds: number[] = [];
  for (const a of aliases) { moveAliasIfOwned(h, a.id, intoId, fromId); aliasIds.push(a.id); }

  // free the barcode (UNIQUE) before it is copied over
  h.db.run(
    `UPDATE products SET deleted_at = ?, merged_into_id = ?, barcode = NULL, needs_review = 0, review_reason = NULL, suggested_merge_id = NULL, updated_at = ? WHERE id = ?`,
    at, intoId, at, fromId);
  clearSuggestionsPointingAt(h, fromId, at);

  const f: Filled = {};
  let { barcode, brand, image_path, net_quantity, net_unit, off_code, category_id, category_source } = into;
  if (into.barcode === null && from.barcode !== null) { barcode = from.barcode; f.barcode = from.barcode; }
  if (into.brand === null && from.brand !== null) { brand = from.brand; f.brand = from.brand; }
  if (into.image_path === null && from.image_path !== null) { image_path = from.image_path; f.image_path = from.image_path; }
  if (into.net_quantity === null && from.net_quantity !== null) {
    net_quantity = from.net_quantity; net_unit = from.net_unit; f.net_quantity = from.net_quantity; f.net_unit = from.net_unit ?? "";
  }
  if (into.off_code === null && from.off_code !== null) { off_code = from.off_code; f.off_code = from.off_code; }
  if (into.category_id === null && from.category_id !== null) { category_id = from.category_id; category_source = from.category_source; f.category_id = from.category_id; f.category_source = from.category_source ?? ""; }
  h.db.run(
    `UPDATE products SET barcode = ?, brand = ?, image_path = ?, net_quantity = ?, net_unit = ?, off_code = ?, category_id = ?, category_source = ?, updated_at = ? WHERE id = ?`,
    barcode, brand, image_path, net_quantity, net_unit, off_code, category_id, category_source, at, intoId);
  if (!getNutrition(h, intoId)) {
    const n = getNutrition(h, fromId);
    if (n) {
      h.db.run(
        `INSERT INTO nutrition (product_id, per, energy_kcal, fat, saturated_fat, carbs, sugars, fibre, protein, salt, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        intoId, n.per, n.energy_kcal, n.fat, n.saturated_fat, n.carbs, n.sugars, n.fibre, n.protein, n.salt, n.source);
      f.nutrition = true;
    }
  }
  // a name_en typed by the user wins over anything else
  if (from.name_en_source === "manual" && into.name_en_source !== "manual") {
    h.db.run("UPDATE products SET name_en = ?, name_en_source = ? WHERE id = ?", from.name_en, from.name_en_source, intoId);
    f.name_en = from.name_en ?? ""; f.name_en_source = from.name_en_source;
    f.prev_name_en = into.name_en ?? ""; f.prev_name_en_source = into.name_en_source ?? "";
  }
  const mergeId = insertMerge(h, { from: fromId, into: intoId, lineIds, aliasIds, aliasRows: [], before: f, review: reviewOf(from), kind: "merge", at });
  return { mergeId, kind: "merge", product: getProductRow(h, intoId)!, mergedAway: { id: from.id, name: from.name }, linesMoved: lineIds.length, aliasesMoved: aliasIds.length };
}

/** Soft-deletes an auto-created product, unlinks its lines and removes its aliases. Products made by hand cannot be discarded. */
function discardTx(h: Household, p: ProductRow): MergeResult {
  const id = p.id;
  if (p.created_via === "manual") throw aInvalid("a product you made yourself cannot be discarded");
  const at = now();
  const lineIds = lineIdsOf(h, id);
  for (const lid of lineIds) moveLineIfLinked(h, lid, null, id);
  const aliases = h.db.all<AliasJson & Record<string, unknown>>("SELECT * FROM product_aliases WHERE product_id = ? ORDER BY id", id);
  const aliasIds = aliases.map((a) => a.id);
  for (const a of aliases) h.db.run("DELETE FROM product_aliases WHERE id = ?", a.id);
  h.db.run(
    `UPDATE products SET deleted_at = ?, barcode = NULL, needs_review = 0, review_reason = NULL, suggested_merge_id = NULL, updated_at = ? WHERE id = ?`, at, at, id);
  clearSuggestionsPointingAt(h, id, at);
  const mergeId = insertMerge(h, { from: id, into: null, lineIds, aliasIds, aliasRows: aliases, before: {}, review: reviewOf(p), kind: "discard", at });
  return { mergeId, kind: "discard", product: p, linesMoved: lineIds.length, aliasesMoved: aliasIds.length };
}

interface AliasJson { id: number; shop_id: unknown; norm_text: string; product_id: number; created_at: string }
/** Go marshalled sql.NullInt64 as {"Int64":..,"Valid":..}; accept both that and a plain number or null. */
function nullInt(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return v;
  if (typeof v === "object") { const o = v as { Int64?: number; Valid?: boolean }; return o.Valid ? (o.Int64 ?? null) : null; }
  return null;
}

export interface UndoResult { kind: string; product: ProductRow; into: ProductRow; linesRestored: number; linesSkipped: number }

/** Reverses a merge, discard or split recorded in product_merges. Exact for 30 days; relinked lines are left alone and counted as skipped. */
export function undo(h: Household, mergeId: number): UndoResult {
  return h.db.tx(() => {
    const m = h.db.one<{ id: number; from_product_id: number; into_product_id: number | null; line_ids: string; alias_ids: string; alias_rows: string; into_fields_before: string; from_review_before: string; kind: string; created_at: string; undone_at: string | null }>(
      "SELECT * FROM product_merges WHERE id = ?", mergeId);
    if (!m) throw notFound();
    if (m.undone_at) throw aConflict("already undone");
    const created = Date.parse(m.created_at);
    if (Date.now() - created > UNDO_WINDOW_DAYS * 86400000) throw aConflict(`older than ${UNDO_WINDOW_DAYS} days`);
    const at = now();
    let lineIds: number[], aliasIds: number[], rb: Partial<ReviewBefore>;
    try { lineIds = JSON.parse(m.line_ids); aliasIds = JSON.parse(m.alias_ids); rb = JSON.parse(m.from_review_before); } catch (e) {
      throw new Error(`merge ${mergeId} has unreadable undo data: ${e}`);
    }
    const markUndone = () => h.db.run("UPDATE product_merges SET undone_at = ? WHERE id = ?", at, mergeId);
    const moveLines = (expected: number | null, to: number | null) => {
      let moved = 0, skipped = 0;
      for (const id of lineIds) (moveLineIfLinked(h, id, to, expected) > 0 ? moved++ : skipped++);
      return { moved, skipped };
    };
    const res = { kind: m.kind, linesRestored: 0, linesSkipped: 0 } as UndoResult;

    switch (m.kind) {
      case "merge": {
        const intoId = m.into_product_id!;
        clearFilled(h, intoId, JSON.parse(m.into_fields_before) as Filled, at);
        restoreProductRow(h, m.from_product_id, rb, at);
        const mv = moveLines(intoId, m.from_product_id);
        res.linesRestored = mv.moved; res.linesSkipped = mv.skipped;
        for (const aid of aliasIds) moveAliasIfOwned(h, aid, m.from_product_id, intoId);
        res.into = getProductRow(h, intoId)!;
        break;
      }
      case "discard": {
        restoreProductRow(h, m.from_product_id, rb, at);
        const mv = moveLines(null, m.from_product_id);
        res.linesRestored = mv.moved; res.linesSkipped = mv.skipped;
        for (const a of JSON.parse(m.alias_rows) as AliasJson[]) {
          h.db.run("INSERT OR IGNORE INTO product_aliases (id, shop_id, norm_text, product_id, created_at) VALUES (?, ?, ?, ?, ?)", a.id, nullInt(a.shop_id), a.norm_text, a.product_id, a.created_at);
        }
        break;
      }
      case "split": {
        // from = the new product, into = the product the lines came from
        const intoId = m.into_product_id!;
        const mv = moveLines(m.from_product_id, intoId);
        res.linesRestored = mv.moved; res.linesSkipped = mv.skipped;
        for (const aid of aliasIds) moveAliasIfOwned(h, aid, intoId, m.from_product_id);
        h.db.run(
          `UPDATE products SET deleted_at = ?, barcode = NULL, needs_review = 0, review_reason = NULL, suggested_merge_id = NULL, updated_at = ? WHERE id = ?`, at, at, m.from_product_id);
        const p = getProductRow(h, intoId)!;
        res.product = p; res.into = p;
        markUndone();
        return res;
      }
    }
    res.product = getProductRow(h, m.from_product_id)!;
    if (m.kind === "discard") res.into = res.product;
    markUndone();
    return res;
  });
}

function restoreProductRow(h: Household, id: number, rb: Partial<ReviewBefore>, at: string) {
  h.db.run(
    `UPDATE products SET deleted_at = NULL, merged_into_id = NULL, barcode = ?, needs_review = ?, review_reason = ?, suggested_merge_id = ?, updated_at = ? WHERE id = ?`,
    rb.barcode ? rb.barcode : null, rb.needs_review ?? 0, rb.reason ? rb.reason : null, rb.suggested ? rb.suggested : null, at, id);
}

/** Empties the fields a merge copied into `into`, if they still hold the copied value. */
function clearFilled(h: Household, intoId: number, f: Filled, at: string) {
  const p = getProductAny(h, intoId);
  if (!p) throw new Error("merge target is gone");
  let { barcode, brand, image_path, net_quantity, net_unit, off_code, category_id, category_source } = p;
  if (f.barcode && p.barcode === f.barcode) barcode = null;
  if (f.brand && p.brand === f.brand) brand = null;
  if (f.image_path && p.image_path === f.image_path) image_path = null;
  if (f.net_quantity !== undefined && p.net_quantity === f.net_quantity) { net_quantity = null; net_unit = null; }
  if (f.off_code && p.off_code === f.off_code) off_code = null;
  if (f.category_id && p.category_id === f.category_id) { category_id = null; category_source = null; }
  h.db.run(
    `UPDATE products SET barcode = ?, brand = ?, image_path = ?, net_quantity = ?, net_unit = ?, off_code = ?, category_id = ?, category_source = ?, updated_at = ? WHERE id = ?`,
    barcode, brand, image_path, net_quantity, net_unit, off_code, category_id, category_source, at, intoId);
  if (f.nutrition) h.db.run("DELETE FROM nutrition WHERE product_id = ?", intoId);
  if (f.name_en && p.name_en === f.name_en) {
    h.db.run("UPDATE products SET name_en = ?, name_en_source = ? WHERE id = ?", f.prev_name_en || null, f.prev_name_en_source || null, intoId);
  }
}

/** Gives one receipt line its own product (see Go Split). A new manual product takes it and its same-text siblings. Reversible. */
export function split(h: Household, lineId: number, name: string): MergeResult {
  return h.db.tx(() => {
    const line = h.db.one<LineRow>("SELECT * FROM receipt_lines WHERE id = ?", lineId);
    if (!line) throw notFound();
    if (line.kind !== "item") throw aInvalid("only item lines can be split into a product");
    if (line.product_id === null) throw notFound();
    const rec = h.db.one<ReceiptRow>("SELECT * FROM receipts WHERE id = ?", line.receipt_id);
    if (!rec) throw notFound();
    const old = line.product_id;
    const c = cleanLine(h.db, line.raw_text);
    name = name.trim();
    if (name === "") name = c.name;
    if (name === "") name = line.raw_text.trim();
    const at = now();
    const np = insertProduct(h, { name, createdVia: "manual", noReview: true }, at);
    const ids = h.db.all<{ id: number }>(
      `SELECT l.id FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
       WHERE l.product_id = ? AND l.norm_text = ? AND r.shop_id IS ?`, old, line.norm_text, rec.shop_id).map((r) => r.id);
    if (!ids.includes(lineId)) ids.push(lineId);
    for (const id of ids) moveLineIfLinked(h, id, np.id, old);
    const aliases = h.db.all<{ id: number }>(
      "SELECT id FROM product_aliases WHERE product_id = ? AND shop_id IS ? AND norm_text IN (?, ?)", old, rec.shop_id, line.norm_text, c.norm);
    const aliasIds: number[] = [];
    for (const a of aliases) { moveAliasIfOwned(h, a.id, np.id, old); aliasIds.push(a.id); }
    const mergeId = insertMerge(h, { from: np.id, into: old, lineIds: ids, aliasIds, aliasRows: [], before: {}, review: {}, kind: "split", at });
    return { mergeId, kind: "split", product: np, linesMoved: ids.length, aliasesMoved: aliasIds.length };
  });
}

// ---- backfill ----
export interface BackfillState {
  state: string; dry_run: boolean; receipts_total: number; receipts_done: number; linked: number; created: number; needs_review: number;
  skipped_receipt_ids?: number[]; error?: string; created_names: string[]; names_truncated?: boolean; lines_skipped: number;
  started_at?: string; finished_at?: string; eligible_receipts?: number;
}
const emptyState = (state = "idle"): BackfillState => ({
  state, dry_run: false, receipts_total: 0, receipts_done: 0, linked: 0, created: 0, needs_review: 0, created_names: [], lines_skipped: 0,
});

function loadBackfill(h: Household): BackfillState {
  const v = h.db.one<{ value: string }>("SELECT value FROM settings WHERE key = ?", BACKFILL_SETTING)?.value;
  if (!v) return emptyState();
  try { return { ...emptyState(), ...(JSON.parse(v) as BackfillState) }; } catch { return emptyState(); }
}
function saveBackfill(h: Household, st: BackfillState) {
  const o = { ...st };
  if (!o.skipped_receipt_ids?.length) delete o.skipped_receipt_ids;
  if (!o.error) delete o.error;
  if (!o.names_truncated) delete o.names_truncated;
  if (!o.started_at) delete o.started_at;
  if (!o.finished_at) delete o.finished_at;
  delete o.eligible_receipts;
  h.db.run(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    BACKFILL_SETTING, JSON.stringify(o), now());
}

function addNames(st: BackfillState, lines: LineOutcome[]) {
  for (const l of lines) {
    if (l.action !== "created") continue;
    if (st.created_names.length >= MAX_NAMES) { st.names_truncated = true; return; }
    st.created_names.push(l.product_name ?? "");
  }
}

/** Confirmed receipts with at least one item line a load would act on (odd rows and discarded lines do not count). */
function eligibleReceipts(h: Household): number {
  try {
    const rows = h.db.all<{ id: number; receipt_id: number; raw_text: string }>(
      `SELECT l.id, l.receipt_id, l.raw_text FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
       WHERE r.status = 'ok' AND r.confirmed_at IS NOT NULL AND l.kind = 'item' AND l.product_id IS NULL AND l.user_edited = 0`);
    const discarded = discardedLines(h);
    const seen = new Set<number>();
    for (const l of rows) {
      if (seen.has(l.receipt_id) || discarded.has(l.id)) continue;
      const c = cleanLine(h.db, l.raw_text);
      if (!c.skip && c.norm !== "") seen.add(l.receipt_id);
    }
    return seen.size;
  } catch { return 0; }
}

export function getBackfill(h: Household): BackfillState {
  const st = loadBackfill(h);
  if (!st.created_names) st.created_names = [];
  st.eligible_receipts = eligibleReceipts(h);
  return st;
}

/** Queues the backfill job. Refused while AUTO_PRODUCTS is off and while one is running. */
export function startBackfill(h: Household, dry: boolean, skip: number[]): number {
  requireEnabled(h);
  if (loadBackfill(h).state === "running") throw aConflict("a backfill is already running");
  const total = h.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM receipts WHERE status = 'ok' AND confirmed_at IS NOT NULL")!.n;
  saveBackfill(h, { ...emptyState("running"), dry_run: dry, receipts_total: total, skipped_receipt_ids: skip, started_at: now() });
  return enqueueJob(h, JOB_BACKFILL, { dry_run: dry, skip_receipt_ids: skip });
}

/**
 * Links or creates products for confirmed receipts, oldest first (the earliest spelling becomes the product name).
 * A real run does BACKFILL_CHUNK receipts per job and queues itself again (progress is saved, a Worker invocation has
 * little CPU); a dry run counts everything in one transaction that is rolled back, so later receipts see the products
 * earlier ones would have created.
 */
export async function runBackfillStep(h: Household, dry: boolean, skip: number[]): Promise<void> {
  let st = loadBackfill(h);
  if (st.state !== "running" || st.dry_run !== dry) st = { ...emptyState("running"), dry_run: dry, started_at: now() };
  const ids = h.db.all<{ id: number }>(
    `SELECT id FROM receipts WHERE status = 'ok' AND confirmed_at IS NOT NULL AND id > 0 ORDER BY COALESCE(purchased_at, created_at), id`)
    .map((r) => r.id).filter((id) => !skip.includes(id));
  st.receipts_total = ids.length;
  st.skipped_receipt_ids = skip;

  const take = (r: Stats) => {
    st.linked += r.linked; st.created += r.created; st.needs_review += r.needs_review; st.lines_skipped += r.skipped;
    addNames(st, r.lines);
  };
  if (dry) {
    st = { ...emptyState("running"), dry_run: true, receipts_total: ids.length, skipped_receipt_ids: skip, started_at: st.started_at };
    dryRun(h, () => {
      ids.forEach((id, i) => {
        try { take(processReceiptNow(h, id, "backfill")); } catch (e) { if (!(e instanceof ApiError && e.status === 404)) throw e; }
        st.receipts_done = i + 1;
      });
    });
  } else {
    const end = Math.min(ids.length, st.receipts_done + BACKFILL_CHUNK);
    for (let i = st.receipts_done; i < end; i++) {
      try { take(processReceipt(h, ids[i]!, "backfill")); } catch (e) { if (!(e instanceof ApiError && e.status === 404)) throw e; } // deleted while the run was going
      st.receipts_done = i + 1;
    }
    if (st.receipts_done < ids.length) { saveBackfill(h, st); enqueueJob(h, JOB_BACKFILL, { dry_run: dry, skip_receipt_ids: skip }); return; }
  }
  st.state = "done"; st.finished_at = now();
  saveBackfill(h, st);
}
