import { describe, expect, it } from "vitest";
import { api, newWorld } from "./helpers";
import { inDb, receipt, statsFixture } from "./stats-seed";
import { frequentItems, Grouper, unitPrice } from "../src/stats/stats";
import { civilOf, isoWeek, midnight, parseDateOnly } from "../src/stats/tz";

interface Bucket { key: string; label: string; cents: number; receipts: number; qty?: number; unit?: string; split?: { key: string; label: string; cents: number }[] }
interface SpendRes { total_cents: number; receipts: number; group_by: string; buckets: Bucket[] }
interface Point { unit_cents: number; base_unit: string; paid_cents: number }

async function fixture() {
  const w = await newWorld();
  const f = await inDb(w, statsFixture);
  const call = api(w);
  const get = async <T>(path: string): Promise<T> => {
    const r = await call("GET", path);
    expect(r.status, path + " " + (await r.clone().text())).toBe(200);
    return (await r.json()) as T;
  };
  return { w, f, call, get };
}

const byKey = (s: SpendRes) => {
  let sum = 0;
  const m: Record<string, number> = {};
  for (const b of s.buckets) { m[b.key] = b.cents; sum += b.cents; }
  expect(sum, `${s.group_by}: buckets sum to total`).toBe(s.total_cents);
  return m;
};

describe("spend", () => {
  it("groups by month, shop, category, week and day", async () => {
    const { f, get, call } = await fixture();
    const month = await get<SpendRes>("/v1/stats/spend?from=2026-09-01&to=2026-10-31&group_by=month");
    const m = byKey(month);
    expect([month.total_cents, month.receipts, m["2026-09"], m["2026-10"]]).toEqual([725, 4, 586, 139]);

    const shop = await get<SpendRes>("/v1/stats/spend?from=2026-09-01&to=2026-10-31&group_by=shop");
    const sm = byKey(shop);
    expect([sm[String(f.ah)], sm[String(f.lidl)], shop.buckets[0].label]).toEqual([606, 119, "AH"]);

    const cat = await get<SpendRes>("/v1/stats/spend?from=2026-09-01&to=2026-10-31&group_by=category");
    const cm = byKey(cat);
    expect([cm[String(f.dairy)], cm["none"]]).toEqual([526, 199]);

    const week = await get<SpendRes>("/v1/stats/spend?from=2026-09-01&to=2026-09-30&group_by=week");
    expect(week.buckets.length).toBe(5); // W36..W40 including empty weeks
    byKey(week);

    const day = await get<SpendRes>(`/v1/stats/spend?from=2026-09-01&to=2026-09-30&group_by=day&shop_id=${f.lidl}`);
    const dm = byKey(day);
    expect([day.buckets.length, dm["2026-09-20"], day.total_cents]).toEqual([30, 119, 119]);

    expect((await call("GET", "/v1/stats/spend?group_by=year")).status).toBe(400);
    expect((await call("GET", "/v1/stats/spend?from=2026-10-01&to=2026-09-01")).status).toBe(400);
    expect((await call("GET", "/v1/stats/spend?from=nope")).status).toBe(400);
    expect((await call("GET", "/v1/stats/spend?shop_id=x")).status).toBe(400);
    // The default range (last 30 days) is valid.
    expect((await call("GET", "/v1/stats/spend")).status).toBe(200);
  });

  it("splits time buckets and groups by product", async () => {
    const { f, get, call } = await fixture();
    const q = (s: string) => get<SpendRes>("/v1/stats/spend?from=2026-09-01&to=2026-10-31&" + s);
    const parts = (b: Bucket) => {
      let sum = 0;
      const m: Record<string, number> = {};
      for (const p of b.split!) { m[p.key] = p.cents; sum += p.cents; }
      expect(sum, `bucket ${b.key}`).toBe(b.cents);
      return m;
    };
    const cat = await q("group_by=month&split_by=category");
    const sep = parts(cat.buckets[0]);
    expect([cat.buckets[0].key, sep[String(f.dairy)], sep["none"]]).toEqual(["2026-09", 387, 199]);
    expect(parts(cat.buckets[1])[String(f.dairy)]).toBe(139);
    const shop = await q("group_by=month&split_by=shop");
    const ss = parts(shop.buckets[0]);
    expect([ss[String(f.ah)], ss[String(f.lidl)]]).toEqual([467, 119]);

    const prod = await q("group_by=product");
    expect(prod.buckets.length).toBe(2);
    expect(prod.buckets[0]).toMatchObject({ label: "Halfvolle melk", cents: 526, qty: 4, unit: "pc" });
    expect(prod.buckets[1]).toMatchObject({ label: "Bananen", qty: 1, unit: "kg", cents: 199 });
    const only = await q(`group_by=product&category_id=${f.dairy}`);
    expect(only.buckets.map((b) => b.label)).toEqual(["Halfvolle melk"]);

    for (const bad of ["group_by=shop&split_by=category", "group_by=month&split_by=product", "group_by=month&category_id=1"])
      expect((await call("GET", "/v1/stats/spend?" + bad)).status, bad).toBe(400);
  });

  it("keeps equal-spend buckets in name order, ignoring case", () => {
    const g = new Grouper();
    g.add("3", "zebra", 500, 1); g.add("1", "Banana", 500, 2); g.add("2", "apple", 500, 3); g.add("9", "Big", 900, 4);
    expect(g.buckets(true).map((b) => b.label)).toEqual(["Big", "apple", "Banana", "zebra"]);
  });

  it("counts receipts without a shop as Unassigned and needs_review as spent", async () => {
    const w = await newWorld();
    await inDb(w, (db) => {
      receipt(db, null, "2026-09-05T10:00:00Z", 500, [{ raw: "X", total: 500 }], "needs_review");
      receipt(db, null, "2026-09-06T10:00:00Z", 900, [{ raw: "Y", total: 900 }], "failed"); // not counted
    });
    const res = (await (await api(w)("GET", "/v1/stats/spend?from=2026-09-01&to=2026-09-30&group_by=shop")).json()) as SpendRes;
    expect(res.buckets).toMatchObject([{ key: "none", label: "Unassigned", cents: 500, receipts: 1 }]);
  });
});

