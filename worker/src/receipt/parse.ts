import { fold, normalise } from "../match";
import { findDate } from "./dates";
import { mulCents, parseAmount, parseDecimal } from "./numbers";
import { countFromText, textPriceOf, weightOnlyRe } from "./qty";
import { buildRows } from "./rows";
import { goRe, fields, trimSpace } from "./text";
import { PARSER_VERSION } from "./types";
import type { Kind, OcrLine, OcrResult, ParsedLine, ParseOptions, ParseResult, Row } from "./types";

export { PARSER_VERSION };

export const REASON_NO_TOTAL = "no_total";
export const REASON_TOTAL_MISMATCH = "total_mismatch";
export const REASON_LINE_MATH = "line_math";
export const REASON_NO_DATE = "no_date";
export const REASON_LOW_CONF = "low_conf";
export const REASON_UNPARSED_ROWS = "unparsed_rows";

type RowKind = "ignore" | "item" | "desc" | "qty" | "weight" | "discount" | "deposit" | "bag" | "subtotal" | "weightOnly";

const totalRe = goRe(String.raw`^(?:\S{1,3}\s+)?(t?otaal|te betalen|total|te voldoen|totaalbedrag)\b`);
const subtotalRe = goRe(String.raw`^(?:\S{1,3}\s+)?sub\s*-?\s*tota`);
const paymentRe = goRe(String.raw`\b(pin|pinnen|pinbetaling|maestro|v ?pay|visa|mastercard|contant|contactloos|creditcard|debit|betaald)\b`);
const ignoreRe = goRe(String.raw`^((?:\d{1,3}\s+)?artikelen|waarvan|btw|b\.t\.w|vat|aantal|bonuskaart|air ?miles|klantenkaart|van \d+[.,]\d{2} voor)\b`);
// A row holding only a price ("2,29", "7 3,49"): the unit-price column of a skewed photo, not an item.
// "JOUW VOORDEEL -0,60" sums the bonus rows above it; OCR garbles the first word ("IOLJW").
const savingsSummaryRe = goRe(String.raw`^(\S+\s+)?voordeel$`);
const lonePriceRe = goRe(String.raw`^(?:(?:\d{1,3}\s+)?\d+[.,]\d{2}|\d{1,3})$`);
const discountRe = goRe(String.raw`(bonus|korting|actie|voordeel|kassakorting|prijsvoordeel|aanbieding)`);
const depositRe = goRe(String.raw`(statiegeld|emballage|leeggoed)`);
const bagRe = goRe(String.raw`(^|\s)((draag|plastic |boodschappen)?tas(je)?|zak|bag)(\s|$)`);
// "2 x 0,89" (unit price inside the text); total, if any, is the row amount.
const qtyFullRe = goRe(String.raw`^(\d{1,3})\s*[x×*]\s*(?:€\s*)?(-?\d+[.,]\d{2})(?:\s*(?:€|eur)?\s*/\s*(?:st|stuk|stuks|pc|pcs)\.?)?$`);
// "2 x" / "2x" with the unit price as the row amount.
const qtyBareRe = goRe(String.raw`^(\d{1,3})\s*[x×*]$`);
// "MELK 2 x 0,89": qty embedded in an item row.
const qtyInlineRe = goRe(String.raw`(?:^|\s)(\d{1,3})\s*[x×*]\s*(?:€\s*)?(\d+[.,]\d{2})(?:\s|$)`, "d");
const weightRe = goRe(String.raw`(\d+[.,]\d{1,3})\s*kg\s*[x×*@]?\s*(?:€|eur)?\s*(\d+[.,]\d{2})(?:\s*(?:€|eur)?\s*/\s*kg)?`, "d");
// "1,25 l x 1,89": litres. Only with an explicit multiplication sign, since "0,92L 1,59" is a bottle size.
const packSizeRe = goRe(String.raw`^\s*(?:l|ltr|liter|ml|cl|dl|g|gr|gram|kg|cm|mm)\b`);
const litreRe = goRe(String.raw`(\d+[.,]\d{1,3})\s*(?:l|ltr)\s*[x×*@]\s*(?:€|eur)?\s*(\d+[.,]\d{2})(?:\s*(?:€|eur)?\s*/\s*(?:l|ltr))?`, "d");
const letters = /[a-z]{2,}/;
const artikelenRe = goRe(String.raw`^\d{1,3}\s+artikelen`);
const repairPriceRe = goRe(String.raw`(\d{1,3})[.,](\d{2})(?:\s+\d{1,3})?\s*$`);
const lostCommaRe = goRe(String.raw`\s(\d{1,3})0(\d{2})\s*$`);

