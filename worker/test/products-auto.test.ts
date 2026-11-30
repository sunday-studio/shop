import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api, newWorld, type World } from "./helpers";
import { count, drain, fakeOff, inHousehold, json, seedReceipt } from "./products-helpers";
import { cleanLine, seedCategoryName } from "../src/products/clean";
import { offCategory, setAutoEnabled } from "../src/products/auto";
import truth from "./products-category-truth.json";

type P = Record<string, any>;
let off: ReturnType<typeof fakeOff>;
beforeEach(() => { off = fakeOff(); });
afterEach(() => off.restore());

async function setup() {
  const w = await newWorld();
  const call = api(w);
  const shop = (await json(await call("POST", "/v1/shops", { name: "AH" }))).id as number;
  return { w, call, shop };
}
const idByName = (w: World, name: string) => inHousehold(w, (h) => h.db.one<{ id: number }>("SELECT id FROM products WHERE name = ? AND deleted_at IS NULL", name)!.id);

/** A confirmed receipt: its lines are ready for create-or-link. */
const confirmed = (w: World, shop: number, rows: [string, number][], at: string) =>
  seedReceipt(w, shop, rows.map(([text, cents]) => ({ text, cents })), { confirmed: true, at });

describe("line cleaning and category rules", () => {
  it("cleans receipt lines into product names", () => {
    const cases: [string, string, boolean, boolean][] = [
      ["2 COCA-COLA 2,99", "Coca-Cola", false, false],
      ["HHTHN AH ZALMFILET", "AH Zalmfilet", false, false],
      ["HMHMNTT STARB COFFEE 4,99", "Starb Coffee", false, false],
      ["TTNN FIT PIGGY", "Fit Piggy", false, false],
      ["-- AH SPRUITJES 2,59", "AH Spruitjes", false, false],
      ["3,170 kg x 5", "", true, false],
      ["D LET KILO", "", true, false],
      ["NUNNUNONNTT BIO ZON OLIE", "Nunnunonntt Bio Zon Olie", false, true],
      ["AH BIO MELK", "AH Bio Melk", false, false],
      [", PETERSELIE KRUL 0.74", "Peterselie Krul", false, false],
      ["22 SUBTOTAAL", "", true, false],
      ["TOTAAL 12,34", "", true, false],
      ["22 Artikelen", "", true, false],
    ];
    for (const [raw, name, skip, odd] of cases) {
      const got = cleanLine(null, raw);
      expect({ raw, name: got.name, skip: got.skip, odd: got.odd }, raw).toEqual({ raw, name, skip, odd });
    }
    expect(cleanLine(null, "2 COCA COLA").norm).toBe(cleanLine(null, "COCA-COLA").norm);
  });

  it("reproduces the spike's category numbers: 50 right, 1 wrong, 16 no hit", () => {
    let ok = 0, wrong = 0, none = 0;
    const t = truth as Record<string, string>;
    for (const [name, want] of Object.entries(t)) {
      const got = seedCategoryName(name);
      if (got === null) none++; else if (got === want) ok++; else wrong++;
    }
    expect([Object.keys(t).length, ok, wrong, none]).toEqual([67, 50, 1, 16]);
  });

  it("maps Open Food Facts categories", () => {
    expect(offCategory(["en:dairies", "en:milks"])).toBe("Dairy");
    expect(offCategory(["en:plant-based-foods", "en:fresh"])).toBe("Produce");
    expect(offCategory(["en:plant-based-foods"])).toBeNull();
    expect(offCategory(undefined)).toBeNull();
  });
});

