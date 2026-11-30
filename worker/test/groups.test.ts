import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { api, env, newWorld, type World } from "./helpers";
import type { Household } from "../src/household";
import type { Group, Result, Suggestion } from "../src/groups/service";

type Db = Household["db"];
async function inDb<T>(w: World, fn: (db: Db) => T): Promise<T> {
  const stub = env.HOUSEHOLD.get(env.HOUSEHOLD.idFromName("h:" + w.householdId));
  return runInDurableObject(stub, (h: Household) => fn(h.db));
}

const daysAgo = (d: number) => new Date(Date.now() - d * 86400_000).toISOString().replace(/\.\d{3}Z$/, "Z");

interface Fixture {
  w: World; call: ReturnType<typeof api>;
  shop(name: string): Promise<number>;
  category(name: string): Promise<number>;
  product(name: string, cat: number, size?: number, unit?: string): Promise<number>;
  buy(shop: number, days: number, product: number, cents: number): Promise<void>;
  dump(): Promise<string>;
  groupOf(product: number): Promise<number | null>;
}

async function fixture(label?: string): Promise<Fixture> {
  const w = await newWorld(label), call = api(w);
  let n = 0;
  return {
    w, call,
    shop: (name) => inDb(w, (db) => db.insert("INSERT INTO shops (name, created_at, updated_at) VALUES (?, 't', 't')", name)),
    category: (name) => inDb(w, (db) => db.insert("INSERT INTO categories (name, sort) VALUES (?, 500)", name)),
    product: (name, cat, size = 0, unit = "") =>
      inDb(w, (db) =>
        db.insert("INSERT INTO products (name, category_id, net_quantity, net_unit, created_at, updated_at) VALUES (?, ?, ?, ?, 't', 't')",
          name, cat || null, size > 0 ? size : null, size > 0 ? unit : null)),
    buy: (shop, days, product, cents) =>
      inDb(w, (db) => {
        n++;
        const r = db.insert(
          "INSERT INTO receipts (shop_id, purchased_at, image_path, image_sha256, status, confirmed_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'ok', 't', 't', 't')",
          shop, daysAgo(days), "p" + n, "s" + n);
        db.run("INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, line_total_cents, product_id) VALUES (?, ?, 'x', 'x', 'item', 1, 'pc', ?, ?)", r, n, cents, product);
      }),
    dump: () =>
      inDb(w, (db) =>
        JSON.stringify([
          db.all("SELECT id, name, category_id, base_unit, created_at, updated_at FROM product_groups ORDER BY id"),
          db.all("SELECT id, group_id FROM products ORDER BY id"),
          db.all("SELECT a_id, b_id FROM product_group_denied ORDER BY a_id, b_id"),
        ])),
    groupOf: (p) => inDb(w, (db) => db.one<{ group_id: number | null }>("SELECT group_id FROM products WHERE id = ?", p)!.group_id),
  };
}

interface Milks { f: Fixture; a: number; b: number; c: number; pa: number; pb: number; pc: number; pd: number }

async function newMilks(label?: string): Promise<Milks> {
  const f = await fixture(label);
  const [a, b, c] = [await f.shop("Albert Heijn"), await f.shop("Dirk"), await f.shop("Lidl")];
  const dairy = await f.category("Zuivel");
  const pa = await f.product("AH Halfvolle melk", dairy, 1000, "ml");
  const pb = await f.product("Dirk Halfvolle melk", dairy, 1000, "ml");
  const pc = await f.product("Lidl Halfvolle melk", dairy, 1000, "ml");
  const pd = await f.product("Bak olie", await f.category("Voorraad"), 1000, "ml");
  await f.buy(a, 5, pa, 150); await f.buy(b, 4, pb, 100); await f.buy(c, 3, pc, 90); await f.buy(a, 2, pd, 300);
  return { f, a, b, c, pa, pb, pc, pd };
}

const post = async <T = Result>(f: Fixture, path: string, body?: unknown) => {
  const r = await f.call("POST", path, body ?? {});
  return { status: r.status, json: (await r.json()) as T & { detail?: string } };
};
const ids = (g: Group) => g.members.map((m) => m.product_id);

