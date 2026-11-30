/**
 * Fuzzy product matching: port of api/internal/match. Pure functions over plain data (no database).
 *
 * The Go Matcher ran SQL against the `search_fts` trigram index and then ranked in memory. Here the SQL stays with
 * the caller; this module provides the two pure halves around it:
 *   1. `searchPlan(text)` -> normalised text + the FTS5 MATCH string (or null = scan the table),
 *   2. `rankHits` / `finishCandidates` / `scoreAliasHits` -> ranking of the rows the caller fetched.
 * `search` / `suggest` / `searchAliases` below glue these together given the fetched rows.
 */

/** Lowercases and strips accents: "Crème Fraîche" -> "creme fraiche". (Go: Fold) */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{Mn}/gu, "").normalize("NFC").toLowerCase();
}

// Go's RE2 `\s` is [\t\n\f\r ]; JS `\s` also matches NBSP etc.
const nonWord = /[^a-z0-9%.,/ ]+/g;
const spaces = /[\t\n\f\r ]+/g;
const moneyToken = /(^|[\t\n\f\r ])-?€?\d+[.,]\d{2}-?([\t\n\f\r ]|$)/g;

/** Common receipt abbreviations, expanded so aliases and search line up. */
const abbreviations: Record<string, string> = {
  halfv: "halfvol", halfvolle: "halfvol", hv: "halfvol",
  vl: "vol", volle: "vol",
  ltr: "l", liter: "l",
  gr: "g", gram: "g",
  st: "stuks", stk: "stuks",
  "&": "en",
};

/** Long form of a known receipt abbreviation ("halfv" -> "halfvol"); `w` must already be folded. (Go: ExpandAbbreviation) */
export function expandAbbreviation(w: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(abbreviations, w) ? abbreviations[w] : undefined;
}

function fields(s: string): string[] {
  return s.split(/[\t\n\v\f\r \u0085   - \u2028\u2029  　]+/).filter((x) => x !== "");
}

function trimChars(s: string, chars: string): string {
  let a = 0, b = s.length;
  while (a < b && chars.includes(s[a]!)) a++;
  while (b > a && chars.includes(s[b - 1]!)) b--;
  return s.slice(a, b);
}

/** Canonical form of receipt or product text, used for alias keys and fuzzy scoring. (Go: Normalise) */
export function normalise(s: string): string {
  s = fold(s);
  s = s.replaceAll("&", " en ");
  s = s.replace(moneyToken, " ");
  s = s.replace(nonWord, " ");
  const words = fields(s.replace(spaces, " ")).map((w0) => {
    const w = trimChars(w0, ".,/");
    return expandAbbreviation(w) ?? w;
  });
  return fields(words.join(" ")).join(" ");
}

/** Similarity of two normalised strings in [0,1]: 0.6*Jaro-Winkler + 0.4*token-set ratio. (Go: Score) */
export function score(a: string, b: string): number {
  if (a === "" || b === "") return 0;
  if (a === b) return 1;
  return 0.6 * jaroWinkler(a, b) + 0.4 * tokenSetRatio(a, b);
}

