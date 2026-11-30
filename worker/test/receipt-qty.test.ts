/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { mulCents, parse } from "../src/receipt";
import type { OcrLine, OcrResult } from "../src/receipt";

const AMS = "Europe/Amsterdam";
const now = new Date("2026-10-10T16:00:00Z");

const data = import.meta.glob("./data/**/*.json", { eager: true, import: "default" }) as Record<string, any>;
const golden = data["./data/qty_golden.json"] as Record<string, string[]>;

// Real (sanitised) receipts that reconcile; qty_golden.json holds the expected kind|qty|unit|unit price|line total|raw text of every line.
const goldenFiles = [
  "live/receipt_1.json", "live/receipt_2.json", "live/receipt_4.json", "live/receipt_5.json", "live/receipt_6.json",
  "live/receipt_7.json", "live/receipt_8.json", "live/receipt_10.json", "live/receipt_12.json", "live/receipt_13.json",
  "live/receipt_14.json", "live/receipt_16.json", "live/receipt_17.json", "live/receipt_19.json", "live/receipt_20.json",
  "live/receipt_21.json", "live/receipt_23.json", "real_1466.json", "real_1470.json", "ah_subtotal_1469.json", "ah_subtotal_1471.json",
];

const parseFile = (f: string) => parse(data[`./data/${f}`] as OcrResult, { timeZone: AMS, now });

function layout(...rows: string[]): OcrResult {
  const lines: OcrLine[] = [];
  rows.forEach((r, i) => {
    const y = 40 + i * 46;
    const k = r.indexOf("|");
    const left = k < 0 ? r : r.slice(0, k), right = k < 0 ? "" : r.slice(k + 1);
    if (left) lines.push({ text: left, conf: 0.98, box: [30, y, 300, y + 30] });
    if (right) { const j = (i % 3) - 1; lines.push({ text: right, conf: 0.97, box: [380, y + j, 460, y + 32 + j] }); }
  });
  return { engine: "test", ms: 0, width: 0, height: 0, lines };
}
const p = (...rows: string[]) => parse(layout(...rows), { timeZone: AMS, now });
const fmt = (r: ReturnType<typeof p>) =>
  r.lines.map((l) => [l.rawText, l.kind, l.qty, l.unit, l.unitPriceCents ?? 0, l.lineTotalCents]);

describe("quantity golden", () => {
  it("matches the golden file for every real receipt", () => {
    for (const f of goldenFiles) {
      const got = parseFile(f).lines.map((l) => `${l.kind}|${l.qty}|${l.unit}|${l.unitPriceCents ?? -1}|${l.lineTotalCents}|${l.rawText}`);
      expect(got.join("\n"), f).toBe((golden[f] ?? []).join("\n"));
    }
  });

  it("qty x unit price == line total on every reconciling receipt", () => {
    for (const f of goldenFiles) {
      for (const l of parseFile(f).lines) {
        if ((l.kind !== "item" && l.kind !== "deposit") || l.unitPriceCents === null) continue;
        const tol = l.unit === "pc" ? 0 : 1;
        expect(Math.abs(mulCents(l.qty, l.unitPriceCents) - l.lineTotalCents), `${f}: ${l.rawText}`).toBeLessThanOrEqual(tol);
      }
    }
  });
});

