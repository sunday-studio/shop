import { describe, expect, it } from "vitest";
import { api, newWorld } from "./helpers";
import { addCategory, addItem, addProduct, addReceipt, addShop, clock, confirmGroup, inDb, planService } from "./list-helpers";
import { unitPrice as planUnitPrice, medianOf, MAX_EXTRA_STOP_CENTS } from "../src/list/plan";
import { unitPrice as statsUnitPrice } from "../src/list/service";
import { ts } from "../src/db";
import type { Db } from "../src/db";

const clk = clock("2026-10-11T12:00:00Z");
const ago = (d: number) => ts(new Date(clk.t - d * 86400_000));

/** Helpers over one household database, with the fixed clock of the Go tests. */
function env(db: Db) {
  const buy = (shop: number, days: number, product: number, total: number, qty = 1, unit = "pc") =>
    addReceipt(db, shop, ago(days), [{ total, product, qty, unit }]);
  const plan = (o: { extraStopCents?: number; maxStops?: number } = {}) => planService(db, clk).plan(o);
  const item = (text: string, product = 0, qty = 0) => addItem(db, text, product, qty, ts(new Date(clk.t)));
  const find = (p: ReturnType<typeof plan>, id: number) => p.items.find((i) => i.item_id === id)!;
  return { buy, plan, item, find };
}
async function inWorld<T>(fn: (db: Db, e: ReturnType<typeof env>) => T): Promise<T> {
  const w = await newWorld();
  return inDb(w, (db) => fn(db, env(db)));
}

/** shop A (usual) and B: house-brand milk cheaper at B, coffee cheaper at B, bread cheaper at A (Go newTradeOff). */
function tradeOff(db: Db, group: boolean) {
  const e = env(db);
  const a = addShop(db, "Albert Heijn"), b = addShop(db, "Dirk");
  const dairy = addCategory(db, "Zuivel"), dry = addCategory(db, "Voorraad");
  const milkA = addProduct(db, "AH Halfvolle melk", dairy, 1000, "ml"), milkB = addProduct(db, "Dirk Halfvolle melk", dairy, 1000, "ml");
  const coffee = addProduct(db, "Douwe Egberts koffie", dry, 250, "g"), bread = addProduct(db, "Volkoren brood", dry, 800, "g");
  for (const d of [5, 12, 20]) e.buy(a, d, milkA, 150);
  for (const d of [3, 10]) e.buy(b, d, milkB, 90);
  e.buy(a, 5, coffee, 300); e.buy(b, 3, coffee, 250);
  e.buy(a, 5, bread, 100); e.buy(b, 3, bread, 120);
  if (group) confirmGroup(db, [milkA, milkB], "Halfvolle melk");
  return {
    ...e, a, b, milkA, milkB, coffee, bread,
    milkItem: e.item("melk", milkA, 4), coffeeItem: e.item("koffie", coffee, 1), breadItem: e.item("brood", bread, 1),
  };
}

describe("plan arithmetic", () => {
  it("prices per base unit like the stats module (TestUnitPriceMatchesStats)", () => {
    const cases: [number, number, string, number | null, string | null, number, string, boolean][] = [
      [150, 1, "pc", 1000, "ml", 150, "l", true], [90, 1, "pc", 500, "ml", 180, "l", true], [300, 2, "pc", 250, "g", 600, "kg", true],
      [498, 0.83, "kg", null, null, 600, "kg", true], [99, 1, "pc", 6, "pc", 17, "pc", true], [239, 1, "pc", null, null, 239, "pc", false],
      [239, 0, "pc", null, null, 239, "pc", false],
    ];
    for (const [paid, qty, unit, nq, nu, want, base, known] of cases) {
      const g = planUnitPrice(paid, qty, unit, nq, nu);
      expect([g.cents, g.base, g.known]).toEqual([want, base, known]);
      const s = statsUnitPrice(paid, qty, unit, nq, nu);
      expect([s.cents, s.base]).toEqual([want, base]);
    }
  });
  it("takes medians (TestMedian)", () => {
    expect([medianOf([130, 100, 120]), medianOf([100, 101]), medianOf([7])]).toEqual([120, 101, 7]);
  });
});

