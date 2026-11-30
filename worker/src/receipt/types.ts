/** OCR output (the contract of the OCR service and of the app's `ocr` upload field). Boxes are pixels, top-left origin. */
export interface OcrLine { text: string; conf: number; box: [number, number, number, number] }
export interface OcrResult { engine: string; version?: string; ms: number; width: number; height: number; lines: OcrLine[] }

export type Kind = "item" | "discount" | "deposit" | "bag";

export interface ParsedLine {
  rawText: string;
  kind: Kind;
  qty: number;
  unit: "pc" | "kg" | "l";
  unitPriceCents: number | null;
  lineTotalCents: number;
  vatCode: string;
  /** Index into ParseResult.lines of the line a discount/deposit attaches to, -1 if none. */
  parent: number;
}

export interface Row { raw: string; text: string; amount: number | null; vat: string; conf: number; y: number }

export interface ParseResult {
  lines: ParsedLine[];
  totalCents: number | null;
  sumCents: number;
  /** ISO timestamp (UTC, second precision) of the purchase, or null. */
  purchasedAt: string | null;
  paymentMethod: string;
  /** "no_total" | "total_mismatch" | "line_math" | "no_date" | "low_conf" | "unparsed_rows" */
  reasons: string[];
  rows: Row[];
}

export interface ParseOptions {
  /** IANA zone for dates on the receipt. Default "Europe/Amsterdam". */
  timeZone?: string;
  now?: Date;
}

export const PARSER_VERSION = 3;
