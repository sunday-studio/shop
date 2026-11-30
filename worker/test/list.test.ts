import { describe, expect, it } from "vitest";
import { api, newWorld } from "./helpers";
import { addProduct, clock, inDb, listService } from "./list-helpers";
import { MAX_GROUP_ITEMS, RESTORE_WINDOW_MS, emptyInput, type Input } from "../src/list";
import { ApiError } from "../src/http";

type J = Record<string, any>;
const lines = (...texts: string[]) => texts.map((text) => ({ text }));
const inp = (o: Partial<Input>): Input => ({ ...emptyInput(), ...o });
const gi = (o: Record<string, unknown>) => ({ clientId: "", name: "", note: null, kind: "", source: "", externalRef: "", sort: null, items: [] as Input[], ...o }) as any;

async function world() {
  const w = await newWorld();
  return { w, call: api(w) };
}
async function json(r: Response): Promise<any> {
  return r.json();
}
/** Run an expectation that throws an ApiError with the given status. */
function status(fn: () => unknown): number {
  try { fn(); } catch (e) { if (e instanceof ApiError) return e.status; throw e; }
  return 0;
}

describe("list items over HTTP", () => {
  it("adds, merges, checks, clears, updates and deletes (Go TestShoppingList)", async () => {
    const { w, call } = await world();
    const milk = await inDb(w, (db) => addProduct(db, "Halfvolle melk", 0, 1500, "ml"));

    // free text close to a product name links automatically
    const r = await call("POST", "/v1/list", { text: "halfvolle melk" });
    expect(r.status).toBe(201);
    const first = await json(r);
    expect(first.product_id).toBe(milk);
    expect(first.product_name).toBe("Halfvolle melk");
    expect(first.source).toBe("user");
    expect(first.rev).toBeGreaterThan(0);

    // the same product again merges
    const merged = await call("POST", "/v1/list", { product_id: milk, qty: 2 });
    expect(merged.status).toBe(200);
    const m = await json(merged);
    expect(m.id).toBe(first.id);
    expect(m.qty).toBe(3);

    // unknown text stays free text
    const paper = await json(await call("POST", "/v1/list", { text: "wc papier", note: "8 rollen" }));
    expect(paper.product_id).toBeUndefined();
    expect(paper.note).toBe("8 rollen");
    expect((await call("POST", "/v1/list", { text: "  " })).status).toBe(400);

    // check hides by default, shows with include_checked, then clear removes it
    expect((await call("POST", `/v1/list/${paper.id}/check`)).status).toBe(200);
    const open = await json(await call("GET", "/v1/list"));
    expect(open.map((x: J) => x.id)).toEqual([first.id]);
    const res = await call("GET", "/v1/list?include_checked=true");
    expect(res.headers.get("x-list-rev")).toMatch(/^\d+$/);
    const all = await json(res);
    expect(all).toHaveLength(2);
    expect(all[1].checked_at).toBeTruthy();
    expect(all[1].check_source).toBe("manual");
    await call("POST", `/v1/list/${paper.id}/uncheck`);
    await call("POST", `/v1/list/${paper.id}/check`);
    expect(await json(await call("DELETE", "/v1/list/checked"))).toEqual({ removed: 1 });

    const upd = await json(await call("PATCH", `/v1/list/${first.id}`, { text: "melk (2x 1,5L)", product_id: milk, qty: 2 }));
    expect(upd.text).toBe("melk (2x 1,5L)");
    expect(upd.qty).toBe(2);
    expect((await call("DELETE", `/v1/list/${first.id}`)).status).toBe(204);
    expect((await call("DELETE", `/v1/list/${first.id}`)).status).toBe(404);
    expect((await call("PATCH", "/v1/list/abc", { text: "x" })).status).toBe(400);
  });

  it("shows the cheapest shop of a linked product", async () => {
    const { w, call } = await world();
    const milk = await inDb(w, (db) => {
      const ah = db.insert("INSERT INTO shops (name, created_at, updated_at) VALUES ('AH','t','t')");
      const lidl = db.insert("INSERT INTO shops (name, created_at, updated_at) VALUES ('Lidl','t','t')");
      const p = addProduct(db, "Halfvolle melk", 0, 1500, "ml");
      for (const [shop, at, cents] of [[ah, "2026-09-01T10:00:00Z", 129], [lidl, "2026-09-20T10:00:00Z", 119]] as const) {
        const rid = db.insert("INSERT INTO receipts (shop_id, purchased_at, image_path, image_sha256, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)", shop, at, "x", "s" + cents, "ok", "t", "t");
        db.insert("INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, line_total_cents, product_id) VALUES (?,?,?,?,?,?,?,?,?)", rid, 1, "MELK", "melk", "item", 1, "pc", cents, p);
      }
      return p;
    });
    const it = await json(await call("POST", "/v1/list", { product_id: milk }));
    expect(it.cheapest.shop_name).toBe("Lidl");
    expect(it.cheapest.cheapest).toBe(true);
    expect(it.cheapest.latest_unit_cents).toBe(79); // 119 per 1.5 l
    expect(it.cheapest.base_unit).toBe("l");
    expect(it.cheapest.purchases).toBe(1);
  });

  it("is idempotent per client id and Idempotency-Key (Go TestIdempotentListAdds)", async () => {
    const { w, call } = await world();
    const milk = await inDb(w, (db) => addProduct(db, "Halfvolle melk"));
    const add = async (body: unknown, key?: string) => {
      const r = await call("POST", "/v1/list", body, key ? { headers: { "Idempotency-Key": key } } : {});
      return { status: r.status, item: (await r.json()) as J };
    };
    const a = await add({ text: "eieren", client_id: "c-1" });
    expect(a.status).toBe(201);
    const again = await add({ text: "eieren", client_id: "c-1" });
    expect(again.status).toBe(200);
    expect(again.item.id).toBe(a.item.id);

    await add({ product_id: milk });
    const m1 = await add({ product_id: milk, qty: 2 }, "k-9");
    const m2 = await add({ product_id: milk, qty: 2 }, "k-9");
    expect([m1.item.qty, m2.item.qty, m2.item.id === m1.item.id]).toEqual([3, 3, true]);

    await call("DELETE", `/v1/list/${a.item.id}`);
    expect((await add({ text: "eieren", client_id: "c-1" })).status).toBe(410);
  });

  it("serves the time cursor (Go TestListChanges)", async () => {
    const { call } = await world();
    const since = (d: Date) => encodeURIComponent(d.toISOString().replace(/\.\d+Z$/, "Z"));
    const t0 = new Date(Date.now() - 60_000);
    const a = await json(await call("POST", "/v1/list", { text: "eieren" }));
    const b = await json(await call("POST", "/v1/list", { text: "wc papier" }));
    expect(a.updated_at).toBeTruthy();
    const c1 = await json(await call("GET", `/v1/list/changes?since=${since(t0)}`));
    expect(c1.items).toHaveLength(2);
    expect(c1.deleted_ids).toEqual([]);
    expect(c1.full_resync).toBe(false);
    expect(c1.suggestions).toEqual([]);

    await call("POST", `/v1/list/${a.id}/check`);
    await call("DELETE", `/v1/list/${b.id}`);
    const c2 = await json(await call("GET", `/v1/list/changes?since=${encodeURIComponent(c1.server_time)}`));
    expect(c2.items.map((x: J) => x.id)).toEqual([a.id]);
    expect(c2.items[0].checked_at).toBeTruthy();
    expect(c2.deleted_ids).toEqual([b.id]);

    await call("DELETE", "/v1/list/checked");
    const c3 = await json(await call("GET", `/v1/list/changes?since=${encodeURIComponent(c2.server_time)}`));
    expect(c3.deleted_ids).toContain(a.id);

    const old = await json(await call("GET", `/v1/list/changes?since=${since(new Date(Date.now() - 40 * 86400_000))}`));
    expect(old.full_resync).toBe(true);
    expect((await call("GET", "/v1/list/changes?since=yesterday")).status).toBe(400);
    expect((await call("GET", "/v1/list/changes")).status).toBe(400);
    expect((await call("GET", "/v1/list/changes?since_rev=-1")).status).toBe(400);
    expect((await call("GET", "/v1/list/changes?since_rev=99999")).status).toBe(400);
  });
});