describe("load products from a receipt", () => {
  it("dry run, real run, idempotence, discarded and confirmed receipts, errors", async () => {
    const { w, call, shop } = await setup();
    const r = await seedReceipt(w, shop, [{ text: "AH BIO MELK", cents: 139 }, { text: "FANTA", cents: 325 }, { text: "TOTAAL", cents: 464 }], { at: "2026-10-01T10:00:00Z" });
    const path = `/v1/receipts/${r.id}/load-products`;

    await inHousehold(w, (h) => setAutoEnabled(h, false));
    expect((await call("POST", path)).status).toBe(409);
    await inHousehold(w, (h) => setAutoEnabled(h, true));
    expect((await call("POST", "/v1/receipts/99999/load-products")).status).toBe(404);

    const dry = await json(await call("POST", path, { dry_run: true }));
    expect(dry.dry_run).toBe(true);
    expect(dry.created).toBe(2);
    expect(dry.lines).toHaveLength(2);
    expect(await count(w, "SELECT COUNT(*) AS n FROM products")).toBe(0);
    expect(await count(w, "SELECT COUNT(*) AS n FROM product_aliases")).toBe(0);

    const got = await json(await call("POST", path));
    expect(got).toMatchObject({ receipt_id: r.id, confirmed: false, created: 2, linked: 0 });
    expect(got.lines).toHaveLength(2);
    for (const l of got.lines) expect(l).toMatchObject({ action: "created" });
    expect(await count(w, "SELECT COUNT(*) AS n FROM products WHERE created_via = 'receipt'")).toBe(2);
    expect(await count(w, `SELECT COUNT(*) AS n FROM receipt_lines WHERE receipt_id = ${r.id} AND product_id IS NOT NULL`)).toBe(2);
    const list = await json<P[]>(await call("GET", "/v1/products"));
    for (const p of list) expect(p.created_via).toBe("receipt");
    const q = await json(await call("GET", "/v1/products/review-queue"));
    expect(q.total).toBe(got.needs_review);

    // again: nothing left to do
    const again = await json(await call("POST", path));
    expect(again).toMatchObject({ created: 0, linked: 0, lines: [] });

    // a confirmed receipt loads too; the line that already links through its alias is left alone
    const old = await confirmed(w, shop, [["AH BIO MELK", 139], ["BROOD", 210], ["TOTAAL", 349]], "2026-10-02T10:00:00Z");
    const o = await json(await call("POST", `/v1/receipts/${old.id}/load-products`));
    expect(o.confirmed).toBe(true);
    expect(o.created).toBe(1);
    expect(o.lines.find((l: P) => l.action === "created").product_name).toBe("Brood");
    expect(o.lines.find((l: P) => l.action === "linked").product_name).toBe("AH Bio Melk");
  });

  it("refuses a receipt that is still being read or failed", async () => {
    const { w, call, shop } = await setup();
    const pending = await seedReceipt(w, shop, [{ text: "FANTA", cents: 325 }], { status: "pending" });
    const failed = await seedReceipt(w, shop, [{ text: "FANTA", cents: 325 }], { status: "failed" });
    expect((await call("POST", `/v1/receipts/${pending.id}/load-products`)).status).toBe(409);
    expect((await call("POST", `/v1/receipts/${failed.id}/load-products`)).status).toBe(409);
    expect(await count(w, "SELECT COUNT(*) AS n FROM products")).toBe(0);
  });

  it("links OCR-junk twins to the clean product, never merges near matches silently, and flags odd names", async () => {
    const { w, call, shop } = await setup();
    const a = await confirmed(w, shop, [["AH ZALMFILET", 499], ["ARLA BIO HALFV. MELK", 189], ["AH BIO MELK", 139], ["AH BIO SAP", 249]], "2026-10-01T10:00:00Z");
    const b = await confirmed(w, shop, [["HHTHN AH ZALMFILET", 499], ["ARLA MELK", 179], ["NUNNUNONNTT BIO ZON OLIE", 300]], "2026-10-02T10:00:00Z");
    for (const r of [a, b]) expect((await call("POST", `/v1/receipts/${r.id}/load-products`)).status).toBe(200);
    const [pa, pb] = await inHousehold(w, (h) => [a.lineIds[0], b.lineIds[0]].map((id) => h.db.one<{ product_id: number }>("SELECT product_id FROM receipt_lines WHERE id = ?", id!)!.product_id));
    expect(pa).toBe(pb);
    expect(await idByName(w, "AH Zalmfilet")).toBe(pa);

    const near = (await json(await call("GET", "/v1/products/review-queue?reason=near_match"))).items.find((i: P) => i.product.name === "Arla Melk");
    expect(near.suggested_merge.name).toBe("Arla Bio Halfv. Melk");
    expect(near.source_line_count).toBe(1);
    expect(near.source_lines[0].raw_text).toBe("ARLA MELK");
    const odd = await json(await call("GET", "/v1/products/review-queue?reason=odd_name"));
    expect(odd.items.map((i: P) => i.product.name)).toEqual(["Nunnunonntt Bio Zon Olie"]);
    expect(await count(w, "SELECT COUNT(*) AS n FROM products WHERE name IN ('AH Bio Melk', 'AH Bio Sap')")).toBe(2); // not the same product
  });
});

