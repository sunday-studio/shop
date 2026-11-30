import { describe, expect, it } from "vitest";
import { api, newWorld } from "./helpers";
import { inDb, receipt } from "./stats-seed";
import { matchSearch } from "../src/search/match";

const T = "2026-10-10T00:00:00Z";

interface Res {
  products: { id: number; name: string; score: number; purchases?: number; cheapest?: { shop_name: string } }[];
  aliases: { text: string; product_id: number; product_name: string; shop_id?: number; shop_name?: string; score: number }[];
  receipts: { receipt: { id: number; status: string }; matched_lines: string[] }[];
}

async function world() {
  const w = await newWorld();
  const ids = await inDb(w, (db) => {
    const p = (name: string, brand: string | null = null) =>
      db.insert("INSERT INTO products (name, brand, created_at, updated_at) VALUES (?,?,?,?)", name, brand, T, T);
    const milk = p("Halfvolle melk", "AH"), yoghurt = p("Volle yoghurt", "Zuivelhoeve"), oat = p("Haverdrank barista", "Oatly");
    const ah = db.insert("INSERT INTO shops (name, created_at, updated_at) VALUES ('AH', ?, ?)", T, T);
    db.insert("INSERT INTO product_aliases (shop_id, norm_text, product_id, created_at) VALUES (?,?,?,?)", ah, "ah halfvol melk", milk, T);
    const r = receipt(db, ah, "2026-09-01T10:00:00Z", 300, [
      { raw: "AH HALFV MELK", total: 129, product: milk },
      { raw: "KAAS", total: 171 },
    ]);
    receipt(db, ah, "2026-09-10T10:00:00Z", 100, [{ raw: "PINDAKAAS", total: 100 }]);
    return { milk, yoghurt, oat, ah, r };
  });
  return { w, call: api(w), ...ids };
}

describe("search", () => {
  it("finds products despite abbreviations and typos", async () => {
    const { call, milk, yoghurt, oat } = await world();
    for (const [q, want] of [["halfv melk", milk], ["yoghurt vol", yoghurt], ["haverdrnk", oat]] as const) {
      const res = (await (await call("GET", "/v1/search?q=" + encodeURIComponent(q))).json()) as Res;
      expect(res.products[0]?.id, q).toBe(want);
      expect(res.products[0].score).toBeGreaterThan(0.5);
      expect(res.products[0].purchases).toBe(want === milk ? 1 : 0);
    }
  });

  it("returns learned aliases and the receipts whose lines match", async () => {
    const { call, milk, ah, r } = await world();
    const res = (await (await call("GET", "/v1/search?q=melk")).json()) as Res;
    expect(res.aliases).toMatchObject([{ text: "ah halfvol melk", product_id: milk, product_name: "Halfvolle melk", shop_id: ah, shop_name: "AH" }]);
    // The receipt line says "AH HALFV MELK": found by text and by the linked product.
    expect(res.receipts.map((h) => h.receipt.id)).toEqual([r[0]]);
    expect(res.receipts[0].matched_lines).toEqual(["AH HALFV MELK"]);
    expect(res.receipts[0].receipt.status).toBe("ok");
    expect(res.products.find((p) => p.id === milk)!.cheapest).toMatchObject({ shop_name: "AH" });
  });

  it("matches receipt lines by text alone and escapes LIKE wildcards", async () => {
    const { call } = await world();
    const kaas = (await (await call("GET", "/v1/search?q=kaas")).json()) as Res;
    expect(kaas.products).toEqual([]);
    expect(kaas.receipts.length).toBe(2);
    expect(kaas.receipts[0].matched_lines).toEqual(["PINDAKAAS"]); // newest receipt first
    const pct = (await (await call("GET", "/v1/search?q=" + encodeURIComponent("100%"))).json()) as Res;
    expect(pct.receipts).toEqual([]);
  });

  it("limits results and validates input", async () => {
    const { call } = await world();
    expect(((await (await call("GET", "/v1/search?q=kaas&limit=1")).json()) as Res).receipts.length).toBe(1);
    for (const q of ["", "q=%20", "q=a&limit=0", "q=a&limit=51", "q=a&limit=x"])
      expect((await call("GET", "/v1/search" + (q ? "?" + q : ""))).status, q).toBe(400);
  });

  it("does not return soft-deleted products and keeps households apart", async () => {
    const { w, call, milk } = await world();
    await inDb(w, (db) => db.run("UPDATE products SET deleted_at = ? WHERE id = ?", T, milk));
    const res = (await (await call("GET", "/v1/search?q=halfvolle")).json()) as Res;
    expect(res.products).toEqual([]);
    const other = api(await newWorld());
    expect(((await (await other("GET", "/v1/search?q=melk")).json()) as Res).receipts).toEqual([]);
  });

  it("only scans for very short words", async () => {
    const { w, milk } = await world();
    const hits = await inDb(w, (db) => matchSearch(db, "ah", 0, 0, 0));
    expect(hits.some((h) => h.productId === milk)).toBe(true);
  });
});