describe("list groups over HTTP", () => {
  it("creates, idempotently, reads, patches and archives (Go TestGroupCRUDShapes)", async () => {
    const { call } = await world();
    const cr = await call("POST", "/v1/list/groups", { client_id: "g-1", name: "BBQ", note: "zaterdag", items: lines("kip", "bier", "brood") });
    expect(cr.status).toBe(201);
    const g = await json(cr);
    expect(g).toMatchObject({ kind: "checklist", source: "user", name: "BBQ", note: "zaterdag", item_count: 3, checked_count: 0 });
    expect(g.item_ids).toHaveLength(3);
    expect(g.rev).toBeGreaterThan(0);
    g.items.forEach((it: J, i: number) => {
      expect(it.group_id).toBe(g.id);
      expect(it.id).toBe(g.item_ids[i]);
    });

    const idem = (key: string) => call("POST", "/v1/list/groups", { name: "Soep", items: lines("ui") }, { headers: { "Idempotency-Key": key } });
    const [p, q] = [await idem("key-1"), await idem("key-1")];
    expect([p.status, q.status]).toEqual([201, 200]);
    expect((await json(p)).id).toBe((await json(q)).id);

    const listed = await call("GET", "/v1/list/groups");
    expect(listed.headers.get("x-list-rev")).toBeTruthy();
    const gs: J[] = await json(listed);
    expect(gs).toHaveLength(2);
    expect(gs[0].name).toBe("BBQ");
    expect(gs[0].items).toBeUndefined();
    expect((await json(await call("GET", `/v1/list/groups/${g.id}`))).items).toHaveLength(3);
    const upd = await json(await call("PATCH", `/v1/list/groups/${g.id}`, { name: "BBQ zaterdag", archived: true }));
    expect(upd.name).toBe("BBQ zaterdag");
    expect(upd.archived_at).toBeTruthy();
    expect(await json(await call("GET", "/v1/list/groups"))).toHaveLength(1);
    const withArchived: J[] = await json(await call("GET", "/v1/list/groups?include_archived=true&include_items=true"));
    expect(withArchived).toHaveLength(2);
    expect(withArchived[1].archived_at).toBeTruthy();
    expect(withArchived[1].items).toHaveLength(3);

    const cases: [string, string, unknown, number][] = [
      ["POST", "/v1/list/groups", { name: "" }, 400],
      ["POST", "/v1/list/groups", { name: "x", kind: "weird" }, 400],
      ["POST", "/v1/list/groups", { name: "x", bogus: 1 }, 400],
      ["POST", "/v1/list/groups", { name: "x", items: [{ qty: 1 }] }, 400],
      ["GET", "/v1/list/groups/9999", undefined, 404],
      ["PATCH", "/v1/list/groups/9999", { name: "x" }, 404],
      ["PATCH", `/v1/list/groups/${g.id}`, { name: " " }, 400],
      ["DELETE", "/v1/list/groups/9999", undefined, 404],
      ["DELETE", `/v1/list/groups/${g.id}?items=maybe`, undefined, 400],
      ["POST", "/v1/list/groups/9999/items", { items: lines("x") }, 404],
      ["POST", `/v1/list/groups/${g.id}/items`, { items: [] }, 400],
      ["POST", "/v1/list", { text: "x", group_id: 9999 }, 404],
      ["POST", "/v1/list/groups/9999/restore", undefined, 404],
      ["POST", `/v1/list/groups/${g.id}/instantiate`, undefined, 400],
      ["GET", "/v1/list/groups?kind=nope", undefined, 400],
    ];
    for (const [method, path, body, want] of cases) {
      const r = await call(method, path, body);
      expect(r.status, `${method} ${path} ${JSON.stringify(body)}`).toBe(want);
    }
  });

  it("adds, moves, deletes and restores items (Go TestGroupItemsAddMoveDelete)", async () => {
    const { w, call } = await world();
    const milk = await inDb(w, (db) => addProduct(db, "Arla melk"));
    const g = await json(await call("POST", "/v1/list/groups", { name: "Ontbijt" }));
    expect(g.item_count).toBe(0);
    expect(g.item_ids).toEqual([]);

    const added = await call("POST", `/v1/list/groups/${g.id}/items`, { items: [{ product_id: milk }, { text: "jam" }, { product_id: milk, qty: 2 }] });
    const items: J[] = await json(added);
    expect(added.status).toBe(200);
    expect(items).toHaveLength(3);
    expect(items[0].id).toBe(items[2].id);
    expect(items[2].qty).toBe(3);

    const body = { text: "boter", group_id: g.id, client_id: "i-1" };
    const first = await json(await call("POST", "/v1/list", body));
    const second = await call("POST", "/v1/list", body);
    expect(second.status).toBe(200);
    expect((await json(second)).id).toBe(first.id);
    expect((await json(await call("GET", `/v1/list/groups/${g.id}`))).items).toHaveLength(3);

    // milk is also on the main list: both rows know about the other
    const main = await json(await call("POST", "/v1/list", { product_id: milk }));
    const row = (await json(await call("GET", `/v1/list/groups/${g.id}`))).items[0];
    expect(row.on_main_list).toBe(true);
    expect(row.other_group_ids).toBeUndefined();
    expect(main.id).not.toBe(row.id);

    const g2 = await json(await call("POST", "/v1/list/groups", { name: "Lunch" }));
    expect((await json(await call("POST", `/v1/list/${first.id}/move`, { group_id: null }))).group_id).toBeUndefined();
    expect((await json(await call("POST", `/v1/list/${first.id}/move`, { group_id: g2.id }))).group_id).toBe(g2.id);
    for (const [b, want] of [[{}, 400], [{ group_id: "x" }, 400], [{ group_id: 9999 }, 404]] as const)
      expect((await call("POST", `/v1/list/${first.id}/move`, b)).status).toBe(want);
    expect((await call("POST", "/v1/list/9999/move", { group_id: null })).status).toBe(404);

    // delete keeping items: they land on the main list; undo
    const del = await json(await call("DELETE", `/v1/list/groups/${g.id}`));
    expect(del.group_id).toBe(g.id);
    expect(del.kept).toHaveLength(2);
    expect(del.deleted_item_ids).toEqual([]);
    expect(del.restore_until).toBeTruthy();
    for (const it of del.kept) expect(it.group_id).toBeUndefined();
    const back = await json(await call("POST", `/v1/list/groups/${g.id}/restore`));
    expect(back.id).toBe(g.id);
    expect(back.items).toHaveLength(2);

    const del2 = await json(await call("DELETE", `/v1/list/groups/${g.id}?items=delete`));
    expect(del2.kept).toEqual([]);
    expect(del2.deleted_item_ids).toHaveLength(2);
    expect((await json(await call("POST", `/v1/list/groups/${g.id}/restore`))).items).toHaveLength(2);
  });

  it("saves and starts templates (Go TestTemplatesOverHTTP)", async () => {
    const { call } = await world();
    const g = await json(await call("POST", "/v1/list/groups", { name: "Jerk chicken", items: [{ text: "kip", qty: 6 }, { text: "thyme" }] }));
    await call("POST", `/v1/list/${g.item_ids[0]}/check`);
    const tc = await call("POST", `/v1/list/groups/${g.id}/save-as-template`, { client_id: "t-1" });
    expect(tc.status).toBe(201);
    const tpl = await json(tc);
    expect(tpl).toMatchObject({ kind: "template", item_count: 2, checked_count: 0 });
    expect((await call("POST", `/v1/list/groups/${g.id}/save-as-template`, { client_id: "t-1" })).status).toBe(200);
    const tpls: J[] = await json(await call("GET", "/v1/list/groups?kind=template"));
    expect(tpls).toHaveLength(1);
    expect(tpls[0].item_count).toBe(2);
    expect(await json(await call("GET", "/v1/list?include_checked=true"))).toHaveLength(2); // template items are not shopping

    const inst = await json(await call("POST", `/v1/list/groups/${tpl.id}/instantiate`, { name: "Jerk chicken zaterdag", client_id: "i-1" }));
    expect(inst).toMatchObject({ kind: "checklist", name: "Jerk chicken zaterdag", checked_count: 0 });
    expect(inst.item_ids).toHaveLength(2);
    const again = await call("POST", `/v1/list/groups/${tpl.id}/instantiate`, { name: "Jerk chicken zaterdag", client_id: "i-1" });
    expect(again.status).toBe(200);
    expect((await json(again)).id).toBe(inst.id);
    expect((await call("POST", `/v1/list/groups/${tpl.id}/instantiate`)).status).toBe(201); // no body is fine
    const del = await json(await call("DELETE", `/v1/list/groups/${tpl.id}`));
    expect(del.kept).toEqual([]);
  });
});