/** Jaro-Winkler similarity in [0,1]. (Go: JaroWinkler) */
export function jaroWinkler(a: string, b: string): number {
  const ra = Array.from(a), rb = Array.from(b);
  const la = ra.length, lb = rb.length;
  if (la === 0 || lb === 0) return 0;
  const window = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const ma = new Array<boolean>(la).fill(false);
  const mb = new Array<boolean>(lb).fill(false);
  let matches = 0;
  for (let i = 0; i < la; i++) {
    const lo = Math.max(0, i - window), hi = Math.min(lb, i + window + 1);
    for (let j = lo; j < hi; j++) {
      if (!mb[j] && ra[i] === rb[j]) {
        ma[i] = true; mb[j] = true; matches++;
        break;
      }
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0, k = 0;
  for (let i = 0; i < la; i++) {
    if (!ma[i]) continue;
    while (!mb[k]) k++;
    if (ra[i] !== rb[k]) transpositions++;
    k++;
  }
  const m = matches;
  const jaro = (m / la + m / lb + (m - transpositions / 2) / m) / 3;
  let prefix = 0;
  for (let i = 0; i < Math.min(4, la, lb) && ra[i] === rb[i]; i++) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}

/** fuzzywuzzy-style token set ratio in [0,1]. (Go: TokenSetRatio) */
export function tokenSetRatio(a: string, b: string): number {
  const ta = new Set(fields(a)), tb = new Set(fields(b));
  const inter: string[] = [], onlyA: string[] = [], onlyB: string[] = [];
  for (const t of ta) (tb.has(t) ? inter : onlyA).push(t);
  for (const t of tb) if (!ta.has(t)) onlyB.push(t);
  inter.sort(); onlyA.sort(); onlyB.sort();
  const base = inter.join(" ");
  const sa = (base + " " + onlyA.join(" ")).trim();
  const sb = (base + " " + onlyB.join(" ")).trim();
  let best = ratio(sa, sb);
  if (base !== "") best = Math.max(best, ratio(base, sa), ratio(base, sb));
  return best;
}

/** Normalised Levenshtein similarity in [0,1]. */
function ratio(a: string, b: string): number {
  const ra = Array.from(a), rb = Array.from(b);
  const total = ra.length + rb.length;
  if (total === 0) return 1;
  return (total - levenshtein(ra, rb)) / total;
}

function levenshtein(a: string[], b: string[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let cur = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length]!;
}

/** Distinct 3-character substrings of each word (shorter words are skipped), for FTS5 trigram OR-queries. (Go: Trigrams) */
export function trigrams(s: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of fields(s)) {
    const r = Array.from(w);
    if (r.length < 3) continue;
    for (let i = 0; i + 3 <= r.length; i++) {
      const g = r.slice(i, i + 3).join("");
      if (!seen.has(g)) { seen.add(g); out.push(g); }
    }
  }
  return out;
}

// ---- Matcher (pure halves of Go's Matcher) ----

/** Minimum score shown as a link suggestion. (Go: SuggestThreshold) */
export const SUGGEST_THRESHOLD = 0.75;
const SAME_SHOP_BONUS = 0.05;

/** A product ranked for some text. `via` is "product", "product_en" or "alias". */
export interface Candidate {
  productId: number;
  name: string;
  nameEn?: string;
  brand?: string;
  score: number;
  via: string;
}

/** One row of `SELECT kind, ref_id, shop_id, text FROM search_fts ...`. */
export interface FtsHit { kind: string; refId: number; shopId: number | null; text: string }

/** One row of `SELECT id, name, COALESCE(name_en,''), COALESCE(brand,'') FROM products WHERE deleted_at IS NULL AND id IN (...)`. */
export interface ProductRow { id: number; name: string; nameEn: string; brand: string }

/**
 * Step 1 of a search. `norm` is the normalised text (empty -> no results). `ftsMatch` is the string for
 * `WHERE search_fts MATCH ?` (`"abc" OR "bcd" ...`), or null when only very short words are present: then the caller
 * should scan `SELECT kind, ref_id, shop_id, text FROM search_fts LIMIT 2000`. The trigram query is limited to 300 rows
 * `ORDER BY rank`. (Go: the first half of Matcher.Search)
 */
export function searchPlan(text: string): { norm: string; ftsMatch: string | null } {
  const norm = normalise(text);
  if (norm === "") return { norm, ftsMatch: null };
  const grams = trigrams(norm);
  return { norm, ftsMatch: grams.length > 0 ? grams.map((g) => `"${g}"`).join(" OR ") : null };
}

/**
 * Step 2: best score per product over the fetched FTS hits; an alias learned at `shopId` (0/undefined = any) gets a
 * small bonus. Returns product id -> {score, via}; query names for these ids next (drops soft-deleted products).
 */
export function rankHits(norm: string, hits: FtsHit[], shopId = 0): Map<number, { score: number; via: string }> {
  const best = new Map<number, { score: number; via: string }>();
  for (const h of hits) {
    let s = score(norm, normalise(h.text));
    if (h.kind === "alias" && shopId !== 0 && h.shopId !== null && h.shopId === shopId) s = Math.min(1, s + SAME_SHOP_BONUS);
    const c = best.get(h.refId);
    if (!c || s > c.score) best.set(h.refId, { score: s, via: h.kind });
  }
  return best;
}

/**
 * Step 3: attach names, drop scores below `minScore`, sort by score desc then product id asc, cut to `limit`
 * (0 = no limit). Products missing from `products` (soft-deleted) are dropped.
 */
export function finishCandidates(
  best: Map<number, { score: number; via: string }>,
  products: ProductRow[],
  limit: number,
  minScore: number,
): Candidate[] {
  const out: Candidate[] = [];
  for (const p of products) {
    const c = best.get(p.id);
    if (!c || c.score < minScore) continue;
    const cand: Candidate = { productId: p.id, name: p.name, score: c.score, via: c.via };
    if (p.nameEn) cand.nameEn = p.nameEn;
    if (p.brand) cand.brand = p.brand;
    out.push(cand);
  }
  out.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.productId - b.productId));
  return limit > 0 && out.length > limit ? out.slice(0, limit) : out;
}

/** Steps 2+3 in one call, given already fetched hits and product rows. (Go: Matcher.Search) */
export function search(text: string, hits: FtsHit[], products: ProductRow[], shopId = 0, limit = 0, minScore = 0): Candidate[] {
  const norm = normalise(text);
  if (norm === "") return [];
  const best = rankHits(norm, hits, shopId);
  if (best.size === 0) return [];
  return finishCandidates(best, products, limit, minScore);
}

/** Up to 3 link suggestions for a receipt line (threshold SUGGEST_THRESHOLD). (Go: Matcher.Suggest) */
export function suggest(rawText: string, hits: FtsHit[], products: ProductRow[], shopId = 0): Candidate[] {
  return search(rawText, hits, products, shopId, 3, SUGGEST_THRESHOLD);
}

/** A learned receipt text (alias) matching a search. */
export interface AliasHit {
  text: string;
  productId: number;
  productName: string;
  shopId: number | null;
  shopName: string;
  score: number;
}

/** Row of the SearchAliases join (alias rows of search_fts joined with products / product_aliases / shops). */
export interface AliasRow { text: string; productId: number; productName: string; shopId: number | null; shopName: string }

/** Query text for SearchAliases: the FTS MATCH string, or null when the text has no trigrams (-> no results). */
export function aliasMatch(text: string): { norm: string; ftsMatch: string | null } {
  const norm = normalise(text);
  const grams = trigrams(norm);
  return { norm, ftsMatch: grams.length > 0 ? grams.map((g) => `"${g}"`).join(" OR ") : null };
}

/** Scores fetched alias rows against `text`, keeps >= minScore, sorts by score desc (stable), cuts to `limit` (0 = all). (Go: SearchAliases) */
export function scoreAliasHits(text: string, rows: AliasRow[], limit = 0, minScore = 0): AliasHit[] {
  const norm = normalise(text);
  const out: AliasHit[] = [];
  for (const r of rows) {
    const s = score(norm, r.text);
    if (s >= minScore) out.push({ ...r, score: s });
  }
  out.sort((a, b) => b.score - a.score);
  return limit > 0 && out.length > limit ? out.slice(0, limit) : out;
}
