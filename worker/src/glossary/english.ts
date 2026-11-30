/**
 * English product names: status, the household's taught words (glossary), re-translation when the glossary
 * changes, previews and the "needs English" queue. Port of api/internal/english.
 *
 * Other modules use `glossaryFor(h.db)` to translate with this household's taught words, `statusFor` /
 * `productStatus` to classify a name, and `autoName` for what an automatic product is stored as.
 */
import type { Db } from "../db";
import { now, ts } from "../db";
import { ApiError } from "../http";
import { Glossary, key as termKey, resultOk, resultStatus, StatusMissing, StatusPartial, type Result, type Span, type Term } from "./translate";

const glossaries = new WeakMap<Db, Glossary>();

/** The household's taught words, loaded from the database on first use and kept until a term changes. */
export function glossaryFor(db: Db): Glossary {
  let g = glossaries.get(db);
  if (!g) {
    g = new Glossary();
    glossaries.set(db, g);
    loadTerms(db, g);
  }
  return g;
}

interface TermRow { dutch: string; english: string | null; keep_as_is: number; updated_at: string }

function loadTerms(db: Db, g: Glossary) {
  const m = new Map<string, Term>();
  for (const r of db.all<TermRow>("SELECT * FROM glossary_terms ORDER BY dutch")) {
    m.set(r.dutch, { english: r.english ?? "", keepAsIs: r.keep_as_is !== 0 });
  }
  g.set(m);
}

// ---------------------------------------------------------------- status

export interface Status { status: string; unknown: Span[] }

/** Classify a translation result for the UI: spans over name_en (partial) or the input (missing). */
export function statusFor(r: Result): Status {
  const status = resultStatus(r);
  return { status, unknown: status === StatusPartial ? r.unknown : status === StatusMissing ? r.unknownInput : [] };
}

/** A product's English name status. Manual / openfoodfacts names report their source. */
export function productStatus(db: Db, p: { name: string; name_en_source: string | null }): Status {
  if (p.name_en_source && p.name_en_source !== "dictionary") return { status: p.name_en_source, unknown: [] };
  return statusFor(glossaryFor(db).translate(p.name));
}

export interface LineGloss { text_en: string | null; status: string; unknown: Span[] }

/** English rendering of a receipt line (computed, not stored). */
export function gloss(db: Db, rawText: string): LineGloss {
  const r = glossaryFor(db).translate(rawText);
  const g: LineGloss = { text_en: null, status: resultStatus(r), unknown: [] };
  if (resultOk(r)) {
    g.text_en = r.text;
    if (!r.complete) g.unknown = r.unknown;
    return g;
  }
  g.unknown = r.unknownInput;
  return g;
}

/** What an automatic product gets stored as. */
export function autoName(r: Result): { name_en: string | null; name_en_source: string | null } {
  return resultOk(r) ? { name_en: r.text, name_en_source: "dictionary" } : { name_en: null, name_en_source: null };
}

interface TransRow { id: number; name: string; name_en: string | null; name_en_source: string | null }
const forTranslation = (db: Db) =>
  db.all<TransRow>(
    "SELECT id, name, name_en, name_en_source FROM products WHERE deleted_at IS NULL AND (name_en_source IS NULL OR name_en_source = 'dictionary') ORDER BY id",
  );

/** Refresh every automatic English name with the current glossary; returns how many changed. */
export function retranslate(db: Db): number {
  const g = glossaryFor(db);
  let n = 0;
  for (const r of forTranslation(db)) {
    const a = autoName(g.translate(r.name));
    if (a.name_en === r.name_en && a.name_en_source === r.name_en_source) continue;
    db.run("UPDATE products SET name_en = ?, name_en_source = ? WHERE id = ?", a.name_en, a.name_en_source, r.id);
    n++;
  }
  return n;
}

// ----------------------------------------------------------------- terms

export interface TermInput { english: string; keepAsIs: boolean }

const invalid = (m: string) => new ApiError(400, "invalid input", "invalid input: " + m);