describe("plan prices", () => {
  it("uses the median of the last 3 purchases after discounts (TestPriceSelection)", async () => {
    await inWorld((db, e) => {
      const a = addShop(db, "Albert Heijn"), b = addShop(db, "Dirk");
      const cat = addCategory(db, "Voorraad");
      const rice = addProduct(db, "Rijst", cat, 1000, "g");
      e.buy(b, 2, addProduct(db, "Other", cat), 100);
      for (const [d, t] of [[50, 400], [40, 440], [30, 480], [20, 520]]) e.buy(a, d, rice, t);
      const [rid, l] = addReceipt(db, a, ago(10), [{ total: 560, product: rice }]);
      addReceipt(db, a, ago(10), []); // an empty receipt is harmless
      db.insert("INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, line_total_cents, parent_line_id) VALUES (?,?,?,?,?,?,?,?,?)", rid, 2, "korting", "korting", "discount", 1, "pc", -120, l);
      // noise that must not count: under review, no shop, deleted shop, zero paid
      addReceipt(db, a, ago(1), [{ total: 1, product: rice }], { status: "needs_review" });
      addReceipt(db, null, ago(1), [{ total: 2, product: rice }]);
      const gone = addShop(db, "Gone");
      addReceipt(db, gone, ago(1), [{ total: 3, product: rice }]);
      db.run("UPDATE shops SET deleted_at = 't' WHERE id = ?", gone);
      addReceipt(db, a, ago(1), [{ total: 0, product: rice }]);
      const it = e.item("rijst", rice, 1);
      const pi = e.find(e.plan(), it);
      expect(pi.prices).toHaveLength(1);
      expect(pi.prices[0]).toMatchObject({ shop_id: a, unit_cents: 480, base_unit: "kg", purchases: 5 });
      expect(pi.prices[0].points.map((p) => p.paid_cents)).toEqual([440, 520, 480]);
      expect([pi.status, pi.pack_size_known, pi.basis, pi.estimate_cents]).toEqual(["only_here", true, "per_kg", 480]);
      expect(pi.confidence).toEqual(["not_enough_data"]);
    });
  });

  it("compares per litre, not per pack (TestPerUnitNotPerPack)", async () => {
    await inWorld((db, e) => {
      const a = addShop(db, "Albert Heijn"), b = addShop(db, "Dirk");
      const cat = addCategory(db, "Zuivel");
      const litre = addProduct(db, "AH Halfvolle melk", cat, 1000, "ml"), half = addProduct(db, "Dirk Halfvolle melk", cat, 500, "ml");
      e.buy(a, 5, litre, 150); e.buy(a, 9, litre, 150); e.buy(a, 10, addProduct(db, "Filler", cat), 100);
      e.buy(b, 3, half, 90); e.buy(b, 6, half, 90);
      confirmGroup(db, [litre, half]);
      const it = e.item("melk", litre, 2);
      const pi = e.find(e.plan(), it);
      expect([pi.base_unit, pi.prices.length]).toEqual(["l", 2]);
      const by = Object.fromEntries(pi.prices.map((p) => [p.shop_id, p.unit_cents]));
      expect([by[a], by[b]]).toEqual([150, 180]);
      expect(pi.prices[0].shop_id).toBe(a);
      expect(pi.confidence).toContain("different_pack");
      expect(pi.estimate_cents).toBe(300);
    });
  });

  it("falls back to pieces when the pack size is unknown (TestPerPieceWhenPackSizeUnknown)", async () => {
    await inWorld((db, e) => {
      const a = addShop(db, "Albert Heijn"), b = addShop(db, "Dirk");
      const cat = addCategory(db, "Overig");
      const x = addProduct(db, "AH Kaarsen", cat), y = addProduct(db, "Dirk Kaarsen", cat);
      e.buy(a, 4, x, 300); e.buy(b, 2, y, 200);
      e.buy(a, 3, addProduct(db, "Pad", cat), 100); e.buy(b, 5, addProduct(db, "Pad2", cat), 100);
      confirmGroup(db, [x, y]);
      e.item("kaarsen", x, 3);
      const p2 = e.plan({ extraStopCents: 0 });
      const it = p2.items[0];
      expect([it.basis, it.base_unit, it.pack_size_known]).toEqual(["per_piece", "pc", false]);
      expect(it.confidence).toContain("different_pack");
      expect(it.explanation).toContain("Pack size unknown");
      expect(p2.summary.per_piece_count).toBe(1);
      expect(p2.basis.pieces_note).not.toBe("");
    });
  });

  it("never mixes base units (TestUnitsAreNotMixed)", async () => {
    await inWorld((db, e) => {
      const a = addShop(db, "Albert Heijn"), b = addShop(db, "Dirk");
      const cat = addCategory(db, "Voorraad");
      const sized = addProduct(db, "Pasta AH", cat, 500, "g"), unsized = addProduct(db, "Pasta Dirk", cat);
      e.buy(a, 4, sized, 120); e.buy(a, 8, sized, 120); e.buy(b, 3, unsized, 80);
      confirmGroup(db, [sized, unsized]);
      const it = e.item("pasta", sized, 1);
      const pi = e.find(e.plan(), it);
      expect([pi.base_unit, pi.prices.length, pi.prices[0].shop_id]).toEqual(["kg", 1, a]);
      expect(pi.confidence).toContain("different_pack");
      expect(pi.explanation).toContain("another unit");
    });
  });

  it("ignores stale prices, sooner for produce (TestStalePrices)", async () => {
    await inWorld((db, e) => {
      const a = addShop(db, "Albert Heijn");
      const veg = addCategory(db, "Groente & fruit"), dry = addCategory(db, "Voorraad");
      e.buy(a, 1, addProduct(db, "Anything", dry), 100);
      const cases: [string, number, number, boolean][] = [["produce 40 days", veg, 40, true], ["produce 25 days", veg, 25, false], ["dry goods 40 days", dry, 40, false], ["dry goods 100 days", dry, 100, true]];
      for (const [name, cat, days, stale] of cases) {
        const p = addProduct(db, name, cat);
        e.buy(a, days, p, 200);
        const it = e.item(name, p, 1);
        const pi = e.find(e.plan(), it);
        if (stale) {
          expect([pi.status, pi.no_price_reason]).toEqual(["no_price", "stale"]);
          expect(pi.last_seen).not.toBeNull();
          expect(pi.explanation).toContain("old");
        } else expect(pi.status, name).not.toBe("no_price");
      }
    });
  });

  it("explains items without a price (TestItemsWithoutPrice, TestEmptyListAndNoReceipts)", async () => {
    await inWorld((db, e) => {
      const empty = e.plan();
      expect([empty.status, empty.usual_shop_id, empty.stores, empty.items]).toEqual(["not_enough_data", null, [], []]);
      const loose = e.item("milk");
      const noReceipts = e.plan();
      expect([noReceipts.items[0].shop_id, noReceipts.items[0].no_price_reason]).toEqual([null, "not_linked"]);

      const a = addShop(db, "Albert Heijn");
      const cat = addCategory(db, "Voorraad");
      e.buy(a, 1, addProduct(db, "Anything", cat), 100);
      const never = addProduct(db, "Never bought", cat);
      const neverItem = e.item("never", never, 1);
      const p = e.plan();
      const f = e.find(p, loose);
      expect([f.status, f.no_price_reason, f.unit_cents, f.estimate_cents]).toEqual(["no_price", "not_linked", null, null]);
      expect(e.find(p, neverItem).no_price_reason).toBe("never_bought");
      expect(p.summary).toMatchObject({ no_price_count: 2, item_count: 2, priced_count: 0, saving_cents: 0, confidence: "none" });
      expect(p.status).toBe("not_enough_data");
      expect(p.stores).toHaveLength(1);
      expect(p.stores[0]).toMatchObject({ item_count: 2, unpriced_count: 2, estimate_cents: 0 });
    });
  });
});

