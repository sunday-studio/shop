/**
 * Dutch grocery name -> English using a curated glossary and Dutch word-formation rules (compounds, plurals,
 * adjective endings, diminutives). Deterministic and offline. Port of api/internal/translate.
 * Span offsets are UTF-16 code units, which is what JS strings use natively (and what the app's NSRange wants).
 */
import { GLOSSARY_TSV } from "./data";
import { expandAbbreviation, fold } from "./fold";

const glossary = new Map<string, string>(); // folded dutch (may contain spaces) -> english
let maxPhrase = 1;

for (const raw of GLOSSARY_TSV.split("\n")) {
  const line = raw.trim();
  if (line === "" || line.startsWith("#")) continue;
  const tab = line.indexOf("\t");
  if (tab < 0) continue;
  const key = fold(line.slice(0, tab).trim());
  if (glossary.has(key)) continue; // first entry wins
  glossary.set(key, line.slice(tab + 1).trim());
  maxPhrase = Math.max(maxPhrase, key.split(/\s+/).filter(Boolean).length);
}

/** A user glossary entry. keepAsIs marks words (brands, varieties) that stay as written. */
export interface Term { english: string; keepAsIs: boolean }

export interface Span { word: string; key: string; start: number; end: number }

export const StatusDictionary = "dictionary"; // every word known
export const StatusPartial = "partial"; // usable, some words unknown
export const StatusMissing = "missing"; // too few words known to show

export interface Result {
  text: string;
  known: number; // words translated (or kept as is)
  words: number; // words that could have been translated (letters only)
  complete: boolean;
  unknown: Span[]; // positions in text
  unknownInput: Span[]; // positions in the Dutch input
}

/** The share of words that must be known for a translation to be used automatically. */
export const MIN_COVERAGE = 0.5;

/** Good enough to show. Names without any translatable word ("7UP 330ml") are fine as they are. */
export function resultOk(r: Result): boolean {
  if (r.words === 0) return true;
  return r.known > 0 && r.known >= MIN_COVERAGE * r.words;
}

export function resultStatus(r: Result): string {
  if (r.complete) return StatusDictionary;
  return resultOk(r) ? StatusPartial : StatusMissing;
}

const NOT_ALNUM_EDGES = /^[^\p{L}\p{Nd}]+|[^\p{L}\p{Nd}]+$/gu;
const clean = (tok: string) => tok.replace(NOT_ALNUM_EDGES, "");
/** Glossary key for a word: folded, no surrounding punctuation. */
export const key = (word: string) => fold(clean(word));
const trailingPunct = (tok: string) => tok.slice(tok.replace(/[^\p{L}\p{Nd}]+$/u, "").length);

function isWord(s: string): boolean {
  let letters = 0;
  for (const ch of s) {
    if (/\p{Nd}/u.test(ch)) return false;
    if (/\p{L}/u.test(ch)) letters++;
  }
  return letters >= 2;
}

interface Token { s: string; start: number; end: number }

/** Split on whitespace and around "/" and "&", keeping offsets. Commas stay attached: "1,5l" is a size. */
function tokenize(s: string): Token[] {
  const out: Token[] = [];
  let start = -1;
  const flush = (end: number) => {
    if (start >= 0) { out.push({ s: s.slice(start, end), start, end }); start = -1; }
  };
  let i = 0;
  for (const ch of s) {
    if (/\s/u.test(ch)) flush(i);
    else if (ch === "/" || ch === "&") { flush(i); out.push({ s: ch, start: i, end: i + 1 }); }
    else if (start < 0) start = i;
    i += ch.length;
  }
  flush(s.length);
  return out;
}

const sentenceCase = (s: string) => {
  const first = String.fromCodePoint(s.codePointAt(0) ?? 0);
  return s === "" ? s : first.toUpperCase() + s.slice(first.length);
};