describe("product groups", () => {
  it("confirm creates a group spanning two shops, then joins a third", async () => {
    const m = await newMilks(), f = m.f;
    const { status, json: res } = await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb] });
    expect(status).toBe(200);
    const g = res.group!;
    expect(res.op_id).toBeGreaterThan(0);
    expect(g).toMatchObject({ name: "AH Halfvolle melk", base_unit: "l", shop_count: 2 });
    expect(g.category_id).not.toBeNull();
    expect(g.members.length).toBe(2);
    for (const mem of g.members) {
      expect(mem.shops.length).toBe(1);
      expect(mem.purchases).toBe(1);
      expect(mem.last_bought_at).not.toBeNull();
      expect(mem.pack_size_known).toBe(true);
    }
    expect([await f.groupOf(m.pa), await f.groupOf(m.pb), await f.groupOf(m.pc)]).toEqual([g.id, g.id, null]);

    const res2 = (await post(f, "/v1/product-groups", { product_ids: [m.pc, m.pa], name: "Melk" })).json;
    expect(res2.group).toMatchObject({ id: g.id, name: "Melk", shop_count: 3 });
    expect(res2.group!.members.length).toBe(3);
    expect(((await (await f.call("GET", "/v1/product-groups")).json()) as Group[]).length).toBe(1);

    for (const bad of [[m.pa], [m.pa, m.pa], [m.pa, 9999], []]) {
      expect((await post(f, "/v1/product-groups/confirm", { product_ids: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb], name: "x".repeat(101) })).status).toBe(400);
    expect((await post(f, "/v1/product-groups/confirm", { product_ids: "nope" })).status).toBe(400);
  });

  it("undoes a confirm exactly, once", async () => {
    const m = await newMilks(), f = m.f;
    const before = await f.dump();
    const res = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb] })).json;
    expect(await f.dump()).not.toBe(before);
    expect((await post(f, `/v1/product-group-ops/${res.op_id}/undo`)).status).toBe(200);
    expect(await f.dump()).toBe(before);
    expect((await post(f, `/v1/product-group-ops/${res.op_id}/undo`)).status).toBe(409);
    expect((await post(f, "/v1/product-group-ops/9999/undo")).status).toBe(404);
  });

  it("refuses to undo after the window", async () => {
    const m = await newMilks(), f = m.f;
    const res = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb] })).json;
    await inDb(f.w, (db) => db.run("UPDATE product_group_ops SET created_at = ? WHERE id = ?", daysAgo(31), res.op_id));
    const r = await post(f, `/v1/product-group-ops/${res.op_id}/undo`);
    expect(r.status).toBe(409);
    expect(r.json.detail).toContain("too old");
  });

  it("confirm across two groups merges them and undoes", async () => {
    const m = await newMilks(), f = m.f;
    const g1 = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb], name: "AH+Dirk" })).json;
    const g2 = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pc, m.pd], name: "Lidl+Olie" })).json;
    const before = await f.dump();
    const res = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pb, m.pc] })).json;
    expect(res.group!.id).toBe(g1.group!.id);
    expect(res.group!.members.length).toBe(4);
    expect(res.dissolved_group_ids).toEqual([g2.group!.id]);
    expect((await f.call("GET", `/v1/product-groups/${g2.group!.id}`)).status).toBe(404);
    await post(f, `/v1/product-group-ops/${res.op_id}/undo`);
    expect(await f.dump()).toBe(before);
  });

  it("merges groups and undoes", async () => {
    const m = await newMilks(), f = m.f;
    const g1 = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb], name: "One" })).json.group!;
    const g2 = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pc, m.pd], name: "Two" })).json.group!;
    const before = await f.dump();
    const res = (await post(f, `/v1/product-groups/${g2.id}/merge`, { into_group_id: g1.id })).json;
    expect(res.group).toMatchObject({ id: g1.id, name: "One" });
    expect(res.group!.members.length).toBe(4);
    expect((await f.call("GET", `/v1/product-groups/${g2.id}`)).status).toBe(404);
    expect((await post(f, `/v1/product-groups/${g1.id}/merge`, { into_group_id: g1.id })).status).toBe(400);
    expect((await post(f, `/v1/product-groups/999/merge`, { into_group_id: g1.id })).status).toBe(404);
    await post(f, `/v1/product-group-ops/${res.op_id}/undo`);
    expect(await f.dump()).toBe(before);
  });

  it("splits and undoes", async () => {
    const m = await newMilks(), f = m.f;
    const g = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb, m.pc], name: "Melk" })).json.group!;
    const before = await f.dump();
    const undo = async (r: Result) => { await post(f, `/v1/product-group-ops/${r.op_id}/undo`); expect(await f.dump()).toBe(before); };

    // one product leaves: the group keeps the other two
    let res = (await post(f, `/v1/product-groups/${g.id}/split`, { product_ids: [m.pc] })).json;
    expect(res.group!.members.length).toBe(2);
    expect(await f.groupOf(m.pc)).toBeNull();
    expect(res.dissolved_group_ids).toEqual([]);
    await undo(res);

    // two leave: the group would have one member, so it is dissolved
    res = (await post(f, `/v1/product-groups/${g.id}/split`, { product_ids: [m.pa, m.pb] })).json;
    expect(res.group).toBeNull();
    expect(res.dissolved_group_ids).toEqual([g.id]);
    expect([await f.groupOf(m.pa), await f.groupOf(m.pb), await f.groupOf(m.pc)]).toEqual([null, null, null]);
    await undo(res);

    // keep_together: the two that leave form a group of their own
    res = (await post(f, `/v1/product-groups/${g.id}/split`, { product_ids: [m.pa, m.pb], keep_together: true, name: "AH and Dirk" })).json;
    expect(res.group).toMatchObject({ name: "AH and Dirk" });
    expect(res.group!.members.length).toBe(2);
    expect(res.group!.id).not.toBe(g.id);
    expect((await f.call("GET", `/v1/product-groups/${g.id}`)).status).toBe(404);
    await undo(res);

    expect((await post(f, `/v1/product-groups/${g.id}/split`, { product_ids: [m.pd] })).status).toBe(400);
    expect((await post(f, `/v1/product-groups/${g.id}/split`, { product_ids: [] })).status).toBe(400);
  });

  it("deletes a group, keeping its products, and undoes", async () => {
    const m = await newMilks(), f = m.f;
    const g = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb] })).json.group!;
    const before = await f.dump();
    const del = await f.call("DELETE", `/v1/product-groups/${g.id}`);
    const res = (await del.json()) as Result;
    expect(del.status).toBe(200);
    expect(res.group).toBeNull();
    expect(res.dissolved_group_ids).toEqual([g.id]);
    expect([await f.groupOf(m.pa), await f.groupOf(m.pb)]).toEqual([null, null]);
    expect(await inDb(f.w, (db) => db.one<{ n: number }>("SELECT COUNT(*) AS n FROM products")!.n)).toBe(4);
    await post(f, `/v1/product-group-ops/${res.op_id}/undo`);
    expect(await f.dump()).toBe(before);
    expect((await f.call("DELETE", "/v1/product-groups/999")).status).toBe(404);
  });

  it("renames, gets and validates ids", async () => {
    const m = await newMilks(), f = m.f;
    const g = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb] })).json.group!;
    const r = await f.call("PATCH", `/v1/product-groups/${g.id}`, { name: "  Halfvolle melk  " });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Group).name).toBe("Halfvolle melk");
    expect((await f.call("PATCH", `/v1/product-groups/${g.id}`, { name: " " })).status).toBe(400);
    expect((await f.call("PATCH", "/v1/product-groups/999", { name: "x" })).status).toBe(404);
    expect((await f.call("GET", `/v1/product-groups/${g.id}`)).status).toBe(200);
    expect((await f.call("GET", "/v1/product-groups/999")).status).toBe(404);
    expect((await f.call("GET", "/v1/product-groups/abc")).status).toBe(400);
  });

  it("keeps the group when a product is merged away in the catalogue", async () => {
    const m = await newMilks(), f = m.f;
    const dup = await f.product("AH Halfvolle melk 1L", await f.category("Dubbel"), 1000, "ml");
    const g = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb] })).json.group!;
    await inDb(f.w, (db) => db.run("UPDATE products SET deleted_at = 't', merged_into_id = ? WHERE id = ?", dup, m.pa));
    const got = (await (await f.call("GET", `/v1/product-groups/${g.id}`)).json()) as Group;
    expect(ids(got).sort()).toEqual([m.pb, dup].sort());
    // and a split takes the survivor out for real
    expect((await post(f, `/v1/product-groups/${g.id}/split`, { product_ids: [dup] })).status).toBe(200);
    expect(await f.groupOf(m.pa)).toBeNull();
  });
});

