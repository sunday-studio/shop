/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { findDate, mergeSplitQtyRows, mulCents, parse, parseAmount, requantifyText } from "../src/receipt";
import type { Kind, OcrLine, OcrResult, ParseResult, Row } from "../src/receipt";
import { zonedToUtc } from "../src/receipt/dates";

const AMS = "Europe/Amsterdam";
const now = new Date("2026-10-10T16:00:00Z"); // 2026-10-10 18:00 Amsterdam (CEST)
const ams = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
  new Date(zonedToUtc(AMS, y, mo, d, h, mi, s)).toISOString().replace(".000Z", "Z");

/** Builds OCR lines like PP-OCR: description and price column as separate boxes on one baseline ("left|right"). */
function layout(...rows: string[]): OcrResult {
  const lines: OcrLine[] = [];
  rows.forEach((r, i) => {
    const y = 40 + i * 46;
    const k = r.indexOf("|");
    const left = k < 0 ? r : r.slice(0, k), right = k < 0 ? "" : r.slice(k + 1);
    if (left !== "") lines.push({ text: left, conf: 0.98, box: [30, y, 300, y + 30] });
    if (right !== "") {
      const j = (i % 3) - 1; // +-1px jitter
      lines.push({ text: right, conf: 0.97, box: [380, y + j, 460, y + 32 + j] });
    }
  });
  return { engine: "test", ms: 0, width: 0, height: 0, lines };
}
const p = (...rows: string[]) => parse(layout(...rows), { timeZone: AMS, now });

interface Want { text: string; kind: Kind; qty: number; unit: string; price: number; total: number }
const w = (text: string, kind: Kind, qty: number, unit: string, price: number, total: number): Want => ({ text, kind, qty, unit, price, total });
function expectLines(r: ParseResult, want: Want[]) {
  const got = r.lines.map((l) => w(l.rawText, l.kind, l.qty, l.unit, l.unitPriceCents ?? 0, l.lineTotalCents));
  expect(got).toEqual(want);
}

const data = import.meta.glob("./data/**/*.json", { eager: true, import: "default" }) as Record<string, any>;
const load = (name: string): OcrResult => {
  const d = data[`./data/${name}`];
  if (!d) throw new Error("missing test data " + name);
  return d;
};
const parseFile = (name: string) => parse(load(name), { timeZone: AMS, now });