function plural(en: string): string {
  if (en === "") return "";
  if (en.includes(" ") && !en.endsWith("s")) {
    const i = en.lastIndexOf(" ");
    return en.slice(0, i + 1) + plural(en.slice(i + 1));
  }
  if (en.endsWith("s") || en.endsWith("x") || en.endsWith("ch") || en.endsWith("sh")) {
    if (en.endsWith("ss") || !en.endsWith("s")) return en + "es";
    return en; // already plural
  }
  if (en.endsWith("y") && en.length > 1 && !"aeiou".includes(en[en.length - 2])) return en.slice(0, -1) + "ies";
  if (en.endsWith("o") && (en === "potato" || en === "tomato")) return en + "es";
  return en + "s";
}

/** Undo Dutch spelling changes before -en: kipp->kip, banan->banaan. */
function stems(s: string): string[] {
  const out = [s];
  const n = s.length;
  if (n >= 2 && s[n - 1] === s[n - 2] && !"aeiou".includes(s[n - 1])) out.push(s.slice(0, n - 1));
  if (n >= 2 && "aeou".includes(s[n - 2]) && !"aeiou".includes(s[n - 1])) out.push(s.slice(0, n - 1) + s.slice(n - 2));
  return out;
}

const dropMarker = (en: string) => (en === "-" ? "" : en);

/** Resolves words: a preview term, then the household's taught words, then the built-in glossary. */
class View {
  constructor(private user?: Map<string, Term>, private extra?: Map<string, Term>) {}

  userTerm(k: string): Term | undefined {
    return this.extra?.get(k) ?? this.user?.get(k);
  }

  /** English for a glossary key ("" for dropped function words; the word itself for keep-as-is user terms). */
  get(k: string): string | undefined {
    const t = this.userTerm(k);
    if (t) return t.keepAsIs ? k : t.english;
    const en = glossary.get(k);
    return en === undefined ? undefined : dropMarker(en);
  }

  /** One folded Dutch word: exact, then inflection, then compound. */
  word(w: string): string | undefined {
    return this.lookup(w) ?? this.compound(w);
  }

  lookup(w: string): string | undefined {
    let en = this.get(w);
    if (en !== undefined) return en;
    // Diminutives: worteltjes -> wortel (+ plural).
    for (const suf of ["tjes", "jes", "tje", "je"]) {
      if (w.endsWith(suf)) {
        const stem = w.slice(0, -suf.length);
        if (stem.length >= 3 && (en = this.get(stem)) !== undefined) return suf.endsWith("s") ? plural(en) : en;
      }
    }
    // Plurals: appels -> appel, bananen -> banaan (vowel lengthening): try both.
    if (w.endsWith("en") && w.length - 2 >= 2) {
      for (const s of stems(w.slice(0, -2))) if ((en = this.get(s)) !== undefined) return plural(en);
    }
    if (w.endsWith("s") && w.length - 1 >= 3 && (en = this.get(w.slice(0, -1))) !== undefined) return plural(en);
    // Adjective ending: gerookte -> gerookt.
    if (w.endsWith("e") && w.length - 1 >= 3 && (en = this.get(w.slice(0, -1))) !== undefined) return en;
    return undefined;
  }

  /** Non-final compound part; a Dutch plural part maps through its singular when the glossary has it. */
  modifier(part: string): string | undefined {
    if (part.endsWith("en") && part.length - 2 >= 2) {
      for (const s of stems(part.slice(0, -2))) {
        const en = this.get(s);
        if (en !== undefined) return dropMarker(en);
      }
    }
    return this.get(part);
  }

