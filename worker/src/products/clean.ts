/** Receipt line text -> product name, and category guessing from keywords (port of autoprod/clean.go and categories.go). */
import type { Db } from "../db";
import { fold, normalise, expandAbbreviation, glossaryKnows } from "./deps";
import { SEED_KEYWORDS } from "./keywords";

const qtyPrefixRe = /^\d{1,2}[\t\n\f\r ]+/;
const bulletRe = /^[^\p{L}\p{N}]+/u; // leading bullets, dashes, commas, OCR specks
const totalsRowRe = /^(sub[\t\n\f\r ]*-?[\t\n\f\r ]*)?(totaal|total)\b|\bartikelen$|^(te betalen|btw|bonus box|jouw voordeel)\b/;
const trailPriceRe = /[\t\n\f\r ]+\d+[.,]\d{2}$/;
const trailVATRe = /[\t\n\f\r ]+[A-Da-d]$/;
const weightRowRe = /^\d+[.,]?\d*[\t\n\f\r ]?kg([\t\n\f\r ]*x[\t\n\f\r ]*\d+)?$/;
const kiloResidueRe = /^[a-z]{1,2} [a-z]{2,4} kilo$/;
const threeLetters = /[a-z]{3}/;
const vowelRe = /[aeiouy]/;
const lettersOnly = /^[a-z]+$/;

/** Brands are kept as written and count as known words for the noise filter. */
const brands = new Set([
  "coca-cola", "fanta", "lipton", "maggi", "euroma", "kikkoman", "kewpie", "indomie", "arla", "camp", "princes", "kokki",
  "uchibori", "starb", "ah", "dirk",
]);

export interface Cleaned {
  name: string; // title-cased product name ("" when skip)
  norm: string; // normalise(name)
  skip: boolean; // not a product (weight row, too short)
  odd: boolean; // first token looks like OCR junk the filter could not drop
}

const fields = (s: string) => s.split(/[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/).filter((x) => x !== "");
const trimDotComma = (s: string) => s.replace(/^[.,]+/, "").replace(/[.,]+$/, "");

/** Applies the cleaning rules (§3.1) to the raw text of an item line. `db` supplies the household's taught words. */
export function cleanLine(db: Db | null, raw: string): Cleaned {
  const known = (w: string) => brands.has(w) || expandAbbreviation(w) !== undefined || glossaryKnows(db, w);
  let s = raw.trim();
  if (weightRowRe.test(s.toLowerCase())) return { name: "", norm: "", skip: true, odd: false };
  s = s.replace(qtyPrefixRe, "").replace(bulletRe, "").replace(trailPriceRe, "").replace(trailVATRe, "").trim();

  let toks = fields(s);
  // Noise filter: up to 2 leading vowel-less junk tokens.
  for (let drop = 0; drop < 2 && toks.length > 1; drop++) {
    const f = fold(trimDotComma(toks[0]!));
    if (f.length >= 3 && lettersOnly.test(f) && !vowelRe.test(f) && !known(f)) { toks = toks.slice(1); continue; }
    break;
  }
  s = toks.join(" ");

  const f = fold(s);
  if (!threeLetters.test(f) || kiloResidueRe.test(f) || totalsRowRe.test(f)) return { name: "", norm: "", skip: true, odd: false };
  let odd = false;
  if (toks.length > 0) {
    const first = fold(trimDotComma(toks[0]!));
    if (first.length >= 8 && lettersOnly.test(first) && !known(first)) odd = true;
  }
  const name = titleCase(s);
  return { name, norm: normalise(name), skip: false, odd };
}

const isLetter = (c: string) => /\p{L}/u.test(c);

/** Capitalises each word, keeping the AH brand prefix upper-case. */
export function titleCase(s: string): string {
  return fields(s.toLowerCase()).map((w) => {
    if (w === "ah") return "AH";
    const r = Array.from(w);
    let up = true;
    for (let j = 0; j < r.length; j++) {
      const c = r[j]!;
      if (up && isLetter(c)) r[j] = c.toUpperCase();
      up = c === "-" || (up && !isLetter(c) && c !== "'");
    }
    return r.join("");
  }).join(" ");
}

// ---- category keywords (§3.4) ----
interface Keyword { word: string; category: string; catId: number }

const seed: Keyword[] = SEED_KEYWORDS.split("\n").flatMap((l) => {
  if (l.startsWith("#") || !l.includes("\t")) return [];
  const [k, c] = l.replace(/\r$/, "").split("\t");
  return [{ word: k!, category: c ?? "", catId: 0 }];
});

/**
 * A keyword matches a token when equal, or when the token ends with it and the keyword has 4+ letters.
 * Whole-token beats tail, then longer keyword, then later token, then earlier table row.
 */
export function bestKeyword(name: string, kws: Keyword[]): Keyword | null {
  const toks = fold(name).split(/[^a-z]+/).filter((t) => t !== "");
  let best: { m: number; ti: number; negPos: number } | null = null;
  let bestKw: Keyword | null = null;
  toks.forEach((t, ti) => {
    kws.forEach((k, pos) => {
      let m: number;
      if (t === k.word) m = k.word.length + 100;
      else if (k.word.length >= 4 && t.endsWith(k.word)) m = k.word.length;
      else return;
      const c = { m, ti, negPos: -pos };
      if (!best || c.m > best.m || (c.m === best.m && (c.ti > best.ti || (c.ti === best.ti && c.negPos > best.negPos)))) { best = c; bestKw = k; }
    });
  });
  return bestKw;
}

/** Category id for a product name; keywords the household taught override the built-in seed. */
export function guessCategory(db: Db, name: string): number | null {
  const user: Keyword[] = db.all<{ keyword: string; category_id: number }>("SELECT * FROM category_keywords ORDER BY keyword")
    .map((r) => ({ word: r.keyword, category: "", catId: r.category_id }));
  const u = bestKeyword(name, user);
  if (u) return u.catId;
  const k = bestKeyword(name, seed);
  if (!k) return null;
  return categoryIdByName(db, k.category) || null;
}

export function categoryIdByName(db: Db, name: string): number {
  return db.one<{ id: number }>("SELECT id FROM categories WHERE deleted_at IS NULL AND name = ? ORDER BY name COLLATE NOCASE LIMIT 1", name)?.id ?? 0;
}

/** The seed rules without a database (tests). */
export function seedCategoryName(name: string): string | null {
  return bestKeyword(name, seed)?.category ?? null;
}