describe("prices", () => {
  it("returns history, comparison and changes", async () => {
    const { f, get, call } = await fixture();
    const pts = await get<Point[]>(`/v1/stats/products/${f.milk}/prices`);
    expect(pts.map((p) => p.unit_cents)).toEqual([86, 93, 79, 93]); // cents per litre; r4 is 1,49 - 0,10 bonus
    expect(pts.every((p) => p.base_unit === "l")).toBe(true);
    expect(pts[3].paid_cents).toBe(139);
    expect((await get<Point[]>(`/v1/stats/products/${f.milk}/prices?shop_id=${f.ah}`)).length).toBe(3);
    const ban = await get<Point[]>(`/v1/stats/products/${f.bananas}/prices`);
    expect(ban).toMatchObject([{ unit_cents: 199, base_unit: "kg" }]);

    const cmp = await get<any[]>(`/v1/stats/products/${f.milk}/compare`);
    expect(cmp.length).toBe(2);
    expect(cmp[0]).toMatchObject({ shop_name: "Lidl", cheapest: true, latest_unit_cents: 79 });
    expect(cmp[1]).toMatchObject({ latest_unit_cents: 93, min_unit_cents: 86, max_unit_cents: 93, purchases: 3, cheapest: false });
    expect((await call("GET", "/v1/stats/products/999/compare")).status).toBe(404);
    expect((await call("GET", "/v1/stats/products/999/prices")).status).toBe(404);

    const changes = await get<any[]>("/v1/stats/price-changes?since=2026-09-01&min_pct=5");
    expect(changes).toMatchObject([{ shop_name: "AH", old_unit_cents: 86, new_unit_cents: 93, pct: 8.1 }]);
    expect(await get<any[]>("/v1/stats/price-changes?since=2026-09-01&min_pct=10")).toEqual([]);
    expect((await call("GET", "/v1/stats/price-changes?min_pct=-1")).status).toBe(400);
  });

  it("normalises unit prices", () => {
    const cases: [number, number, string, number | null, string | null, number, string][] = [
      [179, 0.512, "kg", null, null, 350, "kg"],
      [129, 1, "pc", 1500, "ml", 86, "l"],
      [249, 1, "pc", 400, "g", 623, "kg"],
      [178, 2, "pc", 500, "g", 178, "kg"],
      [300, 1, "pc", 6, "pc", 50, "pc"],
      [89, 1, "pc", null, null, 89, "pc"],
    ];
    for (const [paid, qty, unit, nq, nu, want, base] of cases) expect(unitPrice(paid, qty, unit, nq, nu)).toEqual([want, base]);
  });
});

describe("frequent items", () => {
  it("finds products bought often and when they are due", async () => {
    const { w, get } = await fixture();
    // Milk: 4 purchases, gaps 14/5/11 days, median 11.
    const at = (s: string) => Date.parse(s);
    const run = (now: number) => inDb(w, (db) => frequentItems(db, 365, 3, now));
    const notYet = await run(at("2026-10-05T00:00:00Z"));
    expect(notYet).toMatchObject([{ product_name: "Halfvolle melk", purchases: 4, median_interval_days: 11, due: false }]);
    const due = await run(at("2026-10-20T00:00:00Z"));
    expect(due.length === 1 && due[0].due).toBe(true);
    // Over HTTP the contract holds (receipts are older than "now" only when the lookback is long).
    expect((await get<any[]>("/v1/stats/frequent-items?lookback_days=730&min_count=3")).length).toBe(1);
  });

  it("validates its parameters", async () => {
    const { call } = await fixture();
    for (const q of ["lookback_days=0", "lookback_days=731", "min_count=1", "min_count=x"])
      expect((await call("GET", "/v1/stats/frequent-items?" + q)).status, q).toBe(400);
  });
});

describe("time zone helpers", () => {
  it("handles local midnight, ISO weeks and date parsing", () => {
    const tz = "Europe/Amsterdam";
    expect(new Date(midnight({ y: 2026, m: 9, d: 1 }, tz)).toISOString()).toBe("2026-08-31T22:00:00.000Z"); // CEST
    expect(new Date(midnight({ y: 2026, m: 1, d: 1 }, tz)).toISOString()).toBe("2025-12-31T23:00:00.000Z"); // CET
    expect(civilOf(Date.parse("2026-08-31T22:30:00Z"), tz)).toEqual({ y: 2026, m: 9, d: 1 });
    expect(isoWeek({ y: 2026, m: 9, d: 1 })).toEqual([2026, 36]);
    expect(isoWeek({ y: 2027, m: 1, d: 1 })).toEqual([2026, 53]);
    expect(parseDateOnly("2026-02-30")).toBeNull();
    expect(parseDateOnly("2026-9-1")).toBeNull();
  });
});