/** Validate a single word and return its glossary key. */
export function normaliseKey(word: string): string {
  const k = termKey(word);
  if (k === "" || /\s/u.test(k)) throw invalid("teach one word at a time");
  if (!/\p{L}/u.test(k)) throw invalid(`${JSON.stringify(word)} has no letters`);
  return k;
}

function validate(i: TermInput): TermInput {
  const english = i.english.trim();
  if (i.keepAsIs) return { english: "", keepAsIs: true };
  if (english === "") throw invalid("give the English or keep_as_is");
  if (new TextEncoder().encode(english).length > 80) throw invalid("english is too long");
  return { english, keepAsIs: false };
}

export interface TermOut { dutch: string; english: string; keepAsIs: boolean; productsCount: number; updatedAt: string }

const termFrom = (r: TermRow): TermOut => ({
  dutch: r.dutch, english: r.english ?? "", keepAsIs: r.keep_as_is !== 0, productsCount: 0, updatedAt: r.updated_at,
});

/** Each folded word -> number of products whose Dutch name contains it. */
function wordCounts(db: Db): Map<string, number> {
  const counts = new Map<string, number>();
  for (const r of db.all<{ name: string }>("SELECT name FROM products WHERE deleted_at IS NULL")) {
    const seen = new Set<string>();
    for (const w of r.name.split(/\s+/).filter(Boolean)) {
      const k = termKey(w);
      if (k !== "" && !seen.has(k)) { seen.add(k); counts.set(k, (counts.get(k) ?? 0) + 1); }
    }
  }
  return counts;
}

/** name + status of every automatic product, to count what a glossary change touched. */
function snapshot(db: Db): Map<number, string> {
  const g = glossaryFor(db);
  const m = new Map<number, string>();
  for (const r of forTranslation(db)) m.set(r.id, (r.name_en ?? "") + "\0" + resultStatus(g.translate(r.name)));
  return m;
}

function reload(db: Db, before: Map<number, string>): number {
  loadTerms(db, glossaryFor(db));
  retranslate(db);
  let n = 0;
  for (const [id, v] of snapshot(db)) if (before.get(id) !== v) n++;
  return n;
}

export function terms(db: Db): TermOut[] {
  const counts = wordCounts(db);
  return db.all<TermRow>("SELECT * FROM glossary_terms ORDER BY dutch").map((r) => ({ ...termFrom(r), productsCount: counts.get(r.dutch) ?? 0 }));
}

/** Save a term, re-translate; returns the term, its previous value (null if new) and how many products changed. */
export function teach(db: Db, word: string, input: TermInput): { term: TermOut; previous: TermOut | null; updated: number } {
  const k = normaliseKey(word);
  const i = validate(input);
  return db.tx(() => {
    const before = snapshot(db);
    const old = db.one<TermRow>("SELECT * FROM glossary_terms WHERE dutch = ?", k);
    db.run(
      `INSERT INTO glossary_terms (dutch, english, keep_as_is, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (dutch) DO UPDATE SET english = excluded.english, keep_as_is = excluded.keep_as_is, updated_at = excluded.updated_at`,
      k, i.english, i.keepAsIs ? 1 : 0, now(),
    );
    const row = db.one<TermRow>("SELECT * FROM glossary_terms WHERE dutch = ?", k)!;
    const updated = reload(db, before);
    const term = termFrom(row);
    term.productsCount = wordCounts(db).get(k) ?? 0;
    return { term, previous: old ? termFrom(old) : null, updated };
  });
}

/** Delete a term and re-translate; returns how many products changed. 404 when it was not taught. */
export function forget(db: Db, word: string): number {
  const k = normaliseKey(word);
  return db.tx(() => {
    const before = snapshot(db);
    if (db.run("DELETE FROM glossary_terms WHERE dutch = ?", k).rowsWritten === 0) throw new ApiError(404, "not found");
    return reload(db, before);
  });
}

// --------------------------------------------------------------- preview

export interface PreviewExample {
  product_id: number; name: string; name_en_before?: string; name_en_after?: string; status_after: string;
}