describe("parse", () => {
  it("parses a full receipt", () => {
    const r = p(
      "ALBERT HEIJN|", "Kassabon 10-10-2026 14:32|", "AH HALFV MELK 1,5L|1,29 B", "BANANEN|1,78 B", "2 x 0,89|",
      "KIPFILET|1,79 B", "0,512 kg x 3,49 EUR/kg|", "BONUS KIPFILET|-0,50 B", "STATIEGELD|0,15", "DRAAGTAS|0,25",
      "TOTAAL|4,76", "PIN|4,76", "BTW 9% over 3,70|0,33",
    );
    expectLines(r, [
      w("AH HALFV MELK 1,5L", "item", 1, "pc", 129, 129),
      w("BANANEN", "item", 2, "pc", 89, 178),
      w("KIPFILET", "item", 0.512, "kg", 349, 179),
      w("BONUS KIPFILET", "discount", 1, "pc", 0, -50),
      w("STATIEGELD", "deposit", 1, "pc", 15, 15),
      w("DRAAGTAS", "bag", 1, "pc", 25, 25),
    ]);
    expect(r.lines[3]!.parent).toBe(2);
    expect(r.totalCents).toBe(476);
    expect(r.sumCents).toBe(476);
    expect(r.reasons).toEqual([]);
    expect(r.paymentMethod).toBe("pin");
    expect(r.purchasedAt).toBe("2026-10-10T12:32:00Z");
    expect(r.lines[0]!.vatCode).toBe("B");
  });

  it("resolves a qty row by arithmetic", () => {
    const r = p("01-10-2026|", "MELK|1,29", "2 x 0,89|", "BANANEN|1,78", "TOTAAL|3,07");
    expectLines(r, [w("MELK", "item", 1, "pc", 129, 129), w("BANANEN", "item", 2, "pc", 89, 178)]);
    expect(r.reasons).toEqual([]);
  });

  it("reads description then weight with total", () => {
    const r = p("01-10-2026|", "BANANEN|", "0,512kg x 3,49|1,79", "TOTAAL|1,79");
    expectLines(r, [w("BANANEN", "item", 0.512, "kg", 349, 179)]);
    expect(r.reasons).toEqual([]);
  });

  it("reads inline qty", () => {
    expectLines(p("01-10-2026|", "MELK 2 x 0,89|1,78", "TOTAAL|1,78"), [w("MELK", "item", 2, "pc", 89, 178)]);
  });

  it("detail row repeating the total", () => {
    const r = p("01-10-2026|", "MELK|1,78", "2 x 0,89|1,78", "TOTAAL|1,78");
    expectLines(r, [w("MELK", "item", 2, "pc", 89, 178)]);
    expect(r.reasons).toEqual([]);
  });

  it("handles a bonus block after the subtotal", () => {
    const r = p("01-10-2026|", "KIPFILET|4,00", "HAVERMOUT|1,00", "SUBTOTAAL|5,00", "BONUS KIPFILET|0,50-", "BONUS BOX|-0,25", "TOTAAL|4,25");
    expectLines(r, [
      w("KIPFILET", "item", 1, "pc", 400, 400), w("HAVERMOUT", "item", 1, "pc", 100, 100),
      w("BONUS KIPFILET", "discount", 1, "pc", 0, -50), w("BONUS BOX", "discount", 1, "pc", 0, -25),
    ]);
    expect([r.lines[2]!.parent, r.lines[3]!.parent]).toEqual([0, -1]);
    expect(r.reasons).toEqual([]);
  });

  it("glued VAT code and single box rows", () => {
    const res: OcrResult = { engine: "t", ms: 0, width: 0, height: 0, lines: [
      { text: "05-10-2026 09:12", conf: 0.99, box: [10, 10, 200, 30] },
      { text: "YOGHURT 0% 1,29B", conf: 0.99, box: [10, 50, 400, 80] },
      { text: "Te betalen € 1,29", conf: 0.99, box: [10, 90, 400, 120] },
    ] };
    const r = parse(res, { timeZone: AMS, now });
    expectLines(r, [w("YOGHURT 0%", "item", 1, "pc", 129, 129)]);
    expect(r.lines[0]!.vatCode).toBe("B");
    expect(r.reasons).toEqual([]);
  });

  it.each([
    ["no total", ["01-10-2026|", "MELK|1,29"], ["no_total"]],
    ["mismatch", ["01-10-2026|", "MELK|1,29", "TOTAAL|2,29"], ["total_mismatch"]],
    ["no date", ["MELK|1,29", "TOTAAL|1,29"], ["no_date"]],
    ["line math", ["01-10-2026|", "MELK 2 x 0,89|1,99", "TOTAAL|1,99"], ["line_math"]],
    ["old date rejected", ["01-10-2019|", "MELK|1,29", "TOTAAL|1,29"], ["no_date"]],
  ])("reasons: %s", (_n, rows, want) => {
    expect(p(...rows).reasons).toEqual(want);
  });

  it("flags low confidence", () => {
    const res = layout("01-10-2026|", "MELK|1,29", "TOTAAL|1,29");
    for (const l of res.lines) l.conf = 0.5;
    expect(parse(res, { timeZone: AMS, now }).reasons).toContain("low_conf");
  });

  it("tolerates OCR noise", () => {
    const r = p("21-09-2026 17:08|", "KOFFIEBONEN|17,98 B.", "2 x 8,99|", "BANANEN|", "1;338 kg x 3,49 EUR/kg|.4,67 B",
      "PASTA|1,19.", "APPELS|2,79.B", "BONUS APPELS|-0,50.B", "TOTAAL|26,13");
    expectLines(r, [
      w("KOFFIEBONEN", "item", 2, "pc", 899, 1798), w("BANANEN", "item", 1.338, "kg", 349, 467), w("PASTA", "item", 1, "pc", 119, 119),
      w("APPELS", "item", 1, "pc", 279, 279), w("BONUS APPELS", "discount", 1, "pc", 0, -50),
    ]);
    expect(r.reasons).toEqual([]);
  });

  it("does not turn a subtotal with a leading count into an item", () => {
    const r = p("01-10-2026|", "MELK|1,29", "BROOD|2,00", "2 SUBTOTAAL|3,29", "2 TOTAAL|3,29");
    expectLines(r, [w("MELK", "item", 1, "pc", 129, 129), w("BROOD", "item", 1, "pc", 200, 200)]);
    expect(r.reasons).toEqual([]);
  });

  it("real receipts: subtotal rows never become lines", () => {
    for (const [file, total] of [["ah_subtotal_1469.json", 726], ["ah_subtotal_1471.json", 2692]] as const) {
      const r = parseFile(file);
      for (const l of r.lines) expect(l.rawText.toLowerCase(), file).not.toContain("subtotaal");
      expect([r.totalCents, r.sumCents], file).toEqual([total, total]);
      if (file === "ah_subtotal_1469.json") {
        expect(r.purchasedAt).not.toBeNull();
        const day = new Intl.DateTimeFormat("en-CA", { timeZone: AMS }).format(new Date(r.purchasedAt!));
        expect(day).toBe("2025-05-20");
      }
    }
  });

  it("Dirk count and price rows", () => {
    const r = p("01-10-2026|", "1 MELK 1,29|1,29", "Van 2,49 voor|4,49", "7 3,49|", "Totaal|", "22 Artikelen|1,29");
    expectLines(r, [w("1 MELK 1,29", "item", 1, "pc", 129, 129)]);
    expect(r.totalCents).toBe(129);
  });

  it("repairs OCR price glitches only when the sum then equals the total", () => {
    for (const [file, total] of [["real_1466.json", 10537], ["real_1470.json", 1830]] as const) {
      const r = parseFile(file);
      expect([r.totalCents, r.sumCents, r.reasons], file).toEqual([total, total, []]);
    }
    const r = p("01-10-2026|", "MELK|1,29", "KAAS 2,49 49|", "TOTAAL|9,99");
    expect(r.sumCents).toBe(129);
  });

  it("flags a curled photo instead of guessing", () => {
    const r = parseFile("real_1475.json");
    expect(r.totalCents).toBe(4504);
    expect(r.reasons).toContain("total_mismatch");
  });

  it("live batch reconciles", () => {
    const want: Record<number, number> = {
      1: 8468, 2: 9980, 3: 0, 4: 8468, 5: 3197, 6: 5932, 7: 10238, 8: 9980, 10: 6626, 12: 1829, 13: 10537,
      14: 6262, 16: 726, 17: 1830, 19: 4740, 20: 662, 21: 4868, 23: 2084,
    };
    for (const [id, total] of Object.entries(want)) {
      const r = parseFile(`live/receipt_${id}.json`);
      if (total === 0) { expect(r.reasons).toContain("total_mismatch"); continue; }
      expect([r.totalCents, r.sumCents], `receipt ${id} ${r.reasons}`).toEqual([total, total]);
    }
  });

  it("blank-text amount rows belong to the label above (receipt 4)", () => {
    const r = parseFile("live/receipt_4.json");
    for (const l of r.lines) {
      expect(l.rawText).not.toBe("");
      expect(l.rawText.toLowerCase()).not.toContain("pinnen");
      expect(l.rawText.toLowerCase()).not.toContain("waarvan");
    }
    const got = Object.fromEntries(r.lines.map((l) => [l.rawText, l.lineTotalCents]));
    expect(got["1 SPELTWAFELS"]).toBe(129);
    expect(got["1 MANDARIJNEN"]).toBe(279);
    expect(r.totalCents).toBe(8468);
    expect(r.reasons).toEqual([]);
  });

  it("total with a missing first letter (receipt 8)", () => {
    const r = parseFile("live/receipt_8.json");
    expect([r.totalCents, r.sumCents]).toEqual([9980, 9980]);
  });

  it("split quantity row is one line (receipt 17)", () => {
    const r = parseFile("live/receipt_17.json");
    expect([r.totalCents, r.sumCents]).toEqual([1830, 1830]);
    const dille = r.lines.filter((l) => l.rawText.includes("DILLE"));
    expect(dille).toHaveLength(1);
    expect(dille[0]!.lineTotalCents).toBe(170);
    const row = (text: string, amount: number): Row => ({ raw: text, text, amount, vat: "", conf: 1, y: 0 });
    expect(mergeSplitQtyRows([row("Nt", 170), row("2 DILLE", 90)])).toHaveLength(2);
  });

  it("splits a decimal that Apple Vision returned as two observations", () => {
    const r = p("01-10-2026|", "HOLTE 4 ,99|", "TOTAAL|4,99");
    expectLines(r, [w("HOLTE", "item", 1, "pc", 499, 499)]);
  });

  it("parses a 60-line receipt well under 10 ms", () => {
    const rows = ["01-10-2026|"];
    let sum = 0;
    for (let i = 0; i < 58; i++) { const c = 100 + i; sum += c; rows.push(`AH PRODUCT ${i} KIPFILET|${(c / 100).toFixed(2).replace(".", ",")} B`); }
    rows.push(`TOTAAL|${(sum / 100).toFixed(2).replace(".", ",")}`);
    const res = layout(...rows);
    parse(res, { timeZone: AMS, now }); // warm up
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) parse(res, { timeZone: AMS, now });
    expect((performance.now() - t0) / 10).toBeLessThan(10);
  });
});