describe("review queue, merge, undo, split", () => {
  async function twoMilks() {
    const s = await setup();
    const a = await confirmed(s.w, s.shop, [["ARLA BIO HALFV. MELK", 189]], "2026-10-01T10:00:00Z");
    const b = await confirmed(s.w, s.shop, [["ARLA MELK", 179]], "2026-10-02T10:00:00Z");
    for (const r of [a, b]) await s.call("POST", `/v1/receipts/${r.id}/load-products`);
    return { ...s, a, b };
  }

  it("lists counts only, merges a near match, undoes it with the review state restored", async () => {
    const { w, call } = await twoMilks();
    const cheap = await json(await call("GET", "/v1/products/review-queue?limit=0"));
    expect(cheap.total).toBeGreaterThan(0);
    expect(cheap.items).toEqual([]);
    expect(cheap.counts).toHaveProperty("near_match");
    expect(Object.keys(cheap.counts)).toHaveLength(6);

    const card = (await json(await call("GET", "/v1/products/review-queue?reason=near_match"))).items[0];
    expect(card.product.created_via).toBe("receipt");
    expect(card.product.needs_review).toBe(true);

    const rec = await call("POST", `/v1/products/${card.product.id}/review`, { action: "merge" });
    expect(rec.status).toBe(200);
    const res = await json(rec);
    expect(res.kind).toBe("merge");
    expect(res.product.id).toBe(card.suggested_merge.product_id);
    expect(res.merged_away.id).toBe(card.product.id);
    expect((await call("POST", `/v1/products/${card.product.id}/review`, { action: "accept" })).status).toBe(404);

    const u = await call("POST", `/v1/product-merges/${res.merge_id}/undo`);
    expect(u.status).toBe(200);
    const un = await json(u);
    expect(un).toMatchObject({ kind: "merge", lines_skipped: 0 });
    expect(un.product.id).toBe(card.product.id);
    expect(un.product.needs_review).toBe(true);
    expect(un.product.review_reason).toBe("near_match");
    expect(un.product.suggested_merge).toBeTruthy();
    expect((await call("POST", `/v1/product-merges/${res.merge_id}/undo`)).status).toBe(409);
    expect(await count(w, "SELECT COUNT(*) AS n FROM products WHERE deleted_at IS NOT NULL")).toBe(0);
  });

  it("merge then undo restores the data exactly", async () => {
    const { w, call } = await twoMilks();
    const arla = await idByName(w, "Arla Melk"), bio = await idByName(w, "Arla Bio Halfv. Melk");
    await inHousehold(w, (h) => {
      h.db.run("UPDATE products SET brand='Arla', net_quantity=1000, net_unit='ml', off_code='x1' WHERE id=?", arla);
      h.db.run("INSERT INTO nutrition (product_id, per, energy_kcal, source) VALUES (?, '100ml', 46, 'manual')", arla);
    });
    const dump = () => inHousehold(w, (h) => JSON.stringify([
      h.db.all("SELECT * FROM products ORDER BY id"), h.db.all("SELECT id, product_id FROM receipt_lines ORDER BY id"),
      h.db.all("SELECT * FROM product_aliases ORDER BY id"), h.db.all("SELECT * FROM nutrition ORDER BY product_id"),
    ]));
    const before = await dump();
    const res = await json(await call("POST", `/v1/products/${arla}/merge`, { into_product_id: bio }));
    expect(res.product.id).toBe(bio);
    expect(res.merged_away.id).toBe(arla);
    expect(res.lines_moved).toBeGreaterThan(0);
    expect(res.product.brand).toBe("Arla");
    expect(res.product.net_quantity).toBe(1000);
    expect(res.product.nutrition.energy_kcal).toBe(46);
    expect(await count(w, `SELECT COUNT(*) AS n FROM receipt_lines WHERE product_id = ${arla}`)).toBe(0);
    const un = await json(await call("POST", `/v1/product-merges/${res.merge_id}/undo`));
    expect(un.lines_restored).toBe(res.lines_moved);
    expect(await dump()).toBe(before);
  });

  it("skips relinked lines on undo and refuses an undo after 30 days", async () => {
    const { w, call } = await twoMilks();
    const arla = await idByName(w, "Arla Melk"), bio = await idByName(w, "Arla Bio Halfv. Melk");
    const m1 = await json(await call("POST", `/v1/products/${arla}/merge`, { into_product_id: bio }));
    const lineId = await inHousehold(w, (h) => {
      const id = (JSON.parse(h.db.one<{ line_ids: string }>("SELECT line_ids FROM product_merges WHERE id = ?", m1.merge_id)!.line_ids) as number[])[0]!;
      h.db.run("INSERT INTO products (name, created_at, updated_at) VALUES ('Other', 'x', 'x')");
      h.db.run("UPDATE receipt_lines SET product_id = (SELECT MAX(id) FROM products) WHERE id = ?", id);
      return id;
    });
    expect(lineId).toBeGreaterThan(0);
    expect((await json(await call("POST", `/v1/product-merges/${m1.merge_id}/undo`))).lines_skipped).toBe(1);
    const m2 = await json(await call("POST", `/v1/products/${arla}/merge`, { into_product_id: bio }));
    await inHousehold(w, (h) => h.db.run("UPDATE product_merges SET created_at = '2026-01-01T00:00:00Z' WHERE id = ?", m2.merge_id));
    expect((await call("POST", `/v1/product-merges/${m2.merge_id}/undo`)).status).toBe(409);
  });

  it("refuses different barcodes and self merges, requires into_product_id", async () => {
    const { w, call } = await twoMilks();
    const a = await idByName(w, "Arla Melk"), b = await idByName(w, "Arla Bio Halfv. Melk");
    await inHousehold(w, (h) => { h.db.run("UPDATE products SET barcode='8711111111111' WHERE id=?", a); h.db.run("UPDATE products SET barcode='8722222222222' WHERE id=?", b); });
    const rec = await call("POST", `/v1/products/${a}/merge`, { into_product_id: b });
    expect(rec.status).toBe(409);
    expect((await json(rec)).title).toBe("These two have different barcodes.");
    expect((await call("POST", `/v1/products/${a}/merge`, { into_product_id: a })).status).toBe(422);
    expect((await call("POST", `/v1/products/${a}/merge`, {})).status).toBe(400);
    expect((await call("POST", `/v1/products/${a}/merge`, { into_product_id: 9999 })).status).toBe(404);
  });

  it("accepts with a category and name, keeps separate, discards and undoes a discard", async () => {
    const { w, call } = await twoMilks();
    const odd = await confirmed(w, (await inHousehold(w, (h) => h.db.one<{ id: number }>("SELECT id FROM shops LIMIT 1")!.id)), [["SPLURGE DOODAD", 100], ["GLORP WIBBLE", 100]], "2026-10-03T10:00:00Z");
    await call("POST", `/v1/receipts/${odd.id}/load-products`);
    const noCat = (await json(await call("GET", "/v1/products/review-queue?reason=no_category"))).items;
    expect(noCat.length).toBeGreaterThan(0);
    const cat = (await json<P[]>(await call("GET", "/v1/categories")).catch(() => []))[0]?.id ?? await inHousehold(w, (h) => h.db.one<{ id: number }>("SELECT id FROM categories LIMIT 1")!.id);
    const p = noCat[0].product;
    const acc = await json(await call("POST", `/v1/products/${p.id}/review`, { action: "accept", category_id: cat, name: "My new name" }));
    expect(acc.product).toMatchObject({ name: "My new name", category_id: cat, category_source: "manual", needs_review: false });
    expect((await call("POST", `/v1/products/${p.id}/review`, { action: "accept" })).status).toBe(409);
    expect((await call("POST", `/v1/products/${p.id}/review`, { action: "bogus" })).status).toBe(409); // no longer in the queue wins

    const near = (await json(await call("GET", "/v1/products/review-queue?reason=near_match"))).items[0];
    const keep = await call("POST", `/v1/products/${near.product.id}/review`, { action: "keep_separate" });
    expect(keep.status).toBe(200);
    expect(await count(w, "SELECT COUNT(*) AS n FROM product_distinct")).toBe(1);
    expect((await call("GET", "/v1/products/review-queue?reason=bogus")).status).toBe(422);

    // discard the first remaining queue item, then undo it
    const left = (await json(await call("GET", "/v1/products/review-queue"))).items[0].product.id as number;
    const before = await inHousehold(w, (h) => JSON.stringify(h.db.all("SELECT id, product_id FROM receipt_lines ORDER BY id")));
    const d = await json(await call("POST", `/v1/products/${left}/review`, { action: "discard" }));
    expect(d.kind).toBe("discard");
    expect(d.lines_unlinked).toBeGreaterThan(0);
    expect((await call("POST", `/v1/products/${left}/review`, { action: "discard" })).status).toBe(404);
    // a discarded product is not brought back by loading its receipt again
    const rid = await inHousehold(w, (h) => h.db.one<{ receipt_id: number }>("SELECT receipt_id FROM product_merges m, receipt_lines l WHERE l.id = json_extract(m.line_ids, '$[0]') AND m.id = ?", d.discard_id)!.receipt_id);
    const reload = await json(await call("POST", `/v1/receipts/${rid}/load-products`));
    expect(reload.created).toBe(0);
    expect(reload.lines.some((l: P) => l.skip_reason === "discarded")).toBe(true);
    const un = await json(await call("POST", `/v1/product-merges/${d.discard_id}/undo`));
    expect(un).toMatchObject({ kind: "discard", lines_skipped: 0 });
    expect(un.product.id).toBe(left);
    expect(await inHousehold(w, (h) => JSON.stringify(h.db.all("SELECT id, product_id FROM receipt_lines ORDER BY id")))).toBe(before);

    // a product made by hand cannot be discarded
    const manual = await json(await call("POST", "/v1/products", { name: "Mine" }));
    await inHousehold(w, (h) => h.db.run("UPDATE products SET needs_review = 1, review_reason = 'odd_name' WHERE id = ?", manual.id));
    expect((await call("POST", `/v1/products/${manual.id}/review`, { action: "discard" })).status).toBe(422);
  });

  it("splits a line into its own product and undoes it", async () => {
    const { w, call, shop } = await setup();
    const r = await confirmed(w, shop, [["FANTA", 325], ["TOTAAL", 325]], "2026-10-01T10:00:00Z");
    await call("POST", `/v1/receipts/${r.id}/load-products`);
    const orig = await idByName(w, "Fanta");
    const sp = await call("POST", `/v1/lines/${r.lineIds[0]}/split-product`, { name: "Fanta Orange" });
    expect(sp.status).toBe(201);
    const s = await json(sp);
    expect(s).toMatchObject({ kind: "split", lines_moved: 1 });
    expect(s.product).toMatchObject({ name: "Fanta Orange", created_via: "manual", needs_review: false });
    expect(await count(w, `SELECT COUNT(*) AS n FROM receipt_lines WHERE product_id = ${s.product.id}`)).toBe(1);
    expect((await call("POST", `/v1/product-merges/${s.merge_id}/undo`)).status).toBe(200);
    expect(await count(w, `SELECT COUNT(*) AS n FROM receipt_lines WHERE product_id = ${orig}`)).toBe(1);
    expect(await count(w, `SELECT COUNT(*) AS n FROM receipt_lines WHERE product_id = ${s.product.id}`)).toBe(0);
    expect((await call("POST", "/v1/lines/999999/split-product")).status).toBe(404);
    expect((await call("POST", `/v1/lines/${r.lineIds[1]}/split-product`)).status).toBe(422); // a total, not an item
  });
});

