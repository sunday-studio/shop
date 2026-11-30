// Port of api/internal/shopsuggest/detect.go: reads the header (chain name + branch address) of a receipt.
import { fold, jaroWinkler } from "../match";
import { titleCaseWords } from "./text";

const headerRows = 10;

export interface Detected {
  chain: string;
  known: boolean;
  branch: string;
  key: string;
  street: string;
  number: string;
  evidence: string[];
  conf: number;
  hasPostcode: boolean;
  town: string;
}

const chains: { name: string; aliases: string[] }[] = [
  { name: "Albert Heijn", aliases: ["albert heijn", "ah"] },
  { name: "Dirk", aliases: ["dirk van den broek", "dirk"] },
  { name: "Jumbo", aliases: ["jumbo"] },
  { name: "Lidl", aliases: ["lidl"] },
  { name: "Aldi", aliases: ["aldi"] },
  { name: "Plus", aliases: ["plus"] },
  { name: "Coop", aliases: ["coop"] },
  { name: "Spar", aliases: ["spar"] },
  { name: "Vomar", aliases: ["vomar"] },
  { name: "Hoogvliet", aliases: ["hoogvliet"] },
  { name: "Dekamarkt", aliases: ["dekamarkt", "deka markt"] },
  { name: "Poiesz", aliases: ["poiesz"] },
  { name: "Ekoplaza", aliases: ["ekoplaza"] },
  { name: "Kruidvat", aliases: ["kruidvat"] },
  { name: "Etos", aliases: ["etos"] },
  { name: "Hema", aliases: ["hema"] },
  { name: "Action", aliases: ["action"] },
  { name: "Jan Linders", aliases: ["jan linders"] },
  { name: "Nettorama", aliases: ["nettorama"] },
  { name: "Boni", aliases: ["boni"] },
];

const noiseWords = new Set(["command", "cmd", "option", "ption", "ctrl", "otrl", "control", "shift", "shitt", "shifi", "caps", "lock", "tab", "alt", "esc", "fn", "return", "delete"]);