describe("list service rules", () => {
  it("creates groups atomically and idempotently (Go TestCreateGroupAtomicAndIdempotent)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const s = listService(db);
      const milk = addProduct(db, "Arla melk");
      const mk = () => gi({ clientId: "g-1", name: "  BBQ ", items: [inp({ text: "kippendijen", qty: 6 }), inp({ productId: milk }), inp({ text: "bier" }), inp({ productId: milk, qty: 2 })] });
      const a = s.createGroup(mk());
      expect(a.created).toBe(true);
      expect(a.group.name).toBe("BBQ");
      expect(a.group.itemCount).toBe(3); // the two milk lines merge
      expect(a.itemIds).toHaveLength(4);
      expect(a.itemIds[1]).toBe(a.itemIds[3]);
      const b = s.createGroup(mk());
      expect(b.created).toBe(false);
      expect(b.group.id).toBe(a.group.id);
      expect(b.itemIds).toEqual(a.itemIds);
      // the client id of a group cannot be reused for an item
      expect(status(() => s.add(inp({ text: "x", clientId: "g-1" })))).toBe(409);
    });
  });

  it("rejects bad group input and leaves nothing behind (Go TestCreateGroupRollsBack)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const s = listService(db);
      const bad: Record<string, any> = {
        "unknown product": gi({ name: "A", items: [inp({ text: "ok" }), inp({ productId: 9999 })] }),
        "empty line": gi({ name: "A", items: [inp({ text: "ok" }), inp({ text: "  " })] }),
        "no name": gi({ name: " ", items: [inp({ text: "ok" })] }),
        "bad kind": gi({ name: "A", kind: "list" }),
        "bad source": gi({ name: "A", source: "bot" }),
        "too many": gi({ name: "A", items: Array.from({ length: MAX_GROUP_ITEMS + 1 }, () => inp({ text: "x" })) }),
      };
      for (const [name, g] of Object.entries(bad)) expect(status(() => s.createGroup(g)), name).toBe(400);
      expect(status(() => s.addItems(12345, [inp({ text: "a" })], ""))).toBe(404);
      expect(s.listGroups("", true, false)).toHaveLength(0);
      expect(s.list(true)).toHaveLength(0);
    });
  });

  it("keys assistant groups by source and external_ref (Go TestExternalRefIsIdempotentPerSource)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const s = listService(db);
      const g = (items: string[], source = "assistant") => gi({ name: "Jerk chicken", source, externalRef: "jerk-1", items: items.map((text) => inp({ text })) });
      const a = s.createGroup(g(["kip", "thyme"]));
      expect(a.created).toBe(true);
      expect(a.group.source).toBe("assistant");
      for (const it of a.group.items!) expect(it.source).toBe("assistant");
      const b = s.createGroup(g(["something else"]));
      expect([b.created, b.group.id, b.group.items!.length]).toEqual([false, a.group.id, 2]);
      const c = s.createGroup(g(["kip"], "user"));
      expect(c.created).toBe(true);
      expect(c.group.id).not.toBe(a.group.id);
    });
  });

  it("keeps one open item per product and group (Go TestOneOpenItemPerProductAndGroup)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const s = listService(db);
      const milk = addProduct(db, "Arla melk");
      const g1 = s.createGroup(gi({ name: "A" })).group, g2 = s.createGroup(gi({ name: "B" })).group;
      const a = s.add(inp({ productId: milk }));
      const b = s.add(inp({ productId: milk, groupId: g1.id }));
      const c = s.add(inp({ productId: milk, groupId: g2.id }));
      expect(a.created).toBe(true);
      expect(new Set([a.item.id, b.item.id, c.item.id]).size).toBe(3);
      const b2 = s.add(inp({ productId: milk, groupId: g1.id, qty: 2 }));
      expect([b2.created, b2.item.id, b2.item.qty]).toEqual([false, b.item.id, 3]);
      const it = s.getGroup(g1.id).items![0];
      expect(it.onMainList).toBe(true);
      expect(it.otherGroupIds).toEqual([g2.id]);
      s.setChecked(b.item.id, true); // a checked item is no longer open
      const b3 = s.add(inp({ productId: milk, groupId: g1.id }));
      expect(b3.created).toBe(true);
      expect(b3.item.id).not.toBe(b.item.id);
      expect(status(() => s.add(inp({ text: "x", groupId: 777 })))).toBe(404);
    });
  });

  it("moves items between groups (Go TestMoveItem)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const s = listService(db);
      const milk = addProduct(db, "Arla melk");
      const g1 = s.createGroup(gi({ name: "A" })).group;
      const g2 = s.createGroup(gi({ name: "B", items: [inp({ productId: milk, qty: 2 })] })).group;
      const tpl = s.createGroup(gi({ name: "T", kind: "template", items: [inp({ text: "x" })] })).group;
      const it = s.add(inp({ text: "brood" })).item;
      const moved = s.moveItem(it.id, g1.id);
      expect([moved.id, moved.group_id]).toEqual([it.id, g1.id]);
      expect(s.moveItem(it.id, g1.id).id).toBe(it.id);
      expect(s.moveItem(it.id, null).group_id).toBeNull();
      const m = s.add(inp({ productId: milk, qty: 1 })).item;
      const merged = s.moveItem(m.id, g2.id);
      expect([merged.qty, merged.id === m.id]).toEqual([3, false]);
      expect(s.getItemRow(m.id)).toBeNull();
      expect(status(() => s.moveItem(it.id, tpl.id))).toBe(400);
      expect(status(() => s.moveItem(s.getGroup(tpl.id).items![0].id, null))).toBe(400);
      expect(status(() => s.moveItem(it.id, 555))).toBe(404);
      expect(status(() => s.moveItem(555, null))).toBe(404);
    });
  });

  it("updates, orders and archives groups (Go TestUpdateGroupArchiveAndOrder)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const clk = clock();
      const s = listService(db, clk);
      const a = s.createGroup(gi({ name: "A", items: [inp({ text: "x" })] })).group, b = s.createGroup(gi({ name: "B" })).group, c = s.createGroup(gi({ name: "C" })).group;
      expect(a.sort < b.sort && b.sort < c.sort).toBe(true);
      const g = s.updateGroup(c.id, { name: "C2", note: "for friday", sort: 0 });
      expect([g.name, g.note]).toEqual(["C2", "for friday"]);
      expect(s.listGroups("", false, false)[0].id).toBe(c.id);
      const arch = s.updateGroup(a.id, { archived: true });
      expect(arch.archived_at).toBeTruthy();
      expect(arch.items).toHaveLength(1);
      clk.advance(60_000);
      expect(s.updateGroup(a.id, { archived: true }).archived_at).toBe(arch.archived_at); // archiving twice keeps the first time
      expect(s.listGroups("", false, false)).toHaveLength(2);
      const all = s.listGroups("", true, false);
      expect([all.length, all[2].id]).toEqual([3, a.id]);
      const un = s.updateGroup(a.id, { archived: false, note: "" });
      expect([un.archived_at, un.note]).toEqual([null, null]);
      expect(status(() => s.updateGroup(a.id, { name: " " }))).toBe(400);
      expect(status(() => s.updateGroup(999, {}))).toBe(404);
    });
  });

  it("deletes groups and restores them within the window (Go TestDeleteGroupKeepAndRestore)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const clk = clock();
      const s = listService(db, clk);
      const res = s.createGroup(gi({ name: "BBQ", items: ["kip", "bier", "brood"].map((text) => inp({ text })) }));
      const gid = res.group.id;
      s.setChecked(res.itemIds[2], true);
      const del = s.deleteGroup(gid, true);
      expect(del.kept).toHaveLength(3);
      expect(Date.parse(del.restoreUntil)).toBeGreaterThan(clk.t);
      for (const it of del.kept) expect(it.group_id).toBeNull();
      expect(status(() => s.getGroup(gid))).toBe(404);
      expect(status(() => s.deleteGroup(gid, true))).toBe(404);

      clk.advance(30_000);
      const back = s.restoreGroup(gid);
      expect([back.id, back.items!.length, back.checkedCount]).toEqual([gid, 3, 1]);
      expect(s.restoreGroup(gid).items).toHaveLength(3); // twice is fine
      expect(status(() => s.restoreGroup(4242))).toBe(404);

      s.deleteGroup(gid, false);
      expect(s.list(true)).toHaveLength(0);
      const again = s.restoreGroup(gid);
      expect(again.items!.map((i) => i.id)).toEqual(res.itemIds);
      expect(again.items![2].checked_at).toBeTruthy();

      s.deleteGroup(gid, false);
      clk.advance(RESTORE_WINDOW_MS + 1000);
      expect(status(() => s.restoreGroup(gid))).toBe(410);
    });
  });

  it("deletes template items with the template and clears only main-list checks (Go TestDeleteTemplate..., TestClearChecked...)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const s = listService(db);
      const tpl = s.createGroup(gi({ name: "T", kind: "template", items: [inp({ text: "a" }), inp({ text: "b" })] })).group;
      const del = s.deleteGroup(tpl.id, true);
      expect([del.kept.length, del.deletedItemIds.length, s.list(true).length]).toEqual([0, 2, 0]);

      const g = s.createGroup(gi({ name: "BBQ", items: [inp({ text: "kip" })] }));
      const main = s.add(inp({ text: "brood" })).item;
      s.setChecked(g.itemIds[0], true);
      s.setChecked(main.id, true);
      expect(s.clearChecked()).toBe(1);
      expect(s.getGroup(g.group.id).checkedCount).toBe(1);
    });
  });

  it("copies templates (Go TestTemplates)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const s = listService(db);
      const milk = addProduct(db, "Arla melk");
      const src = s.createGroup(gi({ name: "Jerk chicken", note: "friday", items: [inp({ productId: milk, qty: 2 }), inp({ text: "kip" })] }));
      s.setChecked(src.itemIds[1], true);
      const tpl = s.saveAsTemplate(src.group.id, "", "t-1");
      expect([tpl.created, tpl.group.kind, tpl.group.name, tpl.group.itemCount]).toEqual([true, "template", "Jerk chicken", 2]);
      for (const it of tpl.group.items!) expect(it.checked_at).toBeNull();
      const rep = s.saveAsTemplate(src.group.id, "", "t-1");
      expect([rep.created, rep.group.id, rep.itemIds]).toEqual([false, tpl.group.id, tpl.itemIds]);
      expect(status(() => s.saveAsTemplate(tpl.group.id, "", ""))).toBe(400);

      expect(s.list(true)).toHaveLength(2);
      const ch = s.changesSinceRev(0);
      expect([ch.items.length, ch.groups.length]).toEqual([2, 2]);
      expect(s.listGroups("template", false, false)).toHaveLength(1);

      const one = s.instantiate(tpl.group.id, "", "i-1", "");
      expect([one.created, one.group.kind, one.group.name, one.itemIds.length]).toEqual([true, "checklist", "Jerk chicken", 2]);
      const two = s.instantiate(tpl.group.id, "Jerk chicken (zaterdag)", "i-2", "");
      expect(two.group.name).toBe("Jerk chicken (zaterdag)");
      expect(one.group.items![0].qty).toBe(2);
      expect(one.group.items![0].product_id).toBe(milk);
      expect(one.group.checkedCount).toBe(0);
      const rt = s.instantiate(tpl.group.id, "", "i-1", "");
      expect([rt.created, rt.group.id]).toEqual([false, one.group.id]);
      expect(s.listGroups("checklist", false, false)).toHaveLength(3);
      expect(status(() => s.instantiate(src.group.id, "", "", ""))).toBe(400);
      expect(status(() => s.instantiate(999, "", "", ""))).toBe(404);
      s.addItems(one.group.id, [inp({ text: "extra" })], "");
      expect(s.getGroup(tpl.group.id).itemCount).toBe(2);
    });
  });
});