  /**
   * Split e.g. "volkorenbrood" into glossary words, allowing the Dutch linking letters -s-, -e-, -en- (and a
   * doubled consonant before -en-). The split with the fewest parts wins; the last part may be inflected.
   */
  compound(w: string): string | undefined {
    const n = w.length;
    type Step = { parts: number; prev: number; en: string };
    const best: (Step | undefined)[] = new Array(n + 1).fill(undefined);
    best[0] = { parts: 0, prev: 0, en: "" };
    for (let i = 0; i < n; i++) {
      const cur = best[i];
      if (!cur) continue;
      for (let j = i + 3; j <= n; j++) {
        const part = w.slice(i, j);
        const en = j === n ? this.lookup(part) : this.modifier(part);
        if (en === undefined) continue;
        const ends = [j];
        if (j < n) {
          for (const link of ["s", "e", "en"]) {
            if (w.startsWith(link, j) && j + link.length < n) ends.push(j + link.length);
          }
          if (j + 3 < n && w[j] === w[j - 1] && w.startsWith("en", j + 1)) ends.push(j + 3); // kip+p+en+soep
        }
        for (const e of ends) {
          const cand = { parts: cur.parts + 1, prev: i, en };
          const old = best[e];
          if (!old || cand.parts < old.parts) best[e] = cand;
        }
      }
    }
    const last = best[n];
    if (!last || last.parts < 2) return undefined;
    const parts: string[] = [];
    for (let at = n; at > 0; at = best[at]!.prev) if (best[at]!.en !== "") parts.unshift(best[at]!.en);
    return parts.join(" ");
  }
}

function run(dutch: string, user?: Map<string, Term>, extra?: Map<string, Term>): Result {
  const g = new View(user, extra);
  const toks = tokenize(dutch);
  const pieces: { text: string; unknown?: Token }[] = [];
  const res: Result = { text: "", known: 0, words: 0, complete: false, unknown: [], unknownInput: [] };

  for (let i = 0; i < toks.length; ) {
    // Longest built-in phrase starting here.
    let matched = false;
    for (let n = Math.min(maxPhrase, toks.length - i); n >= 2; n--) {
      const words: string[] = [];
      for (let k = 0; k < n; k++) words.push(clean(toks[i + k].s));
      const en = glossary.get(fold(words.join(" ")));
      if (en !== undefined) {
        pieces.push({ text: en + trailingPunct(toks[i + n - 1].s) });
        res.known += n;
        res.words += n;
        i += n;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    const tok = toks[i++];
    const w = clean(tok.s);
    if (w === "" || !isWord(w)) { pieces.push({ text: tok.s }); continue; } // numbers, sizes, symbols
    res.words++;
    const k = fold(w);
    const ut = g.userTerm(k);
    if (ut) {
      res.known++;
      if (ut.keepAsIs) pieces.push({ text: tok.s });
      else if (ut.english !== "") pieces.push({ text: ut.english + trailingPunct(tok.s) });
      continue;
    }
    let en = g.word(k);
    if (en === undefined) {
      const long = expandAbbreviation(k);
      if (long !== undefined) en = g.word(long);
    }
    if (en !== undefined) {
      res.known++;
      if (en !== "") pieces.push({ text: en + trailingPunct(tok.s) });
      continue;
    }
    pieces.push({ text: tok.s, unknown: tok });
  }

  let out = "";
  pieces.forEach((p, i) => {
    if (i > 0) out += " ";
    const at = out.length;
    out += i === 0 ? sentenceCase(p.text) : p.text;
    if (p.unknown) {
      const w = clean(p.unknown.s);
      const lead = p.unknown.s.indexOf(w); // skip leading punctuation
      const outStart = at + lead;
      res.unknown.push({ word: w, key: fold(w), start: outStart, end: outStart + w.length });
      const inStart = p.unknown.start + lead;
      res.unknownInput.push({ word: w, key: fold(w), start: inStart, end: inStart + w.length });
    }
  });
  res.text = out;
  res.complete = res.known === res.words;
  return res;
}

/** Translate with the built-in glossary only. */
export const translate = (dutch: string): Result => run(dutch);

/** One household's taught words. Overrides the built-in glossary, which is shared and read-only. */
export class Glossary {
  private terms = new Map<string, Term>();

  /** Replace the taught words (keys are folded). */
  set(terms: Record<string, Term> | Map<string, Term>) {
    const m = new Map<string, Term>();
    for (const [k, v] of terms instanceof Map ? terms : Object.entries(terms)) m.set(key(k), v);
    this.terms = m;
  }

  translate(dutch: string): Result {
    return run(dutch, this.terms);
  }

  /** translate with one extra user term applied on top, for previewing a term before saving it. */
  translateWith(dutch: string, k: string, t: Term): Result {
    return run(dutch, this.terms, new Map([[key(k), t]]));
  }
}
