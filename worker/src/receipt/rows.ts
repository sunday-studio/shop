import type { OcrLine, Row } from "./types";
import { parseAmount } from "./numbers";
import { fields, goRe, trimSet, trimSpace } from "./text";

const vatTokenRe = /^[a-d0-2]$/i;
const amountVATGlued = goRe(String.raw`^(.*\d[.,]\d{2}-?)[.,:;']?([A-Da-d])$`);
// OCR often reads the decimal comma as a semicolon: "1;338 kg".
const semicolonDecimal = /(\d);(\d)/g;
// Apple Vision returns the euros and the ",cents" of a price as separate observations ("4" and ",99"), which the row
// builder joins with a space: "HOLTE 4 ,99".
const splitDecimal = goRe(String.raw`(\d)\s+[,.](\d{2})\b`, "g");

/** Fixes systematic OCR confusions before parsing. */
export function cleanOCRText(s: string): string {
  return s.replace(semicolonDecimal, "$1,$2").replace(splitDecimal, "$1,$2");
}

/** Drops stray punctuation OCR attaches to either end of a token ("B." / "3,39." / ".4,81" / "4,51'"). A leading minus is kept. */
function trimNoise(tok: string): string {
  return trimSet(tok, ".,:;'`\"");
}

interface Piece { line: OcrLine; y0: number; y1: number; yc: number }

/** Clusters OCR lines into rows by vertical overlap and splits off the price column. (Go: BuildRows) */
export function buildRows(lines: OcrLine[]): Row[] {
  const ps: Piece[] = [];
  for (const l of lines) {
    if (trimSpace(l.text) === "") continue;
    ps.push({ line: l, y0: l.box[1], y1: l.box[3], yc: (l.box[1] + l.box[3]) / 2 });
  }
  ps.sort((a, b) => a.yc - b.yc); // stable

  const groups: Piece[][] = [];
  for (const p of ps) {
    const g = groups[groups.length - 1];
    if (g && overlaps(g, p.y0, p.y1)) g.push(p);
    else groups.push([p]);
  }

  const rows: Row[] = [];
  for (const g of groups) {
    g.sort((a, b) => a.line.box[0] - b.line.box[0]);
    let conf = 1, ysum = 0;
    const texts = g.map((p) => {
      conf = Math.min(conf, p.line.conf);
      ysum += p.yc;
      return trimSpace(p.line.text);
    });
    const r = splitAmount(cleanOCRText(texts.join(" ")));
    r.conf = conf;
    r.y = ysum / g.length;
    rows.push(r);
  }
  return mergeSplitQtyRows(mergeBlankAmountRows(rows));
}

/** True when [y0,y1] overlaps the row's anchor (first piece) by at least half of the smaller height. */
function overlaps(row: Piece[], y0: number, y1: number): boolean {
  const a = row[0]!;
  const inter = Math.min(a.y1, y1) - Math.max(a.y0, y0);
  if (inter <= 0) return false;
  return inter >= 0.5 * Math.min(a.y1 - a.y0, y1 - y0);
}

/** Separates "AH MELK 1,29 B" into text "AH MELK", amount 129, VAT "B". */
export function splitAmount(raw: string): Row {
  const r: Row = { raw, text: raw, amount: null, vat: "", conf: 0, y: 0 };
  let toks = fields(raw);
  if (toks.length === 0) return r;
  // Ignore trailing tokens that are only punctuation, and stray punctuation on the last two tokens (price and VAT code).
  while (toks.length > 0 && trimNoise(toks[toks.length - 1]!) === "") toks = toks.slice(0, -1);
  if (toks.length === 0) return r;
  for (let i = Math.max(0, toks.length - 2); i < toks.length; i++) toks[i] = trimNoise(toks[i]!);
  let vat = "";
  let end = toks.length;
  const m = amountVATGlued.exec(toks[end - 1]!);
  if (m) {
    toks[end - 1] = m[1]!;
    vat = m[2]!.toUpperCase();
  } else if (end >= 2 && vatTokenRe.test(toks[end - 1]!)) {
    if (parseAmount(toks[end - 2]!) !== null) {
      vat = toks[end - 1]!.toUpperCase();
      end--;
    }
  }

  const cents = parseAmount(toks[end - 1]!); // "€ 1,29" / "EUR 1,29": currency split from the number
  if (cents === null) return r;
  end--;
  if (end > 0) {
    const c = toks[end - 1]!.toLowerCase();
    if (c === "€" || c === "eur") end--;
  }
  r.amount = cents;
  r.vat = vat;
  r.text = toks.slice(0, end).join(" ");
  return r;
}

/** Joins an amount OCR put on its own row, with no text, to the label row above that has none ("TOTAAL" / "84,68"). */
function mergeBlankAmountRows(rows: Row[]): Row[] {
  const out: Row[] = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    if (prev && trimSpace(r.text) === "" && r.amount !== null && prev.amount === null && trimSpace(prev.text) !== "") {
      prev.amount = r.amount;
      prev.vat = r.vat;
      prev.raw = trimSpace(prev.raw + " " + r.raw);
      continue;
    }
    out.push(r);
  }
  return out;
}

const leadingQtyRe = goRe(String.raw`^(\d{1,2})\s+\S`);

/**
 * Repairs a photo where the line total landed beside a junk fragment and the quantity row below carries only the unit
 * price: "Nt 1,70" / "2 DILLE 0,85" is one line "2 DILLE 1,70". Only when qty x unit price == the junk row's amount.
 */
export function mergeSplitQtyRows(rows: Row[]): Row[] {
  const out: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (i + 1 < rows.length && r.amount !== null && junkText(r.text)) {
      const nx = rows[i + 1]!;
      const m = leadingQtyRe.exec(nx.text);
      if (m && nx.amount !== null) {
        const q = Number(m[1]);
        if (q >= 2 && q * nx.amount === r.amount) {
          out.push({ raw: nx.text + " " + r.raw, text: nx.text, amount: r.amount, vat: r.vat, conf: Math.min(r.conf, nx.conf), y: nx.y });
          i++;
          continue;
        }
      }
    }
    out.push(r);
  }
  return out;
}

/** At most two letters and no digits, e.g. the OCR fragment "Nt". */
function junkText(s: string): boolean {
  let letters = 0;
  for (const c of s) {
    if (/\p{Nd}/u.test(c)) return false;
    if (/\p{L}/u.test(c)) letters++;
  }
  return letters <= 2;
}