describe("plan splits", () => {
  it("splits when the extra stop pays (TestPlanSplitsWhenWorthTheExtraStop)", async () => {
    await inWorld((db) => {
      const x = tradeOff(db, true);
      const p = x.plan();
      expect([p.status, p.usual_shop_id]).toEqual(["split", x.a]);
      expect(p.summary).toMatchObject({ gross_saving_cents: 290, saving_cents: 40, extra_stops: 1, extra_stop_cents: 250, extra_stop_total_cents: 250, one_shop_fine: false });
      expect(p.summary).toMatchObject({ compared_count: 3, priced_count: 3, no_price_count: 0, coverage: 1, baseline_cents: 1000, plan_cents: 710, confidence: "medium" });
      const milk = x.find(p, x.milkItem), coffee = x.find(p, x.coffeeItem), bread = x.find(p, x.breadItem);
      expect(milk).toMatchObject({ shop_id: x.b, saving_cents: 240, estimate_cents: 360, unit_cents: 90 });
      expect(coffee).toMatchObject({ shop_id: x.b, saving_cents: 50, estimate_cents: 250, unit_cents: 1000 });
      expect(bread).toMatchObject({ shop_id: x.a, saving_cents: 0, estimate_cents: 100, status: "compared" });
      expect(milk.other_prices).toEqual([{ shop_id: x.a, unit_cents: 150 }]);
      expect(milk.product_group_id).not.toBeNull();
      expect(p.stores).toHaveLength(2);
      expect(p.stores[0]).toMatchObject({ is_usual: true, shop_id: x.a, item_count: 1, estimate_cents: 100 });
      expect(p.stores[1]).toMatchObject({ shop_id: x.b, item_count: 2, estimate_cents: 610 });
      for (const t of ["Cheaper at Dirk", "€0.90 per l", "€1.50 per l"]) expect(milk.explanation).toContain(t);
      expect(p.computed_at).toBe("2026-10-11T12:00:00Z");
    });
  });

  it("keeps one shop when the stop costs more than it saves (TestPlanSingleShop...)", async () => {
    await inWorld((db) => {
      const x = tradeOff(db, true);
      for (const [extra, split, net] of [[0, true, 290], [250, true, 40], [289, true, 1], [290, false, 0], [400, false, 0]] as const) {
        const p = x.plan({ extraStopCents: extra });
        expect(p.status === "split", `extra ${extra}`).toBe(split);
        expect(p.summary.saving_cents).toBe(net);
        if (!split) {
          expect(p.summary).toMatchObject({ one_shop_fine: true, split_saving_cents: 290, gross_saving_cents: 0, extra_stops: 0 });
          for (const it of p.items) expect([it.shop_id, it.saving_cents]).toEqual([x.a, 0]);
          expect(p.stores).toHaveLength(1);
        }
      }
      const p = x.plan({ extraStopCents: 0, maxStops: 1 });
      expect([p.status, p.summary.saving_cents]).toEqual(["one_shop_fine", 0]);
    });
  });

  it("stores settings and validates them (TestSettingsDriveThePlan)", async () => {
    await inWorld((db) => {
      const x = tradeOff(db, true);
      const s = planService(db, clk);
      expect(s.settings()).toEqual({ extra_stop_cents: 250, max_stops: 2 });
      expect(s.updateSettings(1000, null)).toEqual({ extra_stop_cents: 1000, max_stops: 2 });
      const p = x.plan();
      expect([p.status, p.summary.extra_stop_cents]).toEqual(["one_shop_fine", 1000]);
      expect(x.plan({ extraStopCents: 0 }).status).toBe("split"); // a what-if does not change the stored value
      expect(s.settings().extra_stop_cents).toBe(1000);
      for (const [e, m] of [[-1, null], [MAX_EXTRA_STOP_CENTS + 1, null], [null, 0], [null, 4]] as const) expect(() => s.updateSettings(e, m)).toThrow();
      expect(() => x.plan({ extraStopCents: -5 })).toThrow();
    });
  });

  it("does not compare unconfirmed house brands and asks instead (TestUnconfirmedHouseBrandsAreNotCompared)", async () => {
    await inWorld((db) => {
      const x = tradeOff(db, false);
      const p = x.plan();
      const milk = x.find(p, x.milkItem);
      expect([milk.status, milk.prices.length, milk.saving_cents]).toEqual(["only_here", 1, 0]);
      expect(milk.pair_confirmation).toMatchObject({ product_a: x.milkA, product_b: x.milkB, shop_a: "Albert Heijn", shop_b: "Dirk" });
      expect(milk.confidence).toContain("not_enough_data");
      expect([p.summary.compared_count, p.status, p.summary.split_saving_cents]).toEqual([2, "one_shop_fine", 50]);
      confirmGroup(db, [x.milkA, x.milkB]);
      const after = x.plan();
      expect(after.status).toBe("split");
      expect(x.find(after, x.milkItem)).toMatchObject({ pair_confirmation: null, status: "compared" });
    });
  });

  it("counts savings only where both shops have prices (TestSavingsOnlyWhereBothShopsHavePrices)", async () => {
    await inWorld((db) => {
      const x = tradeOff(db, true);
      const dry = addCategory(db, "Overig");
      const onlyB = addProduct(db, "Only at Dirk", dry, 500, "g"), onlyA = addProduct(db, "Only at AH", dry, 500, "g");
      x.buy(x.b, 2, onlyB, 10);
      x.buy(x.a, 2, onlyA, 500);
      const itB = x.item("only b", onlyB, 1), itA = x.item("only a", onlyA, 1);
      const p = x.plan();
      const b = x.find(p, itB);
      expect(b).toMatchObject({ status: "only_elsewhere", shop_id: x.a, unit_cents: null, estimate_cents: null, saving_cents: 0 });
      expect(b.other_prices.map((o) => o.shop_id)).toEqual([x.b]);
      expect(x.find(p, itA)).toMatchObject({ status: "only_here", saving_cents: 0, shop_id: x.a });
      expect(p.summary).toMatchObject({ gross_saving_cents: 290, saving_cents: 40, compared_count: 3, item_count: 5, priced_count: 5, coverage: 0.6 });
      expect(p.stores[0].unpriced_count).toBe(1);
    });
  });

  it("needs two comparable items to say anything (TestNotEnoughDataToCompare)", async () => {
    await inWorld((db, e) => {
      const a = addShop(db, "Albert Heijn"), b = addShop(db, "Dirk");
      const cat = addCategory(db, "Voorraad");
      const one = addProduct(db, "Koffie", cat, 250, "g");
      e.buy(a, 4, one, 900); e.buy(b, 3, one, 100); e.buy(a, 5, addProduct(db, "Other", cat), 100);
      const it = e.item("koffie", one, 1);
      let p = e.plan({ extraStopCents: 0 });
      expect([p.status, p.summary.saving_cents, p.summary.confidence, p.summary.compared_count]).toEqual(["not_enough_data", 0, "none", 1]);
      expect(e.find(p, it).shop_id).toBe(a);
      const two = addProduct(db, "Thee", cat, 100, "g");
      e.buy(a, 4, two, 500); e.buy(b, 3, two, 100);
      e.item("thee", two, 1);
      p = e.plan({ extraStopCents: 0 });
      expect([p.status, p.summary.confidence]).toEqual(["split", "low"]);
    });
  });

  it("weighs three shops against max_stops (TestMaxStopsAndThreeShops)", async () => {
    await inWorld((db, e) => {
      const a = addShop(db, "Albert Heijn"), b = addShop(db, "Dirk"), c = addShop(db, "Lidl");
      const cat = addCategory(db, "Voorraad");
      for (let i = 0; i < 3; i++) e.buy(a, 2 + i, addProduct(db, "filler", cat), 100);
      const mk = (name: string, pa: number, pb: number, pc: number) => {
        const p = addProduct(db, name, cat, 1000, "g");
        e.buy(a, 6, p, pa); e.buy(b, 7, p, pb); e.buy(c, 8, p, pc);
        e.item(name, p, 1);
      };
      mk("rice", 1000, 700, 1000); mk("pasta", 1000, 1000, 600); mk("flour", 1000, 1000, 1000);
      let p = e.plan({ extraStopCents: 350, maxStops: 3 });
      expect([p.status, p.summary.saving_cents, p.summary.extra_stops, p.stores.length, p.stores[1].shop_id]).toEqual(["split", 50, 1, 2, c]);
      p = e.plan({ extraStopCents: 100, maxStops: 3 });
      expect([p.status, p.summary.saving_cents, p.summary.extra_stops, p.stores.length]).toEqual(["split", 500, 2, 3]);
      p = e.plan({ extraStopCents: 100, maxStops: 2 });
      expect([p.summary.saving_cents, p.summary.extra_stops, p.stores[1].shop_id]).toEqual([300, 1, c]);
    });
  });

  it("keeps tied prices at the usual shop (TestTiedPricesStayAtTheUsualShop)", async () => {
    await inWorld((db) => {
      const x = tradeOff(db, true);
      db.run("UPDATE receipt_lines SET line_total_cents = 300 WHERE product_id = ? AND receipt_id IN (SELECT id FROM receipts WHERE shop_id = ?)", x.coffee, x.b);
      const p = x.plan({ extraStopCents: 0 });
      expect(x.find(p, x.coffeeItem)).toMatchObject({ shop_id: x.a, saving_cents: 0, status: "compared" });
      expect(p.summary.gross_saving_cents).toBe(240);
    });
  });

  it("plans only open, live items (TestCheckedAndTemplateItemsAreNotPlanned)", async () => {
    await inWorld((db) => {
      const x = tradeOff(db, true);
      db.run("UPDATE shopping_list_items SET checked_at = 't' WHERE id = ?", x.breadItem);
      const tpl = db.insert("INSERT INTO shopping_list_groups (name, kind, created_at, updated_at) VALUES ('tpl', 'template', 't', 't')");
      db.insert("INSERT INTO shopping_list_items (product_id, text, group_id, created_at, updated_at) VALUES (?, 'tpl item', ?, 't', 't')", x.bread, tpl);
      const arch = db.insert("INSERT INTO shopping_list_groups (name, kind, archived_at, created_at, updated_at) VALUES ('old', 'checklist', 't', 't', 't')");
      db.insert("INSERT INTO shopping_list_items (product_id, text, group_id, created_at, updated_at) VALUES (?, 'archived item', ?, 't', 't')", x.bread, arch);
      const live = db.insert("INSERT INTO shopping_list_groups (name, kind, created_at, updated_at) VALUES ('bbq', 'checklist', 't', 't')");
      const inGroup = db.insert("INSERT INTO shopping_list_items (product_id, text, group_id, created_at, updated_at) VALUES (?, 'in bbq', ?, 't', 't')", x.coffee, live);
      const p = x.plan();
      expect(p.items).toHaveLength(3);
      expect(x.find(p, inGroup).group_id).toBe(live);
    });
  });
});

