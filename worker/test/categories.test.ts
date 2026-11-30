import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { api, env, newWorld, type World } from "./helpers";
import type { Household } from "../src/household";

interface Cat { id: number; name: string; sort: number; color?: string; product_count: number }
interface Problem { status: number; title: string; detail?: string; code?: string; product_count?: number }

/** Run SQL directly in the household's Durable Object (products are another module's business). */
async function inDb<T>(w: World, fn: (db: Household["db"]) => T): Promise<T> {
  const stub = env.HOUSEHOLD.get(env.HOUSEHOLD.idFromName("h:" + w.householdId));
  return runInDurableObject(stub, (h: Household) => fn(h.db));
}
const product = (w: World, name: string, cat: number | null) =>
  inDb(w, (db) => db.insert("INSERT INTO products (name, category_id, created_at, updated_at) VALUES (?, ?, 't', 't')", name, cat));

const list = async (call: ReturnType<typeof api>) => (await (await call("GET", "/v1/categories")).json()) as Cat[];

describe("categories", () => {
  it("lists alphabetically with counts and colours, creates into place", async () => {
    const w = await newWorld(), call = api(w);
    const cats = await list(call);
    expect(cats.length).toBe(10);
    for (let i = 1; i < cats.length; i++) expect(cats[i - 1].name.toLowerCase() <= cats[i].name.toLowerCase()).toBe(true);
    for (const c of cats) { expect(c.color).toBeTruthy(); expect(c.sort).toBe(0); }

    // a created category sorts into place whatever `sort` the old app sends, and gets a free colour
    const res = await call("POST", "/v1/categories", { name: "  apple   things ", sort: 1 });
    const c = (await res.json()) as Cat;
    expect(res.status).toBe(201);
    expect(c).toMatchObject({ name: "apple things", product_count: 0 });
    expect(c.color).toBeTruthy();
    expect((await list(call))[0].id).toBe(c.id);

    // product_count counts non-deleted products
    const dairy = (await list(call)).find((x) => x.name === "Dairy")!;
    const p = await product(w, "Melk", dairy.id);
    await product(w, "Kaas", dairy.id);
    await inDb(w, (db) => db.run("UPDATE products SET deleted_at = 't' WHERE id = ?", p));
    expect((await list(call)).find((x) => x.name === "Dairy")!.product_count).toBe(1);

    expect((await call("POST", "/v1/categories", { name: "X", color: "magenta" })).status).toBe(400);
    expect((await call("POST", "/v1/categories", { name: "  " })).status).toBe(400);
  });

  it("keeps names unique ignoring case, revives deleted ones", async () => {
    const call = api(await newWorld());
    const dup = await call("POST", "/v1/categories", { name: "dAiRy" });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as Problem).code).toBe("category_name_taken");
    const snacks = (await (await call("POST", "/v1/categories", { name: "Snacks", color: "pink" })).json()) as Cat;
    expect((await call("POST", "/v1/categories", { name: "snacks" })).status).toBe(409);

    const other = (await (await call("POST", "/v1/categories", { name: "Sweets" })).json()) as Cat;
    const clash = await call("PATCH", `/v1/categories/${other.id}`, { name: " SNACKS " });
    expect(clash.status).toBe(409);
    expect(((await clash.json()) as Problem).code).toBe("category_name_taken");
    expect((await call("PATCH", `/v1/categories/${other.id}`, { name: "SWEETS" })).status).toBe(200);

    expect((await call("DELETE", `/v1/categories/${snacks.id}`)).status).toBe(204);
    const res = await call("POST", "/v1/categories", { name: "SNACKS" });
    const back = (await res.json()) as Cat;
    expect(res.status).toBe(201);
    expect(back).toMatchObject({ id: snacks.id, name: "SNACKS", color: "pink" });

    // renaming onto the name of a deleted one moves the dead row out of the way
    await call("DELETE", `/v1/categories/${back.id}`);
    expect((await call("PATCH", `/v1/categories/${other.id}`, { name: "Snacks" })).status).toBe(200);
    expect((await call("PATCH", "/v1/categories/99999", { name: "Nope" })).status).toBe(404);
  });

  it("deletes a category, moving its products", async () => {
    const w = await newWorld(), call = api(w);
    const by = Object.fromEntries((await list(call)).map((c) => [c.name, c]));
    const { Dairy: dairy, Pantry: pantry, Bakery: bakery, Frozen: frozen } = by;
    const melk = await product(w, "Melk", dairy.id);
    const kaas = await product(w, "Kaas", dairy.id);

    // products and no move_to: 409 with the count, nothing deleted
    const refused = await call("DELETE", `/v1/categories/${dairy.id}`);
    const pr = (await refused.json()) as Problem;
    expect(refused.status).toBe(409);
    expect(refused.headers.get("content-type")).toContain("application/problem+json");
    expect(pr).toMatchObject({ code: "category_has_products", product_count: 2, title: "category has products" });
    expect((await list(call)).length).toBe(10);

    for (const to of [String(dairy.id), "99999", "abc", "-1"]) {
      expect((await call("DELETE", `/v1/categories/${dairy.id}?move_to=${to}`)).status).toBe(400);
    }
    expect((await list(call)).length).toBe(10);

    // keywords follow the products
    await inDb(w, (db) => db.run("INSERT INTO category_keywords (keyword, category_id, updated_at) VALUES ('melk', ?, 't')", dairy.id));
    expect((await call("DELETE", `/v1/categories/${dairy.id}?move_to=${pantry.id}`)).status).toBe(204);
    const rows = await inDb(w, (db) => ({
      products: db.all<{ id: number; category_id: number; category_source: string }>("SELECT id, category_id, category_source FROM products ORDER BY id"),
      kw: db.all<{ category_id: number }>("SELECT category_id FROM category_keywords"),
    }));
    expect(rows.products).toEqual([melk, kaas].map((id) => ({ id, category_id: pantry.id, category_source: "manual" })));
    expect(rows.kw).toEqual([{ category_id: pantry.id }]);
    const after = await list(call);
    expect(after.find((c) => c.name === "Pantry")!.product_count).toBe(2);
    expect(after.find((c) => c.name === "Dairy")).toBeUndefined();

    // move_to=0: products lose their category
    const brood = await product(w, "Brood", bakery.id);
    expect((await call("DELETE", `/v1/categories/${bakery.id}?move_to=0`)).status).toBe(204);
    expect((await inDb(w, (db) => db.one<{ category_id: number | null }>("SELECT category_id FROM products WHERE id = ?", brood)))!.category_id).toBeNull();

    // an empty category deletes without move_to; a deleted one is 404
    expect((await call("DELETE", `/v1/categories/${frozen.id}`)).status).toBe(204);
    expect((await call("DELETE", `/v1/categories/${frozen.id}`)).status).toBe(404);
    expect((await call("DELETE", "/v1/categories/abc")).status).toBe(400);
  });
});