interface RowInfo {
  kind: RowKind;
  qty: number;
  unit: string;
  price: number | null; // unit price
  total: number | null; // line total if the row carries one
  desc: string; // description text with qty/weight removed
  /** qty and price come from the count column / printed unit price of an item row, so a detail row may still refine them. */
  counted: boolean;
  /** unit price printed in the text that did not divide the amount (per-kg price) */
  textPrice: number | null;
}

function info(kind: RowKind, p: Partial<RowInfo> = {}): RowInfo {
  return { kind, qty: 0, unit: "", price: null, total: null, desc: "", counted: false, textPrice: null, ...p };
}

/** Internal line: ParsedLine plus assembly state. */
interface L extends ParsedLine {
  row: number;
  modified: boolean; // qty/weight already applied
  textPrice: number | null; // price printed in the item text: a per-kg price when it is not the unit price
}

/**
 * Extracts receipt lines, total, date and payment from OCR output (deterministic rules, no models).
 * Same behaviour as Go `receipt.Parse`.
 */
export function parse(res: OcrResult, opt: ParseOptions = {}): ParseResult {
  const tz = opt.timeZone ?? "Europe/Amsterdam";
  const now = opt.now ?? new Date();
  const rows = buildRows(res.lines);
  const out = parseRows(res, tz, now, rows);
  if (out.totalCents === null || out.sumCents >= out.totalCents) return out;
  // The sum falls short of the printed total. OCR sometimes loses a price ("20015" for "20,15") or trails junk after it
  // ("2,49 49"). Repair a row only when doing so makes the sum equal the total exactly, and only when exactly one row can.
  let fixed: ParseResult | null = null;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.amount !== null) continue;
    const c = repairAmount(rows[i]!.raw);
    if (c === null || out.sumCents + c !== out.totalCents) continue;
    const alt = rows.slice();
    alt[i] = { ...rows[i]!, amount: c, text: repairedText(rows[i]!.raw) };
    const r = parseRows(res, tz, now, alt);
    if (r.sumCents === out.totalCents) {
      if (fixed) return out; // ambiguous
      fixed = r;
    }
  }
  return fixed ?? out;
}

/** Reads a price out of a row the normal split could not. */
function repairAmount(raw: string): number | null {
  const f = trimSpace(raw);
  let m = repairPriceRe.exec(f);
  if (m) return parseAmount(m[1] + "," + m[2]);
  m = lostCommaRe.exec(f);
  if (m) return parseAmount(m[1] + "," + m[2]);
  return null;
}

function repairedText(raw: string): string {
  const f = trimSpace(raw);
  let m = repairPriceRe.exec(f);
  if (m) return trimSpace(f.slice(0, m.index));
  m = lostCommaRe.exec(f);
  if (m) return trimSpace(f.slice(0, m.index));
  return f;
}

