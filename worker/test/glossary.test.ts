import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { api, env, newWorld, type World } from "./helpers";
import type { Household } from "../src/household";
import { retranslate } from "../src/glossary/english";
import { Glossary, StatusDictionary, StatusMissing, StatusPartial, resultOk, resultStatus, translate } from "../src/glossary/translate";

// ---- the translate package ------------------------------------------------------------------

describe("translate", () => {
  it("translates Dutch grocery names", () => {
    const cases: Record<string, string> = {
      "Halfvolle melk": "Semi-skimmed milk", Volkorenbrood: "Wholemeal bread", Kipfilet: "Chicken breast",
      Kippensoep: "Chicken soup", "Jonge kaas": "Young cheese", "Gouda jong 48+": "Gouda young 48+", "Zure room": "Sour cream",
      "Scharreleieren 10 st": "Free-range eggs 10 pieces", "Appels Elstar": "Apples Elstar", Bananen: "Bananas",
      Worteltjes: "Baby carrots", "Gerookte zalm": "Smoked salmon", Rundergehakt: "Beef mince", "Wc papier 8 rollen": "Toilet paper 8 rolls",
      "Haverdrank barista": "Oat drink barista", "Crème fraîche": "Crème fraîche", "Biologische volle yoghurt": "Organic whole yoghurt",
      Tomatensoep: "Tomato soup", Aardbeienjam: "Strawberry jam", Pindakaas: "Peanut butter",
      "ah halfvol melk 1,5l": "Ah semi-skimmed milk 1,5l", "AH HALFV MELK 1,5L": "AH semi-skimmed milk 1,5L", "Kaas, jong": "Cheese, young",
    };
    for (const [input, want] of Object.entries(cases)) {
      const got = translate(input);
      expect(got.text, input).toBe(want);
      expect(resultOk(got), input).toBe(true);
    }
  });

  it("passes unknown words through", () => {
    const r = translate("Unox Cup-a-Soup");
    expect(resultOk(r)).toBe(false);
    expect(r.known).toBe(0);
    expect(r.text).toBe("Unox Cup-a-Soup");
  });

  it("reports spans in UTF-16 offsets and status", () => {
    const r = translate("Calvé pindakaas met Calvé saus");
    expect(resultStatus(r)).toBe(StatusPartial);
    expect(r.text).toBe("Calvé peanut butter with Calvé sauce");
    expect(r.unknown).toEqual([{ word: "Calvé", key: "calve", start: 0, end: 5 }, { word: "Calvé", key: "calve", start: 25, end: 30 }]);
    expect(r.unknownInput[1]).toMatchObject({ start: 20, end: 25 });
    const m = translate("Unox Knorr");
    expect(resultStatus(m)).toBe(StatusMissing);
    expect(m.unknownInput.length).toBe(2);
    expect(resultStatus(translate("7UP 330ml"))).toBe(StatusDictionary);
  });

  it("applies user terms over the built-in glossary", () => {
    const g = new Glossary();
    expect(resultStatus(g.translate("Appels Elstar"))).toBe(StatusPartial);
    const pre = g.translateWith("Appels Elstar", "elstar", { english: "", keepAsIs: true });
    expect(resultStatus(pre)).toBe(StatusDictionary);
    expect(pre.text).toBe("Apples Elstar");
    expect(resultStatus(g.translate("Appels Elstar"))).toBe(StatusPartial); // preview must not persist

    g.set({ Calvé: { english: "Calvé brand", keepAsIs: false }, jonagold: { english: "", keepAsIs: true }, melk: { english: "moo juice", keepAsIs: false } });
    expect(g.translate("Calvé pindakaas")).toMatchObject({ text: "Calvé brand peanut butter", complete: true });
    expect(g.translate("Appels Jonagold")).toMatchObject({ text: "Apples Jonagold", complete: true });
    expect(g.translate("Halfvolle melk").text).toBe("Semi-skimmed moo juice");
    expect(g.translate("Karnemelk").text).toBe("Buttermilk");
  });

  it("keeps input offsets through abbreviations", () => {
    const r = translate("AH HALFV MELK XYZQ");
    expect(r.text).toBe("AH semi-skimmed milk XYZQ");
    expect(r.unknownInput.length).toBe(2);
    expect(r.unknownInput[1]).toMatchObject({ start: 14, end: 18 });
  });

  it("knows real receipt words", () => {
    const want: Record<string, string> = {
      "KIP POTEN": "chicken legs", TIJM: "thyme", DILLE: "dill", CITROENGRAS: "lemongrass", BOOMGAARDSAP: "orchard juice",
      "KALFSPOTEN GEBRADEN": "veal legs roasted", "AVOCADO VERPAKT": "avocado packed", "GEMBER LOS": "ginger loose",
      "PETERSELIE KRUL": "parsley curly", "ZAKJE KERRIE": "bag curry", WINTERPEEN: "winter carrot", "KIKKOMAN SOJASAUS": "kikkoman soy sauce",
      ROZEMARIJN: "rosemary", BOSUI: "spring onion",
    };
    for (const [dutch, en] of Object.entries(want)) expect(translate(dutch).text.toLowerCase(), dutch).toBe(en);
    for (const name of ["KIP POTEN", "TIJM", "DILLE", "CITROENGRAS", "KIKKOMAN SOJASAUS", "ROZEMARIJN", "BOSUI", "COCA-COLA", "FANTA", "MAGGI HOT"]) {
      expect(resultOk(translate(name)), name).toBe(true);
    }
  });

  it("keeps glossaries independent", () => {
    const a = new Glossary(), b = new Glossary();
    a.set({ blorptaart: { english: "blorp pie", keepAsIs: false } });
    expect(a.translate("Blorptaart").text.toLowerCase()).toBe("blorp pie");
    expect(b.translate("Blorptaart").known).toBe(0);
    expect(translate("Blorptaart").known).toBe(0);
  });
});