/** What teaching a term would do, without saving it. */
export function preview(db: Db, word: string, input: TermInput, examples: number): { affected: number; examples: PreviewExample[] } {
  const k = normaliseKey(word);
  const i = validate(input);
  const g = glossaryFor(db);
  let affected = 0;
  const out: PreviewExample[] = [];
  for (const r of forTranslation(db)) {
    const after = g.translateWith(r.name, k, { english: i.english, keepAsIs: i.keepAsIs });
    const a = autoName(after);
    const before = g.translate(r.name);
    if (a.name_en === r.name_en && a.name_en_source === r.name_en_source && resultStatus(after) === resultStatus(before)) continue;
    affected++;
    if (out.length < examples) {
      const ex: PreviewExample = { product_id: r.id, name: r.name, status_after: resultStatus(after) };
      if (r.name_en != null) ex.name_en_before = r.name_en;
      if (a.name_en != null) ex.name_en_after = a.name_en;
      out.push(ex);
    }
  }
  return { affected, examples: out };
}

// ------------------------------------------------------------------ todo

export interface TodoWord { word: string; key: string; products: number; lines: number; examples: string[] }
export interface TodoProduct {
  id: number; name: string; name_en: string | null; status: Status; shop_name: string | null; shop_chain: string | null; lastAt: string;
}

/** Unmatched receipt lines count for this long. */
const UNMATCHED_WINDOW_MS = 180 * 24 * 3600 * 1000;

/** The "needs English" queue: unknown words ranked by products then lines, and products needing English, newest bought first. */
export function todo(db: Db, limit: number, at: Date = new Date()) {
  const g = glossaryFor(db);
  const shops = new Map<number, { shop_name: string; shop_chain: string | null; at: string }>();
  for (const l of db.all<{ product_id: number; shop_name: string; shop_chain: string | null; at: string }>(
    `SELECT l.product_id AS product_id, CAST(COALESCE(s.name, '') AS TEXT) AS shop_name, s.chain AS shop_chain,
            CAST(MAX(COALESCE(r.purchased_at, r.created_at)) AS TEXT) AS at
     FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id LEFT JOIN shops s ON s.id = r.shop_id
     WHERE l.product_id IS NOT NULL GROUP BY l.product_id`,
  )) shops.set(l.product_id, l);

  const words = new Map<string, TodoWord>();
  const products: TodoProduct[] = [];
  for (const r of forTranslation(db)) {
    const res = g.translate(r.name);
    if (res.complete) continue;
    const l = shops.get(r.id);
    products.push({ id: r.id, name: r.name, name_en: r.name_en, status: statusFor(res), shop_name: l?.shop_name ?? null, shop_chain: l?.shop_chain ?? null, lastAt: l?.at ?? "" });
    const seen = new Set<string>();
    for (const sp of res.unknownInput) {
      if (seen.has(sp.key)) continue;
      seen.add(sp.key);
      let w = words.get(sp.key);
      if (!w) words.set(sp.key, (w = { word: sp.word, key: sp.key, products: 0, lines: 0, examples: [] }));
      w.products++;
      if (w.examples.length < 3) w.examples.push(r.name);
    }
  }

  const since = ts(new Date(at.getTime() - UNMATCHED_WINDOW_MS));
  for (const t of db.all<{ raw_text: string }>(
    `SELECT raw_text FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
     WHERE l.product_id IS NULL AND l.kind = 'item' AND COALESCE(r.purchased_at, r.created_at) >= ?`, since,
  )) {
    const seen = new Set<string>();
    for (const sp of g.translate(t.raw_text).unknownInput) {
      const w = words.get(sp.key);
      if (w && !seen.has(sp.key)) { seen.add(sp.key); w.lines++; }
    }
  }

  const ws = [...words.values()].sort((a, b) => b.products - a.products || b.lines - a.lines || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  products.sort((a, b) => (a.lastAt !== b.lastAt ? (a.lastAt > b.lastAt ? -1 : 1) : b.id - a.id));
  const out = { wordsLeft: ws.length, productsLeft: products.length, words: ws, products };
  if (limit > 0) { out.words = ws.slice(0, limit); out.products = products.slice(0, limit); }
  return out;
}

