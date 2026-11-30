import { describe, expect, it } from "vitest";
import {
  aliasMatch, finishCandidates, fold, normalise, rankHits, score, scoreAliasHits, search, searchPlan, suggest, trigrams,
} from "../src/match";

describe("score", () => {
  it("ranks receipt text to its product above the decoys", () => {
    const products = ["halfvol melk", "vol melk", "karnemelk", "halfvol yoghurt", "kipfilet", "kipdijfilet"];
    const cases: Record<string, string> = {
      "ah halfvol melk 1,5l": "halfvol melk",
      "melk halfvol": "halfvol melk",
      "kipfilet 500g": "kipfilet",
      karnemlk: "karnemelk",
      "halfvol yogh": "halfvol yoghurt",
    };
    for (const [text, want] of Object.entries(cases)) {
      let best = "", bestScore = -1;
      for (const p of products) {
        const s = score(normalise(text), p);
        if (s > bestScore) { best = p; bestScore = s; }
      }
      expect(best, text).toBe(want);
    }
  });

  it("has sane bounds", () => {
    expect(score("melk", "melk")).toBe(1);
    expect(score("melk", "zzzz")).toBeLessThanOrEqual(0.3);
    expect(score("", "melk")).toBe(0);
  });
});

describe("trigrams", () => {
  it("returns distinct 3-grams of each word", () => {
    expect(trigrams("melk ah")).toEqual(["mel", "elk"]);
  });
});

describe("normalise", () => {
  it("canonicalises receipt text", () => {
    const cases: Record<string, string> = {
      "AH HALFV MELK 1,5L": "ah halfvol melk 1,5l",
      "Crème Fraîche": "creme fraiche",
      "  KIPFILET   1,79 B ": "kipfilet b",
      "M&M's": "m en m s",
      "Volle Yoghurt 1 LTR": "vol yoghurt 1 l",
      "BONUS: 2e HALVE PRIJS!!": "bonus 2e halve prijs",
    };
    for (const [input, want] of Object.entries(cases)) expect(normalise(input), input).toBe(want);
  });

  it("folds accents", () => {
    for (let i = 0; i < 100; i++) expect(fold("Crème Fraîche ÉCLAIR")).toBe("creme fraiche eclair");
  });
});

describe("matcher halves", () => {
  it("builds the FTS query", () => {
    expect(searchPlan("melk ah")).toEqual({ norm: "melk ah", ftsMatch: '"mel" OR "elk"' });
    expect(searchPlan("ah").ftsMatch).toBeNull();
    expect(searchPlan("   ")).toEqual({ norm: "", ftsMatch: null });
    expect(aliasMatch("ab").ftsMatch).toBeNull();
  });

  const products = [
    { id: 2, name: "Halfvolle melk", nameEn: "Semi-skimmed milk", brand: "AH" },
    { id: 1, name: "Kipfilet", nameEn: "", brand: "" },
  ];
  const hits = [
    { kind: "product", refId: 2, shopId: null, text: "halfvolle melk" },
    { kind: "alias", refId: 2, shopId: 7, text: "ah halfvol melk" },
    { kind: "product", refId: 1, shopId: null, text: "kipfilet" },
  ];

  it("ranks hits, applies the same-shop bonus and attaches names", () => {
    const out = suggest("AH HALFV MELK", hits, products, 7);
    expect(out[0]).toMatchObject({ productId: 2, name: "Halfvolle melk", nameEn: "Semi-skimmed milk", brand: "AH", via: "alias", score: 1 });
    expect(out.every((c) => c.score >= 0.75)).toBe(true);
    expect(out.find((c) => c.productId === 1)).toBeUndefined();
    const best = rankHits("ah halfvol melk", hits, 7);
    expect(best.get(2)!.score).toBe(1);
    expect(rankHits("ah halfvol melk", hits, 8).get(2)!.score).toBe(1); // exact match, no bonus needed
  });

  it("limits, orders ties by product id and omits empty optional fields", () => {
    const best = new Map([[1, { score: 0.9, via: "product" }], [2, { score: 0.9, via: "product" }]]);
    const out = finishCandidates(best, products, 1, 0);
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ productId: 1, name: "Kipfilet", score: 0.9, via: "product" });
    expect(search("   ", hits, products)).toEqual([]);
  });

  it("scores alias rows", () => {
    const rows = [
      { text: "ah halfvol melk", productId: 2, productName: "Halfvolle melk", shopId: 7, shopName: "AH" },
      { text: "kipfilet", productId: 1, productName: "Kipfilet", shopId: null, shopName: "" },
    ];
    const out = scoreAliasHits("AH halfv melk", rows, 5, 0.75);
    expect(out.map((h) => h.productId)).toEqual([2]);
    expect(out[0]!.score).toBe(1);
  });
});