// ---- the glossary endpoints -----------------------------------------------------------------

async function inDb<T>(w: World, fn: (db: Household["db"]) => T): Promise<T> {
  const stub = env.HOUSEHOLD.get(env.HOUSEHOLD.idFromName("h:" + w.householdId));
  return runInDurableObject(stub, (h: Household) => fn(h.db));
}

/** A product as the products module creates it: automatic English name from the dictionary unless given. */
async function product(w: World, name: string, nameEn?: string): Promise<number> {
  return inDb(w, (db) => {
    const id = db.insert("INSERT INTO products (name, name_en, name_en_source, created_at, updated_at) VALUES (?, ?, ?, 't', 't')", name, nameEn ?? null, nameEn ? "manual" : null);
    retranslate(db);
    return id;
  });
}

const getProduct = (w: World, id: number) =>
  inDb(w, (db) => db.one<{ name_en: string | null; name_en_source: string | null }>("SELECT name_en, name_en_source FROM products WHERE id = ?", id)!);

describe("glossary endpoints", () => {
  it("teaches words, previews, lists and forgets", async () => {
    const w = await newWorld(), call = api(w);
    const appels = await product(w, "Appels Elstar");
    const sap = await product(w, "Elstar sap");
    await product(w, "Calvé pindakaas");
    await product(w, "Unox Knorr");
    const manual = await product(w, "Elstar handpeer", "Hand pear");
    expect(await getProduct(w, appels)).toEqual({ name_en: "Apples Elstar", name_en_source: "dictionary" });

    // last purchase shop shows in the queue
    await inDb(w, (db) => {
      const shop = db.insert("INSERT INTO shops (name, created_at, updated_at) VALUES ('Lidl', 't', 't')");
      const r = db.insert(
        "INSERT INTO receipts (shop_id, purchased_at, image_path, image_sha256, status, confirmed_at, created_at, updated_at) VALUES (?, '2026-10-01T00:00:00Z', 'p', 's', 'ok', 't', '2026-10-01T00:00:00Z', 't')", shop);
      db.run("INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, line_total_cents, product_id) VALUES (?, 1, 'APPELS ELSTAR', 'x', 'item', 1, 'pc', 249, ?)", r, appels);
      db.run("INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, line_total_cents) VALUES (?, 2, 'ELSTAR TAART', 'x', 'item', 1, 'pc', 399)", r);
    });

    // the queue: totals from the server, words ranked by products
    const todo = (await (await call("GET", "/v1/translations/todo")).json()) as any;
    expect(todo.totals).toEqual({ words_left: 4, products_left: 4 });
    expect(todo.words[0]).toMatchObject({ key: "elstar", products: 2, lines: 1 });
    expect(todo.words[0].examples.length).toBe(2);
    expect(todo.products[0]).toMatchObject({ id: appels, shop_name: "Lidl", name_en_status: "partial" });
    expect(todo.products[0].name_en_unknown[0]).toMatchObject({ key: "elstar", start: 7, end: 13 });
    const lim = (await (await call("GET", "/v1/translations/todo?limit=1")).json()) as any;
    expect(lim.words.length).toBe(1);
    expect(lim.totals.words_left).toBe(4);
    expect((await call("GET", "/v1/translations/todo?limit=0")).status).toBe(400);

    // preview: nothing saved
    const pre = (await (await call("POST", "/v1/glossary/preview", { dutch: "Elstar", keep_as_is: true })).json()) as any;
    expect(pre.products_affected).toBe(2);
    expect(pre.examples[0].status_after).toBe("dictionary");
    expect(await getProduct(w, appels)).toEqual({ name_en: "Apples Elstar", name_en_source: "dictionary" });

    // teach (keep as is): both leave the queue, the manual one is untouched
    const tr = (await (await call("PUT", "/v1/glossary/Elstar", { keep_as_is: true })).json()) as any;
    expect(tr).toMatchObject({ products_updated: 2, previous: null, term: { dutch: "elstar", keep_as_is: true, products_count: 3 } });
    expect(tr.term.english).toBeUndefined();
    expect((await getProduct(w, sap)).name_en).toBe("Elstar juice");
    expect((await getProduct(w, manual)).name_en).toBe("Hand pear");

    // re-teaching returns the previous value; undo restores it exactly
    const tr2 = (await (await call("PUT", "/v1/glossary/elstar", { english: "Elstar apple" })).json()) as any;
    expect(tr2.previous).toEqual({ keep_as_is: true });
    expect(tr2.products_updated).toBe(2);
    expect((await getProduct(w, appels)).name_en).toBe("Apples Elstar apple");
    const undo = (await (await call("PUT", "/v1/glossary/elstar", { keep_as_is: true })).json()) as any;
    expect(undo.products_updated).toBe(2);

    // list with counts; delete goes back to built-in behaviour
    const terms = (await (await call("GET", "/v1/glossary")).json()) as any[];
    expect(terms.length).toBe(1);
    expect(terms[0].products_count).toBe(3);
    const del = (await (await call("DELETE", "/v1/glossary/elstar")).json()) as any;
    expect(del).toEqual({ products_updated: 2 });
    expect((await getProduct(w, appels)).name_en).toBe("Apples Elstar");
    expect((await call("DELETE", "/v1/glossary/elstar")).status).toBe(404);

    // validation
    expect((await call("PUT", "/v1/glossary/" + encodeURIComponent("two words"), { english: "x" })).status).toBe(400);
    expect((await call("PUT", "/v1/glossary/unox", { english: " " })).status).toBe(400);
    expect((await call("PUT", "/v1/glossary/123", { english: "x" })).status).toBe(400);

    // live preview endpoint
    const tp = (await (await call("GET", "/v1/translate?text=" + encodeURIComponent("Calvé pindakaas"))).json()) as any;
    expect(tp).toMatchObject({ status: "partial", english: "Calvé peanut butter" });
    expect(tp.unknown.length).toBe(1);
    const missing = (await (await call("GET", "/v1/translate?text=Unox%20Knorr")).json()) as any;
    expect(missing.status).toBe("missing");
    expect(missing.english).toBeUndefined();
    expect((await call("GET", "/v1/translate")).status).toBe(400);
  });

  it("keeps taught words per household", async () => {
    const a = await newWorld("ga"), b = await newWorld("gb");
    await api(a)("PUT", "/v1/glossary/blorptaart", { english: "blorp pie" });
    const t = (await (await api(a)("GET", "/v1/translate?text=Blorptaart")).json()) as any;
    expect(t.english.toLowerCase()).toBe("blorp pie");
    const tb = (await (await api(b)("GET", "/v1/translate?text=Blorptaart")).json()) as any;
    expect(tb.status).toBe("missing");
  });
});