export const postcodeRe = /\b(\d{4})\s?([a-z]{2})\b/;
const postcodeTownRe = /\b\d{4}\s+([a-z]{3,})/;
export const glueRe = /(\d)([a-z]{3,})/g;
const singleWordRe = /^[a-z]{3,}$/;
const genericRowRe = /^(supermarkt|supermarket|slagerij|bakkerij|toko|groenteboer|market|markt|shop|winkel)$/;
export const streetRe = /^([a-z][a-z .'-]{2,}?)\s+(\d{1,4}\s?[a-z]?(?:\s?-\s?\d{1,4})?)\b/;
const furnitureRe = /aantal|omschrijving|prijs|bedrag|kassabon|totaal|eur|artikelen|bon|subtotaal|bonus/;

const fields = (s: string) => s.split(/\s+/).filter(Boolean);
const runeLen = (s: string) => [...s].length;

function isNoise(f: string): boolean {
  const words = fields(f);
  if (words.length === 0) return true;
  for (const w of words) if (!noiseWords.has(w) && runeLen(w) > 1) return false;
  return true;
}

function matchChain(f: string): { name: string; score: number; rest: string } | null {
  const words = fields(f);
  let best: string | null = null, bestScore = 0, bestEnd = 0;
  for (const c of chains) {
    for (const a of c.aliases) {
      const aw = fields(a);
      let score = 0, end = 0;
      for (let i = 0; i + aw.length <= words.length; i++) {
        const cand = words.slice(i, i + aw.length).join(" ");
        let s = 0;
        if (runeLen(a) <= 4) { if (cand === a) s = 1; }
        else { s = jaroWinkler(a, cand); if (s < 0.92) s = 0; }
        if (s > score) { score = s; end = i + aw.length; }
      }
      if (score > 0 && (end > bestEnd || (end === bestEnd && score > bestScore))) { best = c.name; bestScore = score; bestEnd = end; }
    }
  }
  if (best === null || bestScore <= 0) return null;
  return { name: best, score: bestScore, rest: words.slice(bestEnd).join(" ") };
}

function nameLike(raw: string, f: string): boolean {
  const words = fields(f);
  if (words.length === 0 || words.length > 4 || runeLen(f) < 3 || furnitureRe.test(f)) return false;
  return !/\p{Nd}/u.test(raw);
}

const trimNonLetters = (s: string) => s.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
const squeeze = (s: string) => s.replace(/\s+/g, "");

function fillBranch(d: Detected, rows: string[], folded: string[], from: number, to: number) {
  to = Math.min(to, from + 4, rows.length);
  let street = "", town = "";
  for (let i = from; i < to; i++) {
    let f = folded[i].replace(glueRe, "$1 $2");
    if (isNoise(f)) continue;
    if (d.known) {
      const m = matchChain(f);
      if (m) { f = m.rest; if (f === "") continue; }
    }
    if (street === "") {
      const m = streetRe.exec(f);
      if (m && !postcodeRe.test(f.slice(0, m[1].length))) {
        d.street = m[1].trim();
        d.number = squeeze(m[2].trim());
        street = d.street + " " + d.number;
        d.evidence.push(rows[i]);
        const rest = trimNonLetters(f.slice(m[0].length));
        if (rest !== "" && !/[0-9]/.test(rest)) town = rest;
        continue;
      }
    }
    if (street !== "" && town === "" && singleWordRe.test(f)) { town = f; d.evidence.push(rows[i]); continue; }
    const pt = postcodeTownRe.exec(f);
    if (pt && street !== "" && !postcodeRe.test(f)) {
      if (town === "") town = pt[1];
      d.evidence.push(rows[i]);
      d.hasPostcode = true;
      break;
    }
    const pc = postcodeRe.exec(f);
    if (pc && street !== "") {
      const t = f.slice(pc.index + pc[0].length).trim();
      if (town === "" && t !== "") town = trimNonLetters(fields(t)[0]);
      d.evidence.push(rows[i]);
      d.hasPostcode = true;
      break;
    }
    if (street !== "" && town !== "") break;
  }
  if (street === "") return;
  d.town = town;
  d.branch = titleCaseWords(street);
  if (town !== "") d.branch += ", " + titleCaseWords(town);
  d.key = fold(d.chain) + "|" + street;
  d.conf = Math.min(1, d.conf + 0.1);
}

function blank(chain: string, known: boolean, conf: number, evidence: string[]): Detected {
  return { chain, known, branch: "", key: "", street: "", number: "", evidence, conf, hasPostcode: false, town: "" };
}

/** Inspects the first rows of a receipt (visual rows' raw texts, top to bottom). null = nothing safe to say. */
export function detect(rowsIn: string[]): Detected | null {
  const n = Math.min(rowsIn.length, headerRows + 4);
  let rows = rowsIn.slice(0, n);
  let folded = rows.map((r) => fold(r).trim());

  for (let i = 0; i < Math.min(n, headerRows); i++) {
    if (isNoise(folded[i])) continue;
    const c = matchChain(folded[i]);
    if (!c) continue;
    const d = blank(c.name, true, 0.7 + 0.2 * c.score, [rows[i]]);
    if (c.rest !== "") {
      folded = [...folded]; rows = [...rows];
      folded[i] = c.rest; rows[i] = c.rest;
      fillBranch(d, rows, folded, i, n);
    } else fillBranch(d, rows, folded, i + 1, n);
    return d;
  }

  for (let i = 0; i + 1 < Math.min(n, headerRows); i++) {
    if (isNoise(folded[i]) || !nameLike(rows[i], folded[i])) continue;
    let name = rows[i].trim(), from = i + 1;
    if (from < n && genericRowRe.test(folded[from])) { name += " " + rows[from].trim(); from++; }
    const d = blank(titleCaseWords(name), false, 0.4, [rows[i]]);
    fillBranch(d, rows, folded, from, Math.min(n, from + 3));
    if (d.branch !== "" && d.hasPostcode && fold(name) !== d.town) return d;
  }
  return null;
}

/** Same branch, tolerating OCR typos in the street name; the house number must match exactly. */
export function sameBranch(a: Detected | null, b: Detected | null): boolean {
  if (!a || !b || a.street === "" || b.street === "") return false;
  return fold(a.chain) === fold(b.chain) && a.number === b.number && jaroWinkler(a.street, b.street) >= 0.9;
}

/** The built-in chain a shop name starts with ("AH Zuid" is "Albert Heijn"). */
export function canonicalChain(name: string): string | null {
  const f = fold(name).trim();
  if (f === "") return null;
  return matchChain(f)?.name ?? null;
}
