import { goRe, fields, trimSpace } from "./text";
import { parseAmount } from "./numbers";

// Receipts with an "AANTAL / OMSCHRIJVING / PRIJS / BEDRAG" layout print one row per item: "2 COCA-COLA 2,49" with the
// line amount 4,98 at the right (count, name, unit price, then the amount that buildRows splits off). The count column
// is read by OCR with systematic errors, so the printed arithmetic is the authority:
//  - unit price in the text and amount == unit price: one piece;
//  - unit price in the text and amount == k x unit price (k >= 2): k pieces, even when the count is garbled;
//  - no unit price in the text: the count is believed only when the amount divides by it exactly into a plausible
//    unit price, and never for "7" (the usual misreading of "1" and "2").
// A trailing price that does not divide the amount is a per-kg price or noise: the line stays one piece.

const leadCountRe = goRe(String.raw`^(\d{1,2})\s+\S`);

/** Cheapest believable unit price when only the count column vouches for the quantity. */
const MIN_UNIT_CENTS = 5;

/** Quantity and unit price (cents) of an item row from its text (row without the amount) and amount; null = one piece. */
export function countFromText(text: string, total: number): { qty: number; unitCents: number } | null {
  if (total <= 0) return null;
  text = trimSpace(text);
  const p = trailingPrice(text);
  if (p !== null) {
    if (p <= 0 || p >= total || total % p !== 0) return null;
    const k = total / p;
    if (k < 2 || k > 99) return null;
    return { qty: k, unitCents: p };
  }
  const m = leadCountRe.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 2 || n === 7 || total % n !== 0 || total / n < MIN_UNIT_CENTS) return null;
  return { qty: n, unitCents: total / n };
}

/** The money token that ends the text, if any. */
export function trailingPrice(text: string): number | null {
  const f = fields(text);
  if (f.length < 2) return null; // a lone price is not a unit price
  const p = parseAmount(f[f.length - 1]!);
  return p === null || p < 0 ? null : p;
}

/** Trailing price of an item row whether or not it divided the amount: the per-kg price of "GEMBER LOS 5,98". */
export function textPriceOf(text: string): number | null {
  const p = trailingPrice(trimSpace(text));
  return p !== null && p > 0 ? p : null;
}

/** A row holding only a weight: "0.410 KG", "1,174 kg". */
export const weightOnlyRe = goRe(String.raw`^(\d+[.,]\d{1,3})\s*kg$`);

/** Applies the count rules to a stored line (lines saved before the rules existed). (Go: RequantifyText) */
export function requantifyText(rawText: string, total: number): { qty: number; unitCents: number } | null {
  return countFromText(rawText, total);
}
