import { expandAbbreviation, fold, normalise } from "../match";
import { Glossary, translate } from "../glossary/translate";

// Go: autoprod.CleanLineWith (docs/PRODUCT-AUTOPOPULATE.md section 3.1).
const qtyPrefixRe = /^\d{1,2}\s+/;
const bulletRe = /^[^\p{L}\p{N}]+/u;
const totalsRowRe = /^(sub\s*-?\s*)?(totaal|total)\b|\bartikelen$|^(te betalen|btw|bonus box|jouw voordeel)\b/;
const trailPriceRe = /\s+\d+[.,]\d{2}$/;
const trailVATRe = /\s+[A-Da-d]$/;
const weightRowRe = /^\d+[.,]?\d*\s?kg(\s*x\s*\d+)?$/;
const kiloResidueRe = /^[a-z]{1,2} [a-z]{2,4} kilo$/;
const threeLetters = /[a-z]{3}/;
const vowelRe = /[aeiouy]/;
const lettersOnly = /^[a-z]+$/;
const brands = new Set(["coca-cola", "fanta", "lipton", "maggi", "euroma", "kikkoman", "kewpie", "indomie", "arla", "camp", "princes", "kokki", "uchibori", "starb", "ah", "dirk"]);

export interface Cleaned { name: string; norm: string; skip: boolean; odd: boolean }

function knownWord(g: Glossary | null, w: string): boolean {
  if (brands.has(w) || expandAbbreviation(w) !== undefined) return true;
  const r = (g ?? { translate }).translate(w);
  return r.words > 0 && r.known === r.words;
}

function titleCase(s: string): string {
  return s.toLowerCase().split(/\s+/).filter(Boolean).map((w) => {
    if (w === "ah") return "AH";
    const r = [...w];
    let up = true;
    for (let j = 0; j < r.length; j++) {
      const c = r[j];
      const letter = /\p{L}/u.test(c);
      if (up && letter) r[j] = c.toUpperCase();
      up = c === "-" || (up && !letter && c !== "'");
    }
    return r.join("");
  }).join(" ");
}

export function cleanLine(raw: string, g: Glossary | null = null): Cleaned {
  const skip: Cleaned = { name: "", norm: "", skip: true, odd: false };
  let s = raw.trim();
  if (weightRowRe.test(s.toLowerCase())) return skip;
  s = s.replace(qtyPrefixRe, "").replace(bulletRe, "").replace(trailPriceRe, "").replace(trailVATRe, "").trim();
  let toks = s.split(/\s+/).filter(Boolean);
  for (let drop = 0; drop < 2 && toks.length > 1; drop++) {
    const f = fold(toks[0].replace(/^[.,]+|[.,]+$/g, ""));
    if (f.length >= 3 && lettersOnly.test(f) && !vowelRe.test(f) && !knownWord(g, f)) { toks = toks.slice(1); continue; }
    break;
  }
  s = toks.join(" ");
  const f = fold(s);
  if (!threeLetters.test(f) || kiloResidueRe.test(f) || totalsRowRe.test(f)) return skip;
  let odd = false;
  if (toks.length > 0) {
    const first = fold(toks[0].replace(/^[.,]+|[.,]+$/g, ""));
    if (first.length >= 8 && lettersOnly.test(first) && !knownWord(g, first)) odd = true;
  }
  const name = titleCase(s);
  return { name, norm: normalise(name), skip: false, odd };
}