function parseRows(res: OcrResult, tz: string, now: Date, rows: Row[]): ParseResult {
  const out: ParseResult = { lines: [], totalCents: null, sumCents: 0, purchasedAt: null, paymentMethod: "", reasons: [], rows };

  const folded = rows.map((r) => trimSpace(fold(r.text)));
  const raws = rows.map((r) => r.raw);

  let totalIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.amount !== null && totalRe.test(folded[i]!) && !subtotalRe.test(folded[i]!)) {
      totalIdx = i;
      break;
    }
  }
  // "Totaal" with its amount on the "22 Artikelen" row below (Dirk layout).
  let totalFromCount: number | null = null;
  if (totalIdx < 0) {
    for (let i = 0; i + 1 < rows.length; i++) {
      if (rows[i]!.amount === null && totalRe.test(folded[i]!) && rows[i + 1]!.amount !== null && artikelenRe.test(folded[i + 1]!)) {
        totalIdx = i;
        totalFromCount = rows[i + 1]!.amount;
        break;
      }
    }
  }
  let end = rows.length;
  if (totalIdx >= 0) {
    out.totalCents = rows[totalIdx]!.amount;
    if (totalFromCount !== null) out.totalCents = totalFromCount;
    end = totalIdx;
    for (let i = totalIdx + 1; i < rows.length; i++) {
      const m = paymentRe.exec(fold(rows[i]!.raw));
      if (m) {
        out.paymentMethod = paymentMethod(m[0]);
        break;
      }
    }
  } else {
    // Without a total, stop the item region at the first payment row.
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]!.amount !== null && paymentRe.test(folded[i]!)) {
        end = i;
        break;
      }
    }
  }

  const infos: RowInfo[] = rows.map(() => info("ignore"));
  let start = -1;
  for (let i = 0; i < end; i++) {
    infos[i] = classify(rows[i]!, folded[i]!);
    if (start < 0 && (rows[i]!.amount !== null || infos[i]!.kind === "qty" || infos[i]!.kind === "weight") && infos[i]!.kind !== "subtotal") start = i;
  }
  if (start < 0) start = end;
  else {
    const k = infos[start]!.kind;
    if ((k === "qty" || k === "weight") && start > 0 && infos[start - 1]!.kind === "desc") start--; // first item's name sits on the row above
  }

  const { lines, unattached } = assemble(rows, infos, start, end);
  out.lines = lines.map(({ row: _r, modified: _m, textPrice: _t, ...pl }) => pl);
  for (const l of lines) out.sumCents += l.lineTotalCents;
  const d = findDate(raws, tz, now);
  if (d) out.purchasedAt = d.toISOString().replace(/\.\d{3}Z$/, "Z");

  out.reasons = validate(out, lines, res.lines, unattached);
  return out;
}

function classify(r: Row, f: string): RowInfo {
  if (subtotalRe.test(f)) return info("subtotal");
  if (ignoreRe.test(f) || lonePriceRe.test(f) || savingsSummaryRe.test(f)) return info("ignore");

  let m = qtyFullRe.exec(f);
  if (m) return info("qty", { qty: parseDecimal(m[1]!) ?? 0, unit: "pc", price: parseAmount(m[2]!) ?? 0, total: r.amount });
  m = qtyBareRe.exec(f);
  if (m && r.amount !== null) return info("qty", { qty: parseDecimal(m[1]!) ?? 0, unit: "pc", price: r.amount });

  const wm = weightRe.exec(f) as (RegExpExecArray & { indices: [number, number][] }) | null;
  if (wm) {
    const [l0, l1] = wm.indices[0]!;
    const desc = trimSpace(r.text.slice(0, Math.min(l0, r.text.length)) + " " + r.text.slice(Math.min(l1, r.text.length)));
    const ri = info("weight", { qty: parseDecimal(wm[1]!) ?? 0, unit: "kg", price: parseAmount(wm[2]!) ?? 0, total: r.amount });
    if (letters.test(fold(desc)) && r.amount !== null) {
      ri.kind = "item";
      ri.desc = desc;
    }
    return ri;
  }

  const lm = litreRe.exec(f) as (RegExpExecArray & { indices: [number, number][] }) | null;
  if (lm) {
    const q = parseDecimal(lm[1]!) ?? 0;
    const p = parseAmount(lm[2]!) ?? 0;
    if (r.amount === null || Math.abs(mulCents(q, p) - r.amount) <= 1) {
      const [l0, l1] = lm.indices[0]!;
      const desc = trimSpace(r.text.slice(0, Math.min(l0, r.text.length)) + " " + r.text.slice(Math.min(l1, r.text.length)));
      const ri = info("weight", { qty: q, unit: "l", price: p, total: r.amount });
      if (letters.test(fold(desc)) && r.amount !== null) {
        ri.kind = "item";
        ri.desc = desc;
      }
      return ri;
    }
  }
  if (r.amount === null) {
    const wo = weightOnlyRe.exec(f);
    if (wo) return info("weightOnly", { qty: parseDecimal(wo[1]!) ?? 0, unit: "kg" });
    if (letters.test(f)) return info("desc", { desc: r.text });
    return info("ignore");
  }

  const amount = r.amount;
  if (depositRe.test(f)) {
    const ri = info("deposit", { total: amount, qty: 1 });
    const c = countFromText(r.text, amount);
    if (c) {
      ri.qty = c.qty;
      ri.price = c.unitCents;
    }
    return ri;
  }
  if (amount < 0 || discountRe.test(f)) return info("discount", { total: -Math.abs(amount) }); // discounts always reduce the sum
  if (bagRe.test(f) && amount <= 100) return info("bag", { total: amount });

  const ri = info("item", { qty: 1, unit: "pc", total: amount, desc: r.text });
  const im = qtyInlineRe.exec(f) as (RegExpExecArray & { indices: [number, number][] }) | null;
  if (im) {
    const [l0, l1] = im.indices[0]!;
    const q = parseDecimal(im[1]!) ?? 0;
    const p = parseAmount(im[2]!) ?? 0;
    // "6 x 0,33 L 2,99" is a pack of bottles, not six pieces at 0,33: a unit after the number says so.
    const [, e2] = im.indices[2]!;
    if (!packSizeRe.test(f.slice(e2))) {
      ri.qty = q;
      ri.price = p;
      ri.desc = trimSpace(r.text.slice(0, Math.min(l0, r.text.length)) + " " + r.text.slice(Math.min(l1, r.text.length)));
      return ri;
    }
  }
  const c = countFromText(r.text, amount);
  if (c) {
    ri.qty = c.qty;
    ri.price = c.unitCents;
    ri.counted = true;
  } else {
    ri.textPrice = textPriceOf(r.text);
  }
  return ri;
}