describe("barcode create", () => {
  it("creates from Open Food Facts, is idempotent, makes minimal and degrades when OFF is down", async () => {
    const { w, call } = await setup();
    const code = "8710400000017";
    const rec = await call("POST", `/v1/barcodes/${code}/product`);
    expect(rec.status).toBe(201);
    const m = await json(rec);
    expect(m).toMatchObject({ status: "created", created_now: true, off_status: "found", merge_suggestion: null });
    expect(m.product).toMatchObject({ created_via: "barcode", barcode: code, name: "Halfvolle melk", brand: "AH", net_quantity: 1500, net_unit: "ml" });
    expect(m.product.has_image).toBe(true);
    expect(m.product.nutrition.source).toBe("openfoodfacts");
    expect(m.product.category_id).toBeTruthy(); // en:dairies -> Dairy

    const again = await call("POST", `/v1/barcodes/${code}/product`);
    expect(again.status).toBe(200);
    const a = await json(again);
    expect(a).toMatchObject({ status: "known", created_now: false, merge_suggestion: null, unmatched_lines: [] });
    expect(a).not.toHaveProperty("off_status");

    const min = await call("POST", "/v1/barcodes/8719999999999/product");
    const mm = await json(min);
    expect(min.status).toBe(201);
    expect(mm).toMatchObject({ status: "created_minimal", off_status: "not_found" });
    expect(mm.product.name).toBe("Unknown product 9999");
    expect((await call("POST", "/v1/barcodes/123/product")).status).toBe(422);

    // the queue shows it; refresh on a product OFF does not know keeps it minimal
    const q = await json(await call("GET", "/v1/products/review-queue?reason=barcode_minimal"));
    expect(q.items).toHaveLength(1);
    const rf = await call("POST", `/v1/products/${q.items[0].product.id}/refresh`);
    expect(rf.status).toBe(200);
    expect((await json(rf)).off_status).toBe("not_found");
    expect((await call("POST", `/v1/products/${await idByName(w, "Halfvolle melk")}/refresh`)).status).toBe(200);

    // OFF is down: a placeholder product, a retry job, reason barcode_off_unavailable
    const down = await json(await call("POST", "/v1/barcodes/8710400000099/product"));
    expect(down).toMatchObject({ status: "created_minimal", off_status: "unavailable" });
    expect(down.product.review_reason).toBe("barcode_off_unavailable");
    expect(await count(w, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'off_refresh' AND status = 'queued'")).toBe(1);
    await drain(w, { force: true }); // the retry is still down: it queues itself again, up to 5 tries
    expect(await count(w, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'off_refresh' AND status = 'queued'")).toBe(1);
  });

  it("suggests merging with a receipt-born product of the same name", async () => {
    const { w, call, shop } = await setup();
    const r = await confirmed(w, shop, [["HALFVOLLE MELK", 129]], "2026-10-01T10:00:00Z");
    await call("POST", `/v1/receipts/${r.id}/load-products`);
    const m = await json(await call("POST", "/v1/barcodes/8710400000017/product"));
    expect(m.merge_suggestion).toMatchObject({ name: "Halfvolle Melk" });
    expect(m.product.review_reason).toBe("barcode_name_match");
    expect(m.product.suggested_merge.name).toBe("Halfvolle Melk");
    expect(m.unmatched_lines).toEqual([]);
  });
});

describe("backfill", () => {
  it("previews with a dry run, honours the skip list, then loads everything once", async () => {
    const { w, call, shop } = await setup();
    const r1 = await confirmed(w, shop, [["AH MELK", 129], ["FANTA", 325], ["TOTAAL", 454]], "2026-10-01T10:00:00Z");
    const r2 = await confirmed(w, shop, [["KAAS", 400], ["TOTAAL", 400]], "2026-10-02T10:00:00Z");
    const path = "/v1/products/autopopulate/backfill";

    await inHousehold(w, (h) => setAutoEnabled(h, false));
    expect((await call("POST", path, { dry_run: true })).status).toBe(409);
    await inHousehold(w, (h) => setAutoEnabled(h, true));

    const idle = await json(await call("GET", path));
    expect(idle).toMatchObject({ state: "idle", eligible_receipts: 2, created_names: [] });

    const started = await call("POST", path, { dry_run: true, skip_receipt_ids: [r2.id] });
    expect(started.status).toBe(202);
    expect((await json(started)).job_id).toBeGreaterThan(0);
    await drain(w);
    // starting while one runs is refused (state forced: the alarm may finish a real job at any moment)
    await inHousehold(w, (h) => h.db.run("UPDATE settings SET value = replace(value, 'done', 'running') WHERE key = 'autopop_backfill_state'"));
    expect((await call("POST", path)).status).toBe(409);
    await inHousehold(w, (h) => h.db.run("UPDATE settings SET value = replace(value, 'running', 'done') WHERE key = 'autopop_backfill_state'"));
    const pre = await json(await call("GET", path));
    expect(pre).toMatchObject({ state: "done", dry_run: true, created: 2, receipts_total: 1, receipts_done: 1 });
    expect(pre.created_names.sort()).toEqual(["AH Melk", "Fanta"]);
    expect(await count(w, "SELECT COUNT(*) AS n FROM products")).toBe(0);

    await call("POST", path, { skip_receipt_ids: [r2.id] });
    await drain(w);
    const real = await json(await call("GET", path));
    expect(real).toMatchObject({ state: "done", dry_run: false, created: 2, eligible_receipts: 1 });
    expect(await count(w, "SELECT COUNT(*) AS n FROM products WHERE created_via = 'backfill'")).toBe(2);
    expect(await count(w, `SELECT COUNT(*) AS n FROM receipt_lines WHERE receipt_id = ${r2.id} AND product_id IS NOT NULL`)).toBe(0);

    // twice: nothing new; the left-out receipt can still be loaded on purpose
    await call("POST", path, { skip_receipt_ids: [r2.id] });
    await drain(w);
    expect(await json(await call("GET", path))).toMatchObject({ state: "done", created: 0, linked: 0 });
    expect((await json(await call("POST", `/v1/receipts/${r2.id}/load-products`))).created).toBe(1);
    expect(r1.id).toBeGreaterThan(0);
  });

  it("works through many receipts in several chunks", async () => {
    const { w, call, shop } = await setup();
    for (let i = 0; i < 7; i++) await confirmed(w, shop, [[`PRODUCT${"ABCDEFG"[i]} KAAS${"XYZWVUT"[i]}`, 100]], `2026-10-0${i + 1}T10:00:00Z`);
    await call("POST", "/v1/products/autopopulate/backfill", {});
    await drain(w);
    const st = await json(await call("GET", "/v1/products/autopopulate/backfill"));
    expect(st).toMatchObject({ state: "done", receipts_total: 7, receipts_done: 7 });
    expect(st.created + st.linked).toBe(7);
  });
});