describe("plan over HTTP (Go TestListPlanOverHTTP)", () => {
  it("serves the plan, what-if options and settings", async () => {
    const w = await newWorld();
    const call = api(w);
    await inDb(w, (db) => {
      // recent enough for the real clock the route uses
      const a = addShop(db, "AH"), b = addShop(db, "Dirk");
      const dairy = addCategory(db, "Zuivel");
      const m1 = addProduct(db, "AH melk", dairy, 1000, "ml"), m2 = addProduct(db, "Dirk melk", dairy, 1000, "ml");
      const c = addProduct(db, "koffie", dairy, 250, "g");
      const at = (d: number) => ts(new Date(Date.now() - d * 86400_000));
      addReceipt(db, a, at(3), [{ total: 150, product: m1 }, { total: 300, product: c }]);
      addReceipt(db, b, at(2), [{ total: 90, product: m2 }, { total: 250, product: c }]);
      addReceipt(db, a, at(5), [{ total: 150, product: m1 }]); // AH has the most receipts: the usual shop
      confirmGroup(db, [m1, m2]);
      addItem(db, "melk", m1, 2);
      addItem(db, "koffie", c, 1);
    });
    const r = await call("GET", "/v1/list/plan?extra_stop_cents=0");
    expect(r.status).toBe(200);
    const p: any = await r.json();
    expect(p.status).toBe("split");
    expect(p.summary.extra_stop_cents).toBe(0);
    expect(p.stores).toHaveLength(2);
    expect(Object.keys(p.items[0]).sort()).toEqual(
      ["basis", "base_unit", "confidence", "estimate_cents", "explanation", "group_id", "item_id", "last_seen", "last_seen_shop_id", "other_prices", "pack_size_known", "pair_confirmation", "prices", "product_group_id", "product_id", "qty", "saving_cents", "shop_id", "status", "text", "unit_cents"].sort(),
    );
    for (const q of ["extra_stop_cents=-1", "extra_stop_cents=2001", "extra_stop_cents=x", "max_stops=0", "max_stops=4"]) expect((await call("GET", `/v1/list/plan?${q}`)).status, q).toBe(400);
    expect(await (await call("GET", "/v1/list/plan/settings")).json()).toEqual({ extra_stop_cents: 250, max_stops: 2 });
    const upd = await call("PATCH", "/v1/list/plan/settings", { extra_stop_cents: 500 });
    expect(await upd.json()).toEqual({ extra_stop_cents: 500, max_stops: 2 });
    expect((await call("PATCH", "/v1/list/plan/settings", { max_stops: 9 })).status).toBe(400);
    expect((await call("PATCH", "/v1/list/plan/settings", { bogus: 1 })).status).toBe(400);
    expect(((await (await call("GET", "/v1/list/plan")).json()) as any).summary.extra_stop_cents).toBe(500);
  });
});