describe("product group suggestions", () => {
  const suggestions = async (f: Fixture, q = "") => (await (await f.call("GET", "/v1/product-groups/suggestions" + q)).json()) as Suggestion[];

  it("are never applied automatically", async () => {
    const m = await newMilks(), f = m.f;
    const sg = await suggestions(f);
    // three house-brand milks at three shops: three pairs, nothing about the oil
    expect(sg.length).toBe(3);
    for (const s of sg) {
      expect(s.score).toBeGreaterThanOrEqual(0.8);
      expect([s.a.product_id, s.b.product_id]).not.toContain(m.pd);
      expect(s.a.shops.length).toBe(1);
      expect(s.reason).toBe("similar_name_other_shop");
    }
    const counts = await inDb(f.w, (db) => ({
      grouped: db.one<{ n: number }>("SELECT COUNT(*) AS n FROM products WHERE group_id IS NOT NULL")!.n,
      groups: db.one<{ n: number }>("SELECT COUNT(*) AS n FROM product_groups")!.n,
    }));
    expect(counts).toEqual({ grouped: 0, groups: 0 });
    expect((await suggestions(f, "?limit=1")).length).toBe(1);
    expect((await f.call("GET", "/v1/product-groups/suggestions?limit=0")).status).toBe(400);
    expect((await f.call("GET", "/v1/product-groups/suggestions?limit=51")).status).toBe(400);
  });

  it("follow the rules: category, unit, different shops", async () => {
    const f = await fixture();
    const [a, b] = [await f.shop("Albert Heijn"), await f.shop("Dirk")];
    const dairy = await f.category("Zuivel"), other = await f.category("Overig");
    const mk = async (name: string, cat: number, size: number, unit: string, shop: number) => {
      const p = await f.product(name, cat, size, unit);
      await f.buy(shop, 3, p, 100);
      return p;
    };
    const ahMelk = await mk("AH Halfvolle melk", dairy, 1000, "ml", a);
    const dirkMelk = await mk("Dirk halfvolle melk 1 L", dairy, 1000, "ml", b);
    await mk("Dirk Volle melk", dairy, 1000, "ml", b);
    const otherCat = await mk("Dirk halfvolle melk", other, 1000, "ml", b);
    await mk("AH Halfvolle melk klein", dairy, 200, "ml", b); // 200 ml is still litres
    const kg = await mk("Albert Heijn Halfvolle melk 500g", dairy, 500, "g", b); // other base unit
    const sg = await suggestions(f);
    const has = (x: number, y: number) => sg.some((s) => (s.a.product_id === x && s.b.product_id === y) || (s.a.product_id === y && s.b.product_id === x));
    expect(has(ahMelk, dirkMelk)).toBe(true);
    expect(has(ahMelk, otherCat)).toBe(false);
    expect(has(ahMelk, kg)).toBe(false);

    // one shop only: no use for a price comparison
    const g = await fixture();
    const s1 = await g.shop("Albert Heijn"), d2 = await g.category("Zuivel");
    const x = await g.product("AH Halfvolle melk", d2, 1000, "ml"), y = await g.product("Halfvolle melk bio", d2, 1000, "ml");
    await g.buy(s1, 1, x, 100); await g.buy(s1, 2, y, 100);
    expect((await suggestions(g)).length).toBe(0);
  });

  it("deny hides a suggestion and undo brings it back", async () => {
    const m = await newMilks(), f = m.f;
    const deny = await post<{ op_id: number }>(f, "/v1/product-groups/deny", { product_a_id: m.pb, product_b_id: m.pa });
    expect(deny.status).toBe(200);
    const op = deny.json.op_id;
    expect(op).toBeGreaterThan(0);
    const sg = await suggestions(f);
    expect(sg.length).toBe(2);
    expect(sg.some((s) => [s.a.product_id, s.b.product_id].sort().join() === [m.pa, m.pb].sort().join())).toBe(false);
    expect((await post(f, "/v1/product-groups/deny", { product_a_id: m.pa, product_b_id: m.pb })).status).toBe(200); // twice is harmless
    expect((await post(f, `/v1/product-group-ops/${op}/undo`)).status).toBe(200);
    expect((await suggestions(f)).length).toBe(3);
    expect((await post(f, "/v1/product-groups/deny", { product_a_id: m.pa, product_b_id: m.pa })).status).toBe(400);
    expect((await post(f, "/v1/product-groups/deny", { product_a_id: m.pa, product_b_id: 999 })).status).toBe(400);
    await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb] });
    expect((await post(f, "/v1/product-groups/deny", { product_a_id: m.pa, product_b_id: m.pb })).status).toBe(409);
  });

  it("confirming a denied pair clears the denial; undo restores it", async () => {
    const m = await newMilks(), f = m.f;
    await post(f, "/v1/product-groups/deny", { product_a_id: m.pa, product_b_id: m.pb });
    const before = await f.dump();
    const res = (await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb] })).json;
    expect(await inDb(f.w, (db) => db.one<{ n: number }>("SELECT COUNT(*) AS n FROM product_group_denied")!.n)).toBe(0);
    await post(f, `/v1/product-group-ops/${res.op_id}/undo`);
    expect(await f.dump()).toBe(before);
  });

  it("a kept-separate decision from the product review counts as a no", async () => {
    const m = await newMilks(), f = m.f;
    const [lo, hi] = m.pa < m.pb ? [m.pa, m.pb] : [m.pb, m.pa];
    await inDb(f.w, (db) => db.run("INSERT INTO product_distinct (a_id, b_id, created_at) VALUES (?, ?, 't')", lo, hi));
    expect((await suggestions(f)).length).toBe(2);
  });

  it("point at the existing group once it exists", async () => {
    const m = await newMilks(), f = m.f;
    expect((await suggestions(f)).length).toBe(3);
    await post(f, "/v1/product-groups/confirm", { product_ids: [m.pa, m.pb] }); // drops the cache
    const sg = await suggestions(f);
    // pa+pb are one group now: pc pairs with the group once, not twice
    expect(sg.length).toBe(1);
    expect(sg[0].a.group_id !== null || sg[0].b.group_id !== null).toBe(true);
  });
});