describe("parseAmount", () => {
  it("parses money tokens", () => {
    const cases: Record<string, number> = {
      "1,29": 129, "1.29": 129, "-0,50": -50, "0,50-": -50, "1.234,56": 123456, "1234.56": 123456, "€1,29": 129, "EUR 1,29": 129, "12,00": 1200,
    };
    for (const [input, want] of Object.entries(cases)) expect(parseAmount(input), input).toBe(want);
    for (const bad of ["0,512", "12", "1,2", "abc", "10-10-2026", "2x"]) expect(parseAmount(bad), bad).toBeNull();
  });
});

describe("findDate", () => {
  it("finds dates and times in Amsterdam local time", () => {
    const cases: [string, string][] = [
      ["Datum: 03-10-2026 18:05", ams(2026, 10, 3, 18, 5)],
      ["03/10/26", ams(2026, 10, 3)],
      ["3.10.2026 9:07:11", ams(2026, 10, 3, 9, 7, 11)],
      ["07-10-202618:44", ams(2026, 10, 7, 18, 44)],
      ["Kassa 3 21-09-2026 Bon 1234", ams(2026, 9, 21)],
    ];
    for (const [input, want] of cases) expect(findDate([input], AMS, now)?.toISOString().replace(".000Z", "Z"), input).toBe(want);
    for (const bad of ["31-02-2026", "01-01-2030", "no date"]) expect(findDate([bad], AMS, now), bad).toBeNull();
  });

  it("converts zones correctly across DST", () => {
    expect(ams(2026, 10, 3, 18, 5)).toBe("2026-10-03T16:05:00Z"); // CEST +2
    expect(ams(2026, 1, 15, 12, 0)).toBe("2026-01-15T11:00:00Z"); // CET +1
    expect(ams(2026, 3, 29, 12, 0)).toBe("2026-03-29T10:00:00Z"); // day DST starts
  });
});

describe("mulCents / requantify", () => {
  it("rounds half away from zero", () => {
    expect(mulCents(0.5, 5)).toBe(3);
    expect(mulCents(-0.5, 5)).toBe(-3);
  });
  it("requantifyText", () => {
    expect(requantifyText("2 COCA-COLA 2,49", 498)).toEqual({ qty: 2, unitCents: 249 });
    expect(requantifyText("1 SPELTWAFELS", 179)).toBeNull();
  });
});
