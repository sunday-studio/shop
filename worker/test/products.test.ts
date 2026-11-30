import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api, newWorld } from "./helpers";
import { count, fakeOff, imageForm, inHousehold, json, seedReceipt } from "./products-helpers";
import { allowedImageURL, toProduct } from "../src/products/off";

type P = Record<string, any>;

async function product(call: ReturnType<typeof api>, body: Record<string, unknown>): Promise<P> {
  const r = await call("POST", "/v1/products", body);
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  return json(r);
}
async function shop(call: ReturnType<typeof api>, name: string): Promise<number> {
  return (await json(await call("POST", "/v1/shops", { name }))).id;
}

let off: ReturnType<typeof fakeOff>;
beforeEach(() => { off = fakeOff(); });
afterEach(() => off.restore());

describe("product CRUD and search", () => {
  it("creates, validates, searches, updates, handles nutrition and images, deletes", async () => {
    const w = await newWorld();
    const call = api(w);
    const milk = await product(call, {
      name: "Halfvolle melk", brand: "AH", barcode: "8710400000017", net_quantity: 1500, net_unit: "ml",
      nutrition: { per: "100ml", energy_kcal: 46, protein: 3.5 },
    });
    expect(milk.nutrition.energy_kcal).toBe(46);
    expect(milk.nutrition.source).toBe("manual");
    expect(milk.created_via).toBe("manual");
    expect(milk.name_en_status).toBeTruthy();
    await product(call, { name: "Volle yoghurt", brand: "Zuivelhoeve" });
    await product(call, { name: "Haverdrank barista", brand: "Oatly" });

    // validation and conflicts
    expect((await call("POST", "/v1/products", { name: "X", barcode: "8710400000017" })).status).toBe(409);
    expect((await call("POST", "/v1/products", { name: "X", net_quantity: 1 })).status).toBe(400);
    expect((await call("POST", "/v1/products", { name: "X", image_url: "https://evil.example/x.jpg" })).status).toBe(400);
    expect((await call("POST", "/v1/products", { name: "" })).status).toBe(400);
    expect((await call("POST", "/v1/products", { name: "X", bogus: 1 })).status).toBe(400);
    expect((await call("POST", "/v1/products", { name: "X", category_id: 99999 })).status).toBe(400);

    // fuzzy search tolerates receipt-style abbreviations and typos
    for (const [q, want] of [["halfv melk", "Halfvolle melk"], ["yoghurt vol", "Volle yoghurt"], ["haverdrnk", "Haverdrank barista"]] as const) {
      const res = (await json<P[]>(await call("GET", "/v1/products?q=" + encodeURIComponent(q))));
      expect(res[0]?.name, q).toBe(want);
      expect(res[0].score).toBeGreaterThan(0.5);
    }
    const all = await json<P[]>(await call("GET", "/v1/products"));
    expect(all.map((p) => p.name)).toEqual(["Halfvolle melk", "Haverdrank barista", "Volle yoghurt"]);
    expect(all[0].purchases).toBe(0);
    expect((await call("GET", "/v1/products?limit=0")).status).toBe(400);
    expect((await call("GET", "/v1/products?sort=bogus")).status).toBe(400);

    // update keeps nutrition unless provided
    const up = await json(await call("PATCH", `/v1/products/${milk.id}`, { name: "Halfvolle melk", brand: "AH", barcode: "8710400000017" }));
    expect(up.nutrition).toBeTruthy();
    expect(up.net_quantity).toBeUndefined();
    expect((await call("PATCH", `/v1/products/${milk.id}`, { name: "x", image_url: "https://images.openfoodfacts.org/x.jpg" })).status).toBe(400);

    // nutrition replace + delete
    const n = await json(await call("PUT", `/v1/products/${milk.id}/nutrition`, { per: "100ml", fat: 1.5 }));
    expect(n.nutrition.energy_kcal).toBeUndefined();
    expect(n.nutrition.fat).toBe(1.5);
    expect((await call("DELETE", `/v1/products/${milk.id}/nutrition`)).status).toBe(204);
    expect((await call("PUT", `/v1/products/${milk.id}/nutrition`, { per: "100x" })).status).toBe(400);

    // image upload and download
    const put = await call("PUT", `/v1/products/${milk.id}/image`, imageForm(9));
    expect(put.status).toBe(200);
    expect((await json(put)).has_image).toBe(true);
    const img = await call("GET", `/v1/products/${milk.id}/image`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toMatch(/^image\//);
    const junk = new FormData();
    junk.set("image", new File([new Uint8Array(40)], "p.png"));
    expect((await call("PUT", `/v1/products/${milk.id}/image`, junk)).status).toBe(415);
    expect((await call("PUT", `/v1/products/${milk.id}/image`, new FormData())).status).toBe(400);

    // soft delete frees the barcode, and the product disappears from search
    expect((await call("DELETE", `/v1/products/${milk.id}`)).status).toBe(204);
    expect((await call("DELETE", `/v1/products/${milk.id}`)).status).toBe(404);
    expect(await json(await call("GET", "/v1/products?q=halfvolle"))).toEqual([]);
    await product(call, { name: "Melk", barcode: "8710400000017" });
    // the barcode is taken again: restoring keeps the product but not the barcode
    const back = await call("POST", `/v1/products/${milk.id}/restore`);
    expect(back.status).toBe(200);
    expect((await json(back)).barcode).toBeUndefined();
    expect((await call("POST", `/v1/products/${milk.id}/restore`)).status).toBe(409);
  });

  it("English names: automatic, typed and forced", async () => {
    const call = api(await newWorld());
    const auto = await product(call, { name: "Halfvolle melk" });
    expect(auto.name_en_source).toBe("dictionary");
    expect(auto.name_en).toBeTruthy();
    const typed = await product(call, { name: "Halfvolle melk", name_en: "Semi milk" });
    expect(typed.name_en).toBe("Semi milk");
    expect(typed.name_en_source).toBe("manual");
    // omitted name_en keeps the typed one on update; "" forces automatic
    const kept = await json(await call("PATCH", `/v1/products/${typed.id}`, { name: "Halfvolle melk" }));
    expect(kept.name_en).toBe("Semi milk");
    const forced = await json(await call("PATCH", `/v1/products/${typed.id}`, { name: "Halfvolle melk", name_en: "" }));
    expect(forced.name_en_source).toBe("dictionary");
  });

  it("lists by recent and by purchases", async () => {
    const w = await newWorld();
    const call = api(w);
    const a = await product(call, { name: "Aardappel" }), b = await product(call, { name: "Brood" }), c = await product(call, { name: "Citroen" });
    const s = await shop(call, "AH");
    const r1 = await seedReceipt(w, s, [{ text: "BROOD", cents: 100 }, { text: "AARDAPPEL", cents: 100 }], { at: "2026-10-01T10:00:00Z" });
    const r2 = await seedReceipt(w, s, [{ text: "BROOD", cents: 100 }], { at: "2026-10-05T10:00:00Z" });
    await inHousehold(w, (h) => {
      h.db.run("UPDATE receipt_lines SET product_id = ? WHERE id = ? OR id = ?", b.id, r1.lineIds[0], r2.lineIds[0]);
      h.db.run("UPDATE receipt_lines SET product_id = ? WHERE id = ?", a.id, r1.lineIds[1]);
    });
    const names = async (q: string) => (await json<P[]>(await call("GET", "/v1/products?sort=" + q))).map((p) => p.name);
    expect(await names("recent")).toEqual(["Brood", "Aardappel", "Citroen"]);
    expect(await names("purchases")).toEqual(["Brood", "Aardappel", "Citroen"]);
    const list = await json<P[]>(await call("GET", "/v1/products?sort=purchases"));
    expect(list[0].purchases).toBe(2);
    expect(list[0].last_bought_at).toBe("2026-10-05T10:00:00Z");
    expect(c.id).toBeGreaterThan(0);
  });
});

describe("barcodes", () => {
  it("looks up local, Open Food Facts and unknown codes", async () => {
    const call = api(await newWorld());
    const res = await json(await call("GET", "/v1/barcodes/8710400000017"));
    expect(res.source).toBe("openfoodfacts");
    expect(res.prefill.name).toBe("Halfvolle melk");
    expect(res.prefill.brand).toBe("AH");
    expect(res.prefill.net_quantity).toBe(1500);
    expect(res.prefill.nutrition.per).toBe("100ml");

    await product(call, { name: res.prefill.name, barcode: "8710400000017", openfoodfacts_code: res.prefill.code, nutrition: { per: "100ml", energy_kcal: 46, source: "openfoodfacts" } });
    const local = await json(await call("GET", "/v1/barcodes/8710400000017"));
    expect(local.source).toBe("local");
    expect(local.product.nutrition.source).toBe("openfoodfacts");

    expect((await call("GET", "/v1/barcodes/12345670")).status).toBe(404);
    expect((await call("GET", "/v1/barcodes/abc")).status).toBe(400);
  });

  it("downloads the Open Food Facts image on create, only from OFF hosts", async () => {
    const call = api(await newWorld());
    const p = await product(call, { name: "Melk", image_url: "https://images.openfoodfacts.org/x.jpg" });
    expect(p.has_image).toBe(true);
    expect(off.calls.some((u) => u.includes("images.openfoodfacts.org"))).toBe(true);
  });
});

describe("linking learns aliases", () => {
  it("links with remember, links siblings, lists and deletes aliases, unlinks", async () => {
    const w = await newWorld();
    const call = api(w);
    const ah = await shop(call, "AH");
    const milk = await product(call, { name: "Halfvolle melk", brand: "AH" });
    const r1 = await seedReceipt(w, ah, [{ text: "AH HALFV MELK", cents: 129 }, { text: "KAAS", cents: 499 }], { at: "2026-10-01T10:00:00Z" });
    const r2 = await seedReceipt(w, ah, [{ text: "AH HALFV MELK", cents: 129 }], { at: "2026-10-02T10:00:00Z" });

    // recent unmatched lines for the product rank the milk lines first
    const um = await json<P[]>(await call("GET", `/v1/products/${milk.id}/unmatched-lines?days=365`));
    expect(um).toHaveLength(3);
    expect(um[0].line.raw_text).toBe("AH HALFV MELK");
    expect(um[2].line.raw_text).toBe("KAAS");
    expect(um[0].shop_name).toBe("AH");
    expect((await call("GET", `/v1/products/${milk.id}/unmatched-lines?days=0`)).status).toBe(400);

    const res = await json(await call("PUT", `/v1/lines/${r1.lineIds[0]}/product`, { product_id: milk.id }));
    expect(res.alias_created).toBe(true);
    expect(res.also_linked).toBe(1);
    expect(res.line.product_id).toBe(milk.id);
    expect(res.line.matched_by).toBe("user");
    expect(await count(w, `SELECT COUNT(*) AS n FROM receipt_lines WHERE receipt_id = ${r2.id} AND product_id = ${milk.id}`)).toBe(1);

    const aliases = await json<P[]>(await call("GET", `/v1/products/${milk.id}/aliases`));
    expect(aliases).toHaveLength(1);
    expect(aliases[0].text).toBe("ah halfvol melk");
    expect(aliases[0].shop_name).toBe("AH");
    expect((await call("DELETE", `/v1/aliases/${aliases[0].id}`)).status).toBe(204);
    expect((await call("DELETE", `/v1/aliases/${aliases[0].id}`)).status).toBe(404);

    // unlink, unknown product, remember=false
    const un = await json(await call("PUT", `/v1/lines/${r1.lineIds[0]}/product`, { product_id: null }));
    expect(un.line.product_id).toBeUndefined();
    expect(un.alias_created).toBe(false);
    expect((await call("PUT", `/v1/lines/${r1.lineIds[0]}/product`, { product_id: 999 })).status).toBe(400);
    expect((await call("PUT", `/v1/lines/999999/product`, { product_id: milk.id })).status).toBe(404);
    const noMem = await json(await call("PUT", `/v1/lines/${r1.lineIds[1]}/product`, { product_id: milk.id, remember: false }));
    expect(noMem.alias_created).toBe(false);
  });

  it("does not create an alias for a receipt without a shop", async () => {
    const w = await newWorld();
    const call = api(w);
    const milk = await product(call, { name: "Melk" });
    const r = await seedReceipt(w, null, [{ text: "MELK", cents: 100 }]);
    const res = await json(await call("PUT", `/v1/lines/${r.lineIds[0]}/product`, { product_id: milk.id }));
    expect(res.line.product_id).toBe(milk.id);
    expect(res.alias_created).toBe(false);
  });
});

describe("product images", () => {
  it("is the same for every device, carries a version and an ETag", async () => {
    const w = await newWorld();
    const call = api(w);
    const milk = await product(call, { name: "Melk" });
    expect(milk.image_url).toBeUndefined();
    const none = await call("GET", `/v1/products/${milk.id}/image`);
    expect(none.status).toBe(404);
    expect(none.headers.get("cache-control")).toBe("no-store");

    const put = await json(await call("PUT", `/v1/products/${milk.id}/image`, imageForm(40)));
    const v1 = put.image_version as string;
    expect(put.image_url).toBe(`/v1/products/${milk.id}/image?v=${v1}`);
    expect(put.has_image).toBe(true);

    // detail, list and search carry the same url
    expect((await json(await call("GET", `/v1/products/${milk.id}`))).image_url).toBe(put.image_url);
    expect((await json<P[]>(await call("GET", "/v1/products")))[0].image_url).toBe(put.image_url);

    const got = await call("GET", put.image_url);
    expect(got.status).toBe(200);
    expect(got.headers.get("etag")).toBe(`"${v1}"`);
    expect(got.headers.get("cache-control")).toMatch(/immutable/);
    expect(got.headers.get("cache-control")).toMatch(/private/);
    expect((await got.arrayBuffer()).byteLength).toBeGreaterThan(0);
    const bare = await call("GET", `/v1/products/${milk.id}/image`);
    expect(bare.headers.get("cache-control")).toBe("private, no-cache");
    expect((await call("GET", `/v1/products/${milk.id}/image`, undefined, { headers: { "if-none-match": `"${v1}"` } })).status).toBe(304);

    // a new picture changes the version; the old versioned url is no longer immutable
    const put2 = await json(await call("PUT", `/v1/products/${milk.id}/image`, imageForm(200)));
    const v2 = put2.image_version as string;
    expect(v2).not.toBe(v1);
    const reval = await call("GET", `/v1/products/${milk.id}/image`, undefined, { headers: { "if-none-match": `"${v1}"` } });
    expect(reval.status).toBe(200);
    expect(reval.headers.get("etag")).toBe(`"${v2}"`);
    expect((await call("GET", put.image_url)).headers.get("cache-control")).not.toMatch(/immutable/);
    // the same picture again keeps the version
    expect((await json(await call("PUT", `/v1/products/${milk.id}/image`, imageForm(200)))).image_version).toBe(v2);
  });

  it("keeps a shared picture when one product replaces it", async () => {
    const call = api(await newWorld());
    const a = await product(call, { name: "Cola 1L" }), b = await product(call, { name: "Cola 1,5L" });
    const pa = await json(await call("PUT", `/v1/products/${a.id}/image`, imageForm(90)));
    const pb = await json(await call("PUT", `/v1/products/${b.id}/image`, imageForm(90)));
    expect(pa.image_version).toBe(pb.image_version);
    await call("PUT", `/v1/products/${a.id}/image`, imageForm(10));
    const still = await call("GET", pb.image_url);
    expect(still.status).toBe(200);
    expect((await still.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("stores pictures under the household's R2 prefix and hides them from other households", async () => {
    const wa = await newWorld("img-a"), wb = await newWorld("img-b");
    const a = api(wa), b = api(wb);
    await product(b, { name: "B product" });
    const p = await product(a, { name: "Melk" });
    const put = await json(await a("PUT", `/v1/products/${p.id}/image`, imageForm(55)));
    const key = await inHousehold(wa, (h) => h.db.one<{ image_path: string }>("SELECT image_path FROM products WHERE id = ?", p.id)!.image_path);
    expect(key.startsWith(`h/${wa.householdId}/products/`)).toBe(true);
    expect((await b("GET", put.image_url)).status).toBe(404);
    expect((await b("GET", `/v1/products/${p.id}`)).status).toBe(200); // same id, B's own product
    expect((await json(await b("GET", `/v1/products/${p.id}`))).has_image).toBe(false);
  });
});

describe("Open Food Facts parsing", () => {
  it("maps quantities, units and nutrition", () => {
    const p = toProduct({
      product_name: "Semi-skimmed milk", product_name_nl: "Halfvolle melk", brands: "AH, Albert Heijn", product_quantity: "1.5", product_quantity_unit: "l",
      nutriments: { "energy-kcal_100g": 46, fat_100g: "1.5", proteins_100g: 3.5, salt_100g: 0.1, carbohydrates_100g: 4.7 },
      categories_tags: ["en:dairies"],
    }, "8710400000000");
    expect(p.name).toBe("Halfvolle melk");
    expect(p.brand).toBe("AH");
    expect(p.net_quantity).toBe(1500);
    expect(p.net_unit).toBe("ml");
    expect(p.nutrition?.per).toBe("100ml");
    expect(p.nutrition?.fat).toBe(1.5);
    expect(p.nutrition?.energy_kcal).toBe(46);
  });

  it("only allows https Open Food Facts image hosts", () => {
    for (const u of ["https://images.openfoodfacts.org/images/products/871/front.jpg", "https://openfoodfacts.org/x.png"]) expect(allowedImageURL(u), u).toBe(true);
    for (const u of ["http://images.openfoodfacts.org/x.jpg", "https://evil.com/openfoodfacts.org", "https://openfoodfacts.org.evil.com/x", "file:///etc/passwd", "https://169.254.169.254/"]) {
      expect(allowedImageURL(u), u).toBe(false);
    }
  });
});