describe("list change feed", () => {
  it("serves the rev cursor and tombstones (Go TestRevCursorAndTombstones)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const clk = clock();
      const s = listService(db, clk);
      const g = s.createGroup(gi({ name: "BBQ", items: ["kip", "bier", "brood"].map((text) => inp({ text })) }));
      const solo = s.add(inp({ text: "pepper" })).item;
      let ch = s.changesSinceRev(0);
      expect([ch.fullResync, ch.items.length, ch.groups.length]).toEqual([true, 4, 1]);
      expect(ch.rev).toBeGreaterThan(0);
      let cursor = ch.rev;

      ch = s.changesSinceRev(cursor);
      expect([ch.fullResync, ch.items.length + ch.groups.length + ch.deletedIds.length + ch.deletedGroupIds.length, ch.rev]).toEqual([false, 0, cursor]);

      s.setChecked(g.itemIds[0], true);
      s.update(solo.id, inp({ text: "pepper", qty: 3 }));
      s.delete(g.itemIds[1]);
      ch = s.changesSinceRev(cursor);
      expect(ch.items.map((i) => i.id).sort()).toEqual([g.itemIds[0], solo.id].sort());
      expect(ch.deletedIds).toEqual([g.itemIds[1]]);
      expect(ch.groups).toHaveLength(1); // the group's updated_at moves when an item leaves
      cursor = ch.rev;
      const early = cursor;

      s.deleteGroup(g.group.id, false);
      ch = s.changesSinceRev(cursor);
      expect([ch.deletedGroupIds, ch.deletedIds.length, ch.items.length]).toEqual([[g.group.id], 2, 0]);

      const g2 = s.createGroup(gi({ name: "B2", items: [inp({ text: "a" }), inp({ text: "b" })] }));
      cursor = s.changesSinceRev(ch.rev).rev;
      s.deleteGroup(g2.group.id, true);
      ch = s.changesSinceRev(cursor);
      expect(ch.items).toHaveLength(2);
      expect(ch.items[0].group_id).toBeNull();
      expect([ch.deletedGroupIds, ch.deletedIds]).toEqual([[g2.group.id], []]);

      cursor = ch.rev;
      s.restoreGroup(g2.group.id);
      ch = s.changesSinceRev(cursor);
      expect([ch.groups.map((x) => x.id), ch.deletedGroupIds, ch.items.length]).toEqual([[g2.group.id], [], 2]);

      expect(status(() => s.changesSinceRev(ch.rev + 100))).toBe(400);
      expect(status(() => s.changesSinceRev(-1))).toBe(400);

      // 31 days pass: tombstones are forgotten, so a stale phone is told to replace its copy
      clk.advance(31 * 86400_000);
      s.add(inp({ text: "late" }));
      ch = s.changesSinceRev(early);
      expect([ch.fullResync, ch.items.length, ch.groups.length, ch.deletedIds.length]).toEqual([true, 4, 1, 0]);
      const fresh = ch.rev;
      s.add(inp({ text: "later" }));
      ch = s.changesSinceRev(fresh);
      expect([ch.fullResync, ch.items.length]).toEqual([false, 1]);
      const old = s.changes(new Date(clk.t - 3600_000));
      expect([old.rev, old.items.length, old.fullResync]).toEqual([ch.rev, 2, false]);
      expect(s.changes(new Date(clk.t - 40 * 86400_000)).fullResync).toBe(true);
    });
  });

  it("reports group deletions on the time cursor (Go TestTimeCursorReportsGroupDeletions)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const clk = clock();
      const s = listService(db, clk);
      const since = new Date(clk.t);
      const g = s.createGroup(gi({ name: "BBQ", items: [inp({ text: "kip" })] }));
      clk.advance(60_000);
      s.deleteGroup(g.group.id, false);
      const ch = s.changes(since);
      expect([ch.deletedGroupIds, ch.deletedIds]).toEqual([[g.group.id], g.itemIds]);
    });
  });

  it("moves the rev on every write and clears reused tombstones (Go TestEveryWriteMovesTheRev, TestReusedItemID...)", async () => {
    const { w } = await world();
    await inDb(w, (db) => {
      const s = listService(db);
      const it = s.add(inp({ text: "melk" })).item;
      let prev = s.rev();
      const steps = [() => s.setChecked(it.id, true), () => s.setChecked(it.id, false), () => s.update(it.id, inp({ text: "melk 2" })), () => s.delete(it.id)];
      for (const f of steps) {
        f();
        expect(s.rev()).toBeGreaterThan(prev);
        prev = s.rev();
      }
      const a = s.add(inp({ text: "a" })).item;
      expect(a.rev).toBe(s.rev());

      const b = s.add(inp({ text: "b" })).item;
      s.delete(b.id);
      const c = s.add(inp({ text: "c" })).item; // SQLite hands the freed highest id to the next item
      const ch = s.changesSinceRev(0);
      if (c.id === b.id) expect(ch.deletedIds).toEqual([]);
    });
  });
});