interface Modifier { row: number; qty: number; unit: string; price: number }

function assemble(rows: Row[], infos: RowInfo[], start: number, end: number): { lines: L[]; unattached: number } {
  const lines: L[] = [];
  const mods: Modifier[] = [];
  const weights: Modifier[] = [];
  let unattached = 0;
  let afterSubtotal = false;
  let pendingDesc = -1;

  const newItem = (row: number, desc: string, ri: RowInfo): void => {
    const l: L = {
      rawText: trimSpace(desc), kind: "item", qty: 1, unit: "pc", unitPriceCents: null,
      lineTotalCents: ri.total!, vatCode: rows[row]!.vat, parent: -1, row, modified: false, textPrice: ri.textPrice,
    };
    if (ri.price !== null) {
      l.qty = ri.qty;
      l.unit = ri.unit as L["unit"];
      l.modified = !ri.counted;
      l.unitPriceCents = ri.price;
    } else {
      l.unitPriceCents = l.lineTotalCents;
    }
    lines.push(l);
  };

  for (let i = start; i < end; i++) {
    const ri = infos[i]!;
    switch (ri.kind) {
      case "desc":
        pendingDesc = i;
        continue;
      case "item":
        newItem(i, ri.desc, ri);
        break;
      case "qty":
      case "weight": {
        const n = lines.length;
        if (ri.total !== null && pendingDesc === i - 1) {
          // Description on one row, qty/weight + total on the next.
          newItem(i, rows[pendingDesc]!.text, ri);
        } else if (ri.total !== null && n > 0 && lines[n - 1]!.kind === "item" && !lines[n - 1]!.modified && lines[n - 1]!.lineTotalCents === ri.total) {
          // "MELK 1,78" followed by "2 x 0,89 1,78": detail row for the item above.
          mods.push({ row: i, qty: ri.qty, unit: ri.unit, price: ri.price! });
        } else if (ri.total !== null) {
          newItem(i, rows[i]!.text, ri);
        } else {
          mods.push({ row: i, qty: ri.qty, unit: ri.unit, price: ri.price! });
        }
        break;
      }
      case "discount": {
        const l: L = {
          rawText: rows[i]!.text, kind: "discount", qty: 1, unit: "pc", unitPriceCents: null,
          lineTotalCents: ri.total!, vatCode: rows[i]!.vat, parent: -1, row: i, modified: false, textPrice: null,
        };
        l.parent = discountParent(lines, l.rawText, afterSubtotal);
        lines.push(l);
        break;
      }
      case "deposit":
      case "bag": {
        const k: Kind = ri.kind === "bag" ? "bag" : "deposit";
        let p = ri.total!, qty = 1;
        if (ri.price !== null) {
          p = ri.price;
          qty = ri.qty;
        }
        lines.push({
          rawText: rows[i]!.text, kind: k, qty, unit: "pc", unitPriceCents: p, lineTotalCents: ri.total!,
          vatCode: rows[i]!.vat, parent: -1, row: i, modified: false, textPrice: null,
        });
        break;
      }
      case "weightOnly":
        weights.push({ row: i, qty: ri.qty, unit: ri.unit, price: 0 });
        break;
      case "subtotal":
        afterSubtotal = true;
        break;
    }
    pendingDesc = -1;
  }

  for (const m of mods) {
    const idx = pickModifierTarget(lines, m);
    if (idx >= 0) {
      const l = lines[idx]!;
      l.qty = m.qty;
      l.unit = m.unit as L["unit"];
      l.modified = true;
      l.unitPriceCents = m.price;
    } else {
      unattached++;
    }
  }

  attachWeights(lines, weights);
  return { lines, unattached };
}

