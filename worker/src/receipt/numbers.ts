import { goRe, trimSpace, roundHalfAway } from "./text";

/** Money token as printed on Dutch/English receipts: "1,29", "1.29", "-0,50", "0,50-", "1.234,56", "€1,29", "EUR 1,29". */
const amountRe = goRe(String.raw`^(-)?(?:€|eur)?\s*(\d{1,3}(?:[.\s]\d{3})*|\d+)[.,](\d{2})(-)?$`);

/** Converts a money token to cents; requires exactly two decimals so quantities ("0,512") and integers are not prices. */
export function parseAmount(s: string): number | null {
  const m = amountRe.exec(trimSpace(s).toLowerCase());
  if (!m) return null;
  const whole = Number(m[2]!.replace(/[. \t\n\f\r]/g, ""));
  if (!Number.isSafeInteger(whole)) return null;
  const cents = whole * 100 + Number(m[3]);
  return m[1] === "-" || m[4] === "-" ? -cents : cents;
}

/** Parses "0,512" or "0.512" as a float; null when it is not a number. */
export function parseDecimal(s: string): number | null {
  const t = trimSpace(s).replaceAll(",", ".");
  if (t === "") return null;
  const f = Number(t);
  return Number.isNaN(f) ? null : f;
}

/** qty x unitCents rounded half away from zero. */
export function mulCents(qty: number, unitCents: number): number {
  return roundHalfAway(qty * unitCents);
}

export const abs = Math.abs;