describe("count column patterns", () => {
  const cases: [string, string, [string, string, number, string, number, number]][] = [
    ["count and unit price", "2 COCA-COLA 2,49|4,98", ["2 COCA-COLA 2,49", "item", 2, "pc", 249, 498]],
    ["count 1", "1 SPELTWAFELS|1,79", ["1 SPELTWAFELS", "item", 1, "pc", 179, 179]],
    ["count column read as 21", "21 AH BIO MELK 1,39|2,78", ["21 AH BIO MELK 1,39", "item", 2, "pc", 139, 278]],
    ["two digit count glued to a speck", "2T SCHARRELEI 4,19|8,38", ["2T SCHARRELEI 4,19", "item", 2, "pc", 419, 838]],
    ["count 15 is really 5", "15 RED BULL 1,75|8,75", ["15 RED BULL 1,75", "item", 5, "pc", 175, 875]],
    ["count lost, price printed", ". KIWI SUNGOLD 6,59|13,18", [". KIWI SUNGOLD 6,59", "item", 2, "pc", 659, 1318]],
    ["count noise letter, price printed", "J KOH THAI 2,29|9,16", ["J KOH THAI 2,29", "item", 4, "pc", 229, 916]],
    ["count is 10", "10 JW SARDINES 2,29|22,90", ["10 JW SARDINES 2,29", "item", 10, "pc", 229, 2290]],
    ["count above one, amount equals price: one piece", "2 DILLE 2,29|2,29", ["2 DILLE 2,29", "item", 1, "pc", 229, 229]],
    ["count without printed price", "2 DILLE|1,70", ["2 DILLE", "item", 2, "pc", 85, 170]],
    ["count that does not divide the amount", "3 NALYS KP|11,29", ["3 NALYS KP", "item", 1, "pc", 1129, 1129]],
    ["7 is a misread 1", "7 LIPTON PEACH|3,50", ["7 LIPTON PEACH", "item", 1, "pc", 350, 350]],
    ["letter noise is not a count", "T CAMP YOGHURT|3,69", ["T CAMP YOGHURT", "item", 1, "pc", 369, 369]],
    ["article number is not a count", "1234 PASTA|2,19", ["1234 PASTA", "item", 1, "pc", 219, 219]],
    ["volume in the name is not a count", "HALFVOLLE MELK 1 5L|1,75", ["HALFVOLLE MELK 1 5L", "item", 1, "pc", 175, 175]],
    ["pack in the name", "6X330ML BIER|4,99", ["6X330ML BIER", "item", 1, "pc", 499, 499]],
    ["pack with a decimal volume is not six pieces", "BIER 6 x 0,33 L|4,99", ["BIER 6 x 0,33 L", "item", 1, "pc", 499, 499]],
    ["bottle size before the price", "SUNFLOWER 0.92L|1,59", ["SUNFLOWER 0.92L", "item", 1, "pc", 159, 159]],
    ["deposit with count", "6 Statiegeld 0,25|1,50", ["6 Statiegeld 0,25", "deposit", 6, "pc", 25, 150]],
    ["deposit one", "1 Statiegeld 0,25|0,25", ["1 Statiegeld 0,25", "deposit", 1, "pc", 25, 25]],
    ["inline multiplication", "MELK 2 x 0,89|1,78", ["MELK", "item", 2, "pc", 89, 178]],
  ];
  it.each(cases)("%s", (_name, row, want) => {
    expect(fmt(p("01-10-2026|", row))).toEqual([want]);
  });
});

describe("per-unit style rows", () => {
  it("handles per-piece, per-kg and per-litre layouts", () => {
    expect(fmt(p("01-10-2026|", "RODE UIEN 1KG|", "3 x 1,25 €/St|3,75", "TOTAAL|3,75"))).toEqual([["RODE UIEN 1KG", "item", 3, "pc", 125, 375]]);
    expect(fmt(p("01-10-2026|", "GEMBER LOS 5,98|2,45", "0.410 KG|", "TOTAAL|2,45"))).toEqual([["GEMBER LOS 5,98", "item", 0.41, "kg", 598, 245]]);
    expect(fmt(p("01-10-2026|", "GEMBER LOS 5,98|2,45", "0.900 KG|", "TOTAAL|2,45"))).toEqual([["GEMBER LOS 5,98", "item", 1, "pc", 245, 245]]);
    expect(fmt(p("01-10-2026|", "ZOETE AARDAPPEL|", "3,860 kg x 3,49 €/kg|13,47", "TOTAAL|13,47"))).toEqual([["ZOETE AARDAPPEL", "item", 3.86, "kg", 349, 1347]]);
    expect(fmt(p("01-10-2026|", "DIESEL|", "1,25 l x 1,89 €/l|2,36", "TOTAAL|2,36"))).toEqual([["DIESEL", "item", 1.25, "l", 189, 236]]);
  });
});