/**
 * Gives a weighed item ("GEMBER LOS 5,98 ... 2,45", per-kg price in the text) the weight printed on its own row
 * ("0,410 KG"): the nearest unmodified item above or below whose amount equals weight x price.
 */
function attachWeights(lines: L[], weights: Modifier[]): void {
  for (const w of weights) {
    let best = -1, bestDist = 1 << 30;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (l.kind !== "item" || l.modified || l.textPrice === null) continue;
      if (Math.abs(mulCents(w.qty, l.textPrice) - l.lineTotalCents) > 1) continue;
      const d = Math.abs(l.row - w.row);
      if (d < bestDist && d <= 2) {
        best = i;
        bestDist = d;
      }
    }
    if (best >= 0) {
      const l = lines[best]!;
      l.qty = w.qty;
      l.unit = w.unit as L["unit"];
      l.modified = true;
      l.unitPriceCents = l.textPrice;
    }
  }
}

/** The item a qty/weight row belongs to: the adjacent item whose total matches qty x unit price, else the previous unmodified item. */
function pickModifierTarget(lines: L[], m: Modifier): number {
  let prev = -1, next = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.kind !== "item" || l.modified) continue;
    if (l.row < m.row) prev = i;
    else if (next < 0) next = i;
  }
  const want = mulCents(m.qty, m.price);
  const fits = (i: number): boolean => i >= 0 && Math.abs(lines[i]!.lineTotalCents - want) <= 1;
  if (fits(prev)) return prev;
  if (fits(next)) return next;
  return prev >= 0 ? prev : next;
}

/** Links a discount to the item it reduces: an item sharing a distinctive word with the discount text, else (before the subtotal) the preceding item. */
function discountParent(lines: L[], text: string, afterSubtotal: boolean): number {
  const words = significantWords(text);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.kind !== "item") continue;
    const itemWords = significantWords(lines[i]!.rawText);
    for (const w of words) if (itemWords.has(w)) return i;
  }
  if (afterSubtotal) return -1;
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i]!.kind === "item") return i;
  return -1;
}

function significantWords(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of fields(normalise(s))) if (w.length >= 4 && !discountRe.test(w)) out.add(w);
  return out;
}

function paymentMethod(m: string): string {
  if (m.includes("contant")) return "contant";
  if (m.includes("visa") || m.includes("mastercard") || m.includes("credit")) return "creditcard";
  return "pin";
}

function validate(r: ParseResult, lines: L[], ocrLines: OcrLine[], unattached: number): string[] {
  const reasons: string[] = [];
  if (r.totalCents === null) reasons.push(REASON_NO_TOTAL);
  else if (Math.abs(r.sumCents - r.totalCents) > 1) reasons.push(REASON_TOTAL_MISMATCH);
  for (const l of lines) {
    if (l.kind === "item" && l.modified && l.unitPriceCents !== null) {
      const tol = l.unit === "pc" ? 0 : 1;
      if (Math.abs(mulCents(l.qty, l.unitPriceCents) - l.lineTotalCents) > tol) {
        reasons.push(REASON_LINE_MATH);
        break;
      }
    }
  }
  if (r.purchasedAt === null) reasons.push(REASON_NO_DATE);
  if (medianConf(ocrLines) < 0.8) reasons.push(REASON_LOW_CONF);
  if (unattached >= 1) reasons.push(REASON_UNPARSED_ROWS);
  return reasons;
}

function medianConf(ls: OcrLine[]): number {
  if (ls.length === 0) return 0;
  const c = ls.map((l) => l.conf).sort((a, b) => a - b);
  return c[Math.floor(c.length / 2)]!;
}
