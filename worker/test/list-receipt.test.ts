import { describe, expect, it } from "vitest";
import { api, newWorld } from "./helpers";
import { addCategory, addItem, addProduct, addReceipt, addShop, inDb, listService, type SeedLine } from "./list-helpers";
import { RECENT_DAYS, reconcileList, revertList, ListService } from "../src/list";
import type { Db } from "../src/db";
import { ts } from "../src/db";

type J = Record<string, any>;
const DAY = 86400_000;
const stampAgo = (days: number, from = Date.now()) => ts(new Date(from - days * DAY));

/** A confirmed ok receipt bought `daysAgo` days before it was confirmed (confirmed now). */
function confirmed(db: Db, shop: number, daysAgo: number, lines: SeedLine[]) {
  return addReceipt(db, shop, stampAgo(daysAgo), lines, { confirmed: ts(new Date()) });
}
async function world() {
  const w = await newWorld();
  return { w, call: api(w) };
}
const items = (db: Db) => Object.fromEntries(listService(db).list(true).map((i) => [i.text, i]));

describe("confirming a receipt checks the list (Go list_receipt_test.go)", () => {
  it("checks, suggests, accepts, dismisses and undoes (TestConfirmChecksPlannedItems)", async () => {
    const { w, call } = await world();
    const { rid, milk } = await inDb(w, (db) => {
      const shop = addShop(db, "AH");
      const milk = addProduct(db, "Arla melk");
      const s = listService(db);
      s.add({ ...blank(), productId: milk });
      for (const text of ["yoghurt", "havermout bio", "pepper"]) s.add({ ...blank(), text });
      const [rid] = confirmed(db, shop, 0, [
        { raw: "ARLA MELK", total: 129, product: milk }, { raw: "AH HAVERMOUT", total: 210 }, { raw: "YOGHURT VOL", total: 150 },
      ]);
      const res = reconcileList(db, rid);
      expect(res.checked.map((i) => i.text).sort()).toEqual(["Arla melk", "yoghurt"]);
      expect(res.suggestions).toHaveLength(1);
      expect(res.suggestions[0]).toMatchObject({ itemText: "havermout bio", reason: "match", lineText: "AH HAVERMOUT" });
      const it = items(db);
      expect(it["Arla melk"]).toMatchObject({ check_source: "receipt", checked_receipt_id: rid });
      expect(it["Arla melk"].checked_line_id).not.toBeNull();
      expect(it["yoghurt"].checked_at).not.toBeNull();
      expect(it["havermout bio"].checked_at).toBeNull();
      expect(it["pepper"].checked_at).toBeNull();
      // idempotent: a second reconcile of the same receipt changes nothing
      expect(reconcileList(db, rid).checked).toEqual([]);
      return { rid, milk };
    });
    expect(milk).toBeGreaterThan(0);

    const list: J[] = await (await call("GET", "/v1/list/suggestions")).json();
    expect(list).toHaveLength(1);
    expect(list[0].line_text).toBe("AH HAVERMOUT");
    const changes: J = await (await call("GET", `/v1/list/changes?since=${encodeURIComponent(stampAgo(1 / 24))}`)).json();
    expect(changes.suggestions).toHaveLength(1);
    expect(changes.items.filter((i: J) => i.checked_at)).toHaveLength(2);

    const sid = list[0].id;
    const acc: J = await (await call("POST", `/v1/list/suggestions/${sid}/accept`)).json();
    expect(acc).toMatchObject({ check_source: "receipt", text: "havermout bio" });
    expect((await call("POST", `/v1/list/suggestions/${sid}/accept`)).status).toBe(200);
    expect((await call("POST", `/v1/list/suggestions/${sid}/dismiss`)).status).toBe(409);
    expect((await call("POST", "/v1/list/suggestions/9999/accept")).status).toBe(404);

    const und: J = await (await call("POST", `/v1/receipts/${rid}/list-checks/undo`)).json();
    expect(und.restored).toHaveLength(3);
    for (const it of (await (await call("GET", "/v1/list?include_checked=true")).json()) as J[]) expect(it.checked_at).toBeUndefined();
    expect(((await (await call("POST", `/v1/receipts/${rid}/list-checks/undo`)).json()) as J).restored).toEqual([]);
    // re-confirming the same receipt must not re-check what the user undid
    await inDb(w, (db) => expect(reconcileList(db, rid).checked).toEqual([]));
    expect((await call("POST", "/v1/receipts/9999/list-checks/undo")).status).toBe(404);
  });

  it("keeps a dismissed suggestion dismissed (TestDismissedSuggestionStaysDismissed)", async () => {
    const { w, call } = await world();
    const rid = await inDb(w, (db) => {
      const shop = addShop(db, "AH");
      listService(db).add({ ...blank(), text: "havermout bio" });
      const [rid] = confirmed(db, shop, 0, [{ raw: "AH HAVERMOUT", total: 210 }]);
      expect(reconcileList(db, rid).suggestions).toHaveLength(1);
      return rid;
    });
    const sid = ((await (await call("GET", "/v1/list/suggestions")).json()) as J[])[0].id;
    for (let i = 0; i < 2; i++) expect((await call("POST", `/v1/list/suggestions/${sid}/dismiss`)).status).toBe(204);
    expect((await call("POST", `/v1/list/suggestions/${sid}/accept`)).status).toBe(409);
    await inDb(w, (db) => expect(reconcileList(db, rid).suggestions).toEqual([]));
    expect(await (await call("GET", "/v1/list/suggestions")).json()).toEqual([]);
  });

  it("keeps the item open for a partial quantity (TestPartialQuantityKeepsItemOpen)", async () => {
    const { w, call } = await world();
    await inDb(w, (db) => {
      const shop = addShop(db, "AH");
      const milk = addProduct(db, "Arla melk");
      const s = listService(db);
      s.add({ ...blank(), productId: milk, qty: 3, note: "voor de koffie" });
      const [rid] = confirmed(db, shop, 0, [{ raw: "ARLA MELK", total: 129, product: milk }]);
      const res = reconcileList(db, rid);
      expect([res.checked.length, res.reduced.length]).toEqual([0, 1]);
      let it = items(db)["Arla melk"];
      expect([it.checked_at, it.qty, it.note]).toEqual([null, 2, "voor de koffie · 1 of 3 bought"]);
      reconcileList(db, rid);
      expect(items(db)["Arla melk"].qty).toBe(2); // the same receipt again takes nothing more
      s.undoReceipt(rid);
      it = items(db)["Arla melk"];
      expect([it.qty, it.note, it.checked_at]).toEqual([3, "voor de koffie", null]);
      // a receipt with more than needed checks the item fully
      const [big] = confirmed(db, shop, 0, Array.from({ length: 4 }, () => ({ raw: "ARLA MELK", total: 129, product: milk })));
      reconcileList(db, big);
      expect(items(db)["Arla melk"].checked_at).not.toBeNull();
    });
    void call;
  });

  it("ignores old, unconfirmed and undated receipts (TestOldReceiptNeverTouchesList, TestUnconfirmedAndNoDate...)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const shop = addShop(db, "AH");
      const milk = addProduct(db, "Arla melk");
      const s = listService(db);
      s.add({ ...blank(), productId: milk });
      s.add({ ...blank(), text: "yoghurt" });
      const lines = [{ raw: "ARLA MELK", total: 129, product: milk }, { raw: "YOGHURT VOL", total: 150 }];
      const [old] = confirmed(db, shop, 14, lines);
      const r = reconcileList(db, old);
      expect(r.checked.length + r.suggestions.length + r.reduced.length).toBe(0);
      expect(Object.values(items(db)).some((i) => i.checked_at)).toBe(false);
      const [four] = confirmed(db, shop, RECENT_DAYS + 1, [{ raw: "ARLA MELK", total: 129, product: milk }]);
      expect(reconcileList(db, four).checked).toEqual([]);
      const [unconfirmed] = addReceipt(db, shop, stampAgo(0), [{ raw: "ARLA MELK", total: 129, product: milk }], { confirmed: null });
      expect(reconcileList(db, unconfirmed).checked).toEqual([]);
      const [nodate] = addReceipt(db, shop, null as never, [{ raw: "ARLA MELK", total: 129, product: milk }]);
      expect(reconcileList(db, nodate).checked).toEqual([]);
      const [three] = confirmed(db, shop, RECENT_DAYS, [{ raw: "ARLA MELK", total: 129, product: milk }]);
      expect(reconcileList(db, three).checked).toHaveLength(1);
    });
  });

  it("offers a substitute only as a suggestion (TestSubstituteIsOnlyASuggestion)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const shop = addShop(db, "AH");
      const dairy = addCategory(db, "Dairy2");
      const arla = addProduct(db, "Halfvolle melk Arla", dairy);
      const other = addProduct(db, "Halfvolle melk Campina", dairy);
      listService(db).add({ ...blank(), productId: arla });
      const [rid] = confirmed(db, shop, 0, [{ raw: "HALFVOLLE MELK CAMPINA", total: 129, product: other }]);
      const r = reconcileList(db, rid);
      expect(r.checked).toEqual([]);
      expect(r.suggestions).toHaveLength(1);
      expect(r.suggestions[0].reason).toBe("substitute");
    });
  });

  it("reverts and forgets a receipt's checks (TestDeletingOrReparsing...)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const shop = addShop(db, "AH");
      const milk = addProduct(db, "Arla melk");
      const s = listService(db);
      s.add({ ...blank(), productId: milk, qty: 2 });
      s.add({ ...blank(), text: "yoghurt" });
      const [rid] = confirmed(db, shop, 0, [{ raw: "ARLA MELK", total: 129, product: milk }, { raw: "YOGHURT VOL", total: 150 }]);
      reconcileList(db, rid);
      expect(items(db)["yoghurt"].checked_at).not.toBeNull();
      expect(items(db)["Arla melk"].qty).toBe(1);
      expect(revertList(db, rid)).toHaveLength(2);
      expect(items(db)["yoghurt"].checked_at).toBeNull();
      expect(items(db)["Arla melk"].qty).toBe(2);
      expect(db.one<{ n: number }>("SELECT COUNT(*) AS n FROM shopping_list_receipt_checks")!.n).toBe(0);
      expect(reconcileList(db, rid).checked).toHaveLength(1); // forgotten, so a new confirm applies again
    });
  });

  it("lets user edits survive an undo (TestUserEditsSurviveUndo)", async () => {
    const { w, call } = await world();
    const rid = await inDb(w, (db) => {
      const shop = addShop(db, "AH");
      listService(db).add({ ...blank(), text: "yoghurt" });
      const [rid] = confirmed(db, shop, 0, [{ raw: "YOGHURT VOL", total: 150 }]);
      reconcileList(db, rid);
      return rid;
    });
    const it = ((await (await call("GET", "/v1/list?include_checked=true")).json()) as J[])[0];
    await call("POST", `/v1/list/${it.id}/uncheck`);
    const again: J = await (await call("POST", `/v1/list/${it.id}/check`)).json();
    expect(again.check_source).toBe("manual");
    expect(again.checked_receipt_id).toBeUndefined();
    const und: J = await (await call("POST", `/v1/receipts/${rid}/list-checks/undo`)).json();
    expect(und.restored).toEqual([]);
    const now = ((await (await call("GET", "/v1/list?include_checked=true")).json()) as J[])[0];
    expect(now.checked_at).toBeTruthy();
  });

  it("treats a receipt without list items as a no-op", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const shop = addShop(db, "AH");
      const [rid] = confirmed(db, shop, 0, [{ raw: "MELK", total: 100 }]);
      expect(reconcileList(db, rid)).toEqual({ checked: [], reduced: [], suggestions: [] });
      expect(() => reconcileList(db, 9999)).toThrow();
      void addItem;
      void ListService;
    });
  });
});

function blank() {
  return { text: "", productId: null, qty: null, note: null, clientId: "", groupId: null, source: "" };
}
