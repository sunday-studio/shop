/**
 * The shopping list: items, groups (checklists and templates), idempotent adds, the rev/time change feeds.
 * Port of api/internal/shopping/list.go and groups.go. Receipt list-checks live in receipt.ts.
 */
import type { Db } from "../db";
import { isUniqueViolation, ts } from "../db";
import { ApiError, notFound } from "../http";
import { chunks, conflictErr, gone, goRound, invalid, qmarks, searchProducts } from "./util";

export const SOURCE_USER = "user";
export const SOURCE_ASSISTANT = "assistant";
export const KIND_ITEM = "item";
export const KIND_GROUP = "group";
export const KIND_CHECKLIST = "checklist";
export const KIND_TEMPLATE = "template";

/** Free text this close to a product name is linked automatically. */
const AUTO_LINK_SCORE = 0.9;
/** How long deletions are remembered for sync. */
export const TOMBSTONE_TTL_MS = 30 * 24 * 3600 * 1000;
export const MAX_GROUP_ITEMS = 200;
const MAX_NAME_RUNES = 100;
export const RESTORE_WINDOW_MS = 10 * 60 * 1000;

export interface ItemRow {
  id: number; product_id: number | null; text: string; qty: number | null; note: string | null;
  checked_at: string | null; created_at: string; updated_at: string | null; check_source: string;
  checked_receipt_id: number | null; checked_line_id: number | null; group_id: number | null; source: string; rev: number;
}
export interface GroupRow {
  id: number; name: string; kind: string; note: string | null; source: string; external_ref: string | null;
  sort: number; archived_at: string | null; created_at: string; updated_at: string; rev: number;
}

export interface ShopPrice {
  shop_id: number; shop_name: string; base_unit: string; latest_unit_cents: number; latest_at: string;
  min_unit_cents: number; max_unit_cents: number; purchases: number; cheapest: boolean;
}

export interface Item extends ItemRow {
  productName: string;
  cheapest: ShopPrice | null;
  otherGroupIds: number[];
  onMainList: boolean;
}

export interface Group extends GroupRow {
  itemCount: number;
  checkedCount: number;
  /** Set when the group was loaded whole. */
  items?: Item[];
}

export interface Input {
  text: string;
  productId: number | null;
  qty: number | null;
  note: string | null;
  clientId: string;
  groupId: number | null;
  source: string;
}
export const emptyInput = (): Input => ({ text: "", productId: null, qty: null, note: null, clientId: "", groupId: null, source: "" });

export interface GroupInput {
  clientId: string; name: string; note: string | null; kind: string; source: string; externalRef: string;
  sort: number | null; items: Input[];
}
export interface GroupResult { group: Group; itemIds: number[]; created: boolean }
export interface GroupPatch { name?: string; note?: string; sort?: number; archived?: boolean }
export interface DeleteResult { kept: Item[]; deletedItemIds: number[]; restoreUntil: string }
export interface Changes {
  items: Item[]; groups: Group[]; deletedIds: number[]; deletedGroupIds: number[]; serverTime: string; rev: number; fullResync: boolean;
}

const cleanName = (name: string): string => {
  name = name.trim();
  if (name === "") throw invalid("name is required");
  if ([...name].length > MAX_NAME_RUNES) throw invalid(`name is too long (max ${MAX_NAME_RUNES} characters)`);
  return name;
};

const sameGroup = (a: number | null, b: number | null) => a === b;
const nullIfEmpty = (s: string) => (s === "" ? null : s);
const nullEq = (a: string | null, b: string | null) => a === b;

export class ListService {
  constructor(public db: Db, public now: () => Date = () => new Date()) {}

  stamp() {
    return ts(this.now());
  }

  // ------------------------------------------------------------------ reading

  getItemRow(id: number): ItemRow | null {
    return this.db.one<ItemRow>("SELECT * FROM shopping_list_items WHERE id = ?", id);
  }
  private mustItem(id: number): ItemRow {
    const r = this.getItemRow(id);
    if (!r) throw notFound();
    return r;
  }
  getGroupRow(id: number): GroupRow | null {
    return this.db.one<GroupRow>("SELECT * FROM shopping_list_groups WHERE id = ?", id);
  }

  rev(): number {
    return this.db.one<{ rev: number }>("SELECT rev FROM shopping_list_rev WHERE id = 1")!.rev;
  }

  /** Cheapest-first per-shop prices of a product (Go `stats.Compare`). */
  compare(productId: number): ShopPrice[] {
    const rows = this.db.all<{
      shop_id: number; shop_name: string; purchased_at: string; qty: number; unit: string; paid_cents: number;
      net_quantity: number | null; net_unit: string | null;
    }>(
      `SELECT pp.shop_id, s.name AS shop_name, CAST(pp.purchased_at AS TEXT) AS purchased_at, pp.qty, pp.unit,
              CAST(pp.paid_cents AS INTEGER) AS paid_cents, p.net_quantity, p.net_unit
       FROM price_points pp JOIN shops s ON s.id = pp.shop_id JOIN products p ON p.id = pp.product_id
       WHERE pp.purchased_at IS NOT NULL AND pp.product_id = ? AND p.deleted_at IS NULL
       ORDER BY pp.purchased_at, pp.line_id`,
      productId,
    );
    const byShop = new Map<number, ShopPrice>();
    for (const r of rows) {
      if (Number.isNaN(Date.parse(r.purchased_at))) continue;
      const { cents, base } = unitPrice(r.paid_cents, r.qty, r.unit, r.net_quantity, r.net_unit);
      let sp = byShop.get(r.shop_id);
      if (!sp) {
        sp = { shop_id: r.shop_id, shop_name: r.shop_name, base_unit: base, latest_unit_cents: cents, latest_at: r.purchased_at, min_unit_cents: cents, max_unit_cents: cents, purchases: 0, cheapest: false };
        byShop.set(r.shop_id, sp);
      }
      sp.base_unit = base; sp.latest_unit_cents = cents; sp.latest_at = r.purchased_at;
      sp.min_unit_cents = Math.min(sp.min_unit_cents, cents); sp.max_unit_cents = Math.max(sp.max_unit_cents, cents);
      sp.purchases++;
    }
    const out = [...byShop.values()].sort((a, b) => a.latest_unit_cents - b.latest_unit_cents);
    if (out.length > 0) out[0].cheapest = true;
    return out;
  }

  enrich(r: ItemRow): Item {
    const it: Item = { ...r, productName: "", cheapest: null, otherGroupIds: [], onMainList: false };
    if (r.product_id === null) return it;
    const others = this.db.all<{ group_id: number | null }>(
      `SELECT i.group_id FROM shopping_list_items i
       LEFT JOIN shopping_list_groups g ON g.id = i.group_id
       WHERE i.product_id = ? AND i.checked_at IS NULL AND i.id <> ?
         AND (g.id IS NULL OR (g.kind = 'checklist' AND g.archived_at IS NULL))
       ORDER BY i.group_id`,
      r.product_id, r.id,
    );
    for (const g of others) {
      if (g.group_id !== null) it.otherGroupIds.push(g.group_id);
      else it.onMainList = true;
    }
    const p = this.db.one<{ name: string }>("SELECT name FROM products WHERE id = ? AND deleted_at IS NULL", r.product_id);
    if (p) it.productName = p.name;
    const cmp = this.compare(r.product_id);
    if (cmp.length > 0) it.cheapest = cmp[0];
    return it;
  }
  enrichAll(rows: ItemRow[]): Item[] {
    return rows.map((r) => this.enrich(r));
  }
  /** Items by id in the given order, skipping deleted ones. */
  itemsByID(ids: number[]): Item[] {
    const out: Item[] = [];
    for (const id of ids) {
      const r = this.getItemRow(id);
      if (r) out.push(this.enrich(r));
    }
    return out;
  }

  list(includeChecked: boolean): Item[] {
    return this.enrichAll(
      this.db.all<ItemRow>(
        `SELECT i.* FROM shopping_list_items i
         LEFT JOIN shopping_list_groups g ON g.id = i.group_id
         WHERE (g.id IS NULL OR g.kind <> 'template') AND (i.checked_at IS NULL OR (? = 1))
         ORDER BY i.checked_at IS NOT NULL, i.created_at, i.id`,
        includeChecked ? 1 : 0,
      ),
    );
  }

  // ------------------------------------------------------------------ items

  /** Validate and complete an input; links free text to a product when it is nearly the same name. */
  resolve(inp: Input): Input {
    const out = { ...inp };
    out.text = out.text.trim();
    out.clientId = out.clientId.trim();
    if (out.clientId.length > 100) throw invalid("client_id is too long");
    if (out.productId !== null) {
      const p = this.db.one<{ name: string }>("SELECT name FROM products WHERE id = ? AND deleted_at IS NULL", out.productId);
      if (!p) throw invalid(`product ${out.productId} does not exist`);
      if (out.text === "") out.text = p.name;
    }
    if (out.text === "") throw invalid("text or product_id is required");
    if (out.qty !== null && !(out.qty > 0)) throw invalid("qty must be positive");
    if (out.source === "") out.source = SOURCE_USER;
    else if (out.source !== SOURCE_USER && out.source !== SOURCE_ASSISTANT) throw invalid("source must be user or assistant");
    if (out.productId === null) {
      const c = searchProducts(this.db, out.text, 0, 1, AUTO_LINK_SCORE);
      if (c.length === 1) out.productId = c[0].productId;
    }
    return out;
  }

  /**
   * Put an item on the list. Adding a product that is open already bumps its quantity. With a client id a repeat
   * returns the original result (created=false).
   */
  add(inp: Input): { item: Item; created: boolean } {
    if (inp.clientId.trim() !== "") {
      const r = this.replay(inp.clientId.trim());
      if (r) return { item: r, created: false };
    }
    const resolved = this.resolve(inp);
    let id = 0, created = false;
    try {
      this.db.tx(() => {
        const now = this.stamp();
        const r = this.addItemTx(resolved, now);
        id = r.id; created = r.created;
        if (resolved.clientId !== "") this.putClientId(resolved.clientId, id, KIND_ITEM, now);
      });
    } catch (e) {
      if (resolved.clientId !== "" && isUniqueViolation(e)) {
        const r = this.replay(resolved.clientId);
        if (r) return { item: r, created: false };
      }
      throw e;
    }
    return { item: this.enrich(this.mustItem(id)), created };
  }

  private putClientId(clientId: string, itemId: number, kind: string, now: string) {
    this.db.run("INSERT INTO shopping_list_client_ids (client_id, item_id, kind, created_at) VALUES (?, ?, ?, ?)", clientId, itemId, kind, now);
  }

  /** Adds a resolved input to its group (or the main list); one open item per product and group. */
  addItemTx(inp: Input, now: string): { id: number; created: boolean } {
    if (inp.groupId !== null && !this.getGroupRow(inp.groupId)) throw notFound(`group ${inp.groupId}`);
    let open: ItemRow | null = null;
    if (inp.productId !== null) {
      open = this.db.one<ItemRow>(
        "SELECT * FROM shopping_list_items WHERE product_id = ? AND checked_at IS NULL AND group_id IS ? LIMIT 1",
        inp.productId, inp.groupId,
      );
    }
    let id: number, created = false;
    if (open) {
      const qty = open.qty ?? 1;
      const add = inp.qty ?? 1;
      const note = inp.note !== null ? inp.note : open.note;
      this.db.run("UPDATE shopping_list_items SET product_id = ?, text = ?, qty = ?, note = ?, updated_at = ? WHERE id = ?", open.product_id, open.text, qty + add, note, now, open.id);
      id = open.id;
    } else {
      id = this.db.insert(
        "INSERT INTO shopping_list_items (product_id, text, qty, note, group_id, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        inp.productId, inp.text, inp.qty, inp.note, inp.groupId, inp.source || SOURCE_USER, now, now,
      );
      created = true;
    }
    if (inp.groupId !== null) this.db.run("UPDATE shopping_list_groups SET updated_at = ? WHERE id = ?", now, inp.groupId);
    return { id, created };
  }

  private replay(clientId: string): Item | null {
    const ref = this.db.one<{ item_id: number; kind: string }>("SELECT item_id, kind FROM shopping_list_client_ids WHERE client_id = ?", clientId);
    if (!ref) return null;
    if (ref.kind !== KIND_ITEM) throw conflictErr("client_id was used for a group");
    const row = this.getItemRow(ref.item_id);
    if (!row) throw gone();
    return this.enrich(row);
  }

  update(id: number, inp: Input): Item {
    this.mustItem(id);
    const r = this.resolve(inp);
    this.db.run("UPDATE shopping_list_items SET product_id = ?, text = ?, qty = ?, note = ?, updated_at = ? WHERE id = ?", r.productId, r.text, r.qty, r.note, this.stamp(), id);
    return this.enrich(this.mustItem(id));
  }

  setChecked(id: number, checked: boolean): Item {
    this.mustItem(id);
    const now = this.stamp();
    this.db.run(
      "UPDATE shopping_list_items SET checked_at = ?, updated_at = ?, check_source = 'manual', checked_receipt_id = NULL, checked_line_id = NULL WHERE id = ?",
      checked ? now : null, now, id,
    );
    return this.enrich(this.mustItem(id));
  }

  delete(id: number) {
    this.db.tx(() => {
      const it = this.getItemRow(id);
      if (!it) throw notFound();
      const now = this.stamp();
      this.deleteItemTx(it.id, now);
      this.touchGroup(it.group_id, now);
    });
  }

  deleteItemTx(id: number, now: string) {
    this.db.run("DELETE FROM shopping_list_items WHERE id = ?", id);
    this.recordTombstone(KIND_ITEM, id, now);
  }
  private recordTombstone(kind: string, id: number, now: string) {
    this.db.run(
      "INSERT INTO shopping_list_tombstones (kind, id, deleted_at) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET deleted_at = excluded.deleted_at",
      kind, id, now,
    );
  }
  touchGroup(id: number | null, now: string) {
    if (id !== null) this.db.run("UPDATE shopping_list_groups SET updated_at = ? WHERE id = ?", now, id);
  }

  /** Removes the checked items of the main list. Checked items inside groups are the groups' progress and stay. */
  clearChecked(): number {
    let n = 0;
    this.db.tx(() => {
      const ids = this.db.all<{ id: number }>("SELECT id FROM shopping_list_items WHERE checked_at IS NOT NULL AND group_id IS NULL");
      const now = this.stamp();
      for (const { id } of ids) this.deleteItemTx(id, now);
      n = ids.length;
    });
    return n;
  }

  // ------------------------------------------------------------------ change feed

  private pruneTombstones(now: Date) {
    const cut = ts(new Date(now.getTime() - TOMBSTONE_TTL_MS));
    this.db.tx(() => {
      const top = this.db.one<{ m: number }>("SELECT CAST(COALESCE(MAX(rev), 0) AS INTEGER) AS m FROM shopping_list_tombstones WHERE deleted_at < ?", cut)!.m;
      if (top > 0) this.db.run("UPDATE shopping_list_rev SET pruned_rev = MAX(pruned_rev, ?) WHERE id = 1", top);
      this.db.run("DELETE FROM shopping_list_tombstones WHERE deleted_at < ?", cut);
      this.db.run("DELETE FROM shopping_list_group_trash WHERE deleted_at < ?", cut);
    });
  }

  private split(rows: { kind: string; id: number }[]) {
    const items: number[] = [], groups: number[] = [];
    for (const r of rows) (r.kind === KIND_GROUP ? groups : items).push(r.id);
    return { items, groups };
  }

  /** Items and groups changed at or after `since` (the original, time based cursor; boundary inclusive). */
  changes(since: Date): Changes {
    const now = this.now();
    const out: Changes = { items: [], groups: [], deletedIds: [], deletedGroupIds: [], serverTime: ts(now), rev: 0, fullResync: false };
    this.pruneTombstones(now);
    out.rev = this.rev();
    if (since.getTime() < now.getTime() - TOMBSTONE_TTL_MS) out.fullResync = true;
    const cut = ts(since);
    out.items = this.enrichAll(
      this.db.all<ItemRow>(
        `SELECT i.* FROM shopping_list_items i LEFT JOIN shopping_list_groups g ON g.id = i.group_id
         WHERE i.updated_at >= ? AND (g.id IS NULL OR g.kind <> 'template') ORDER BY i.updated_at, i.id`,
        cut,
      ),
    );
    out.groups = this.groupsOf(this.db.all<GroupRow>("SELECT * FROM shopping_list_groups WHERE updated_at >= ? ORDER BY updated_at, id", cut));
    const t = this.split(this.db.all<{ kind: string; id: number }>("SELECT kind, id FROM shopping_list_tombstones WHERE deleted_at >= ? ORDER BY id", cut));
    out.deletedIds = t.items; out.deletedGroupIds = t.groups;
    return out;
  }

  /** The rev cursor: everything written after rev `sinceRev`. 0, or older than the tombstones kept: full resync. */
  changesSinceRev(sinceRev: number): Changes {
    const now = this.now();
    const out: Changes = { items: [], groups: [], deletedIds: [], deletedGroupIds: [], serverTime: ts(now), rev: 0, fullResync: false };
    this.pruneTombstones(now);
    if (sinceRev < 0) throw invalid("since_rev must be 0 or more");
    const r = this.db.one<{ rev: number; pruned_rev: number }>("SELECT rev, pruned_rev FROM shopping_list_rev WHERE id = 1")!;
    out.rev = r.rev;
    if (sinceRev > r.rev) throw invalid(`since_rev ${sinceRev} is ahead of the server (rev ${r.rev}); start again from 0`);
    if (sinceRev === 0 || sinceRev < r.pruned_rev) { out.fullResync = true; sinceRev = 0; }
    out.items = this.enrichAll(
      this.db.all<ItemRow>(
        `SELECT i.* FROM shopping_list_items i LEFT JOIN shopping_list_groups g ON g.id = i.group_id
         WHERE i.rev > ? AND (g.id IS NULL OR g.kind <> 'template') ORDER BY i.rev`,
        sinceRev,
      ),
    );
    out.groups = this.groupsOf(this.db.all<GroupRow>("SELECT * FROM shopping_list_groups WHERE rev > ? ORDER BY rev", sinceRev));
    if (!out.fullResync) {
      const t = this.split(this.db.all<{ kind: string; id: number }>("SELECT kind, id FROM shopping_list_tombstones WHERE rev > ? ORDER BY rev", sinceRev));
      out.deletedIds = t.items; out.deletedGroupIds = t.groups;
    }
    return out;
  }

  // ------------------------------------------------------------------ groups

  groupsOf(rows: GroupRow[]): Group[] {
    const counts = new Map<number, { n: number; c: number }>();
    for (const c of this.db.all<{ group_id: number; item_count: number; checked_count: number }>(
      "SELECT group_id, COUNT(*) AS item_count, CAST(COALESCE(SUM(checked_at IS NOT NULL), 0) AS INTEGER) AS checked_count FROM shopping_list_items WHERE group_id IS NOT NULL GROUP BY group_id",
    ))
      counts.set(c.group_id, { n: c.item_count, c: c.checked_count });
    return rows.map((r) => ({ ...r, itemCount: counts.get(r.id)?.n ?? 0, checkedCount: counts.get(r.id)?.c ?? 0 }));
  }

  private groupItems(id: number): Item[] {
    return this.enrichAll(this.db.all<ItemRow>("SELECT * FROM shopping_list_items WHERE group_id = ? ORDER BY created_at, id", id));
  }

  loadGroup(id: number, withItems: boolean): Group {
    const row = this.getGroupRow(id);
    if (!row) throw notFound();
    const g = this.groupsOf([row])[0];
    if (withItems) g.items = this.groupItems(id);
    return g;
  }

  getGroup(id: number) {
    return this.loadGroup(id, true);
  }

  listGroups(kind: string, includeArchived: boolean, withItems: boolean): Group[] {
    if (kind !== "" && kind !== KIND_CHECKLIST && kind !== KIND_TEMPLATE) throw invalid("kind must be checklist or template");
    const rows = this.db.all<GroupRow>(
      `SELECT * FROM shopping_list_groups WHERE (? = '' OR kind = ?) AND (? = 1 OR archived_at IS NULL)
       ORDER BY archived_at IS NOT NULL, sort, id`,
      kind, kind, includeArchived ? 1 : 0,
    );
    const gs = this.groupsOf(rows);
    if (withItems) for (const g of gs) g.items = this.groupItems(g.id);
    return gs;
  }

  private normalise(inp: GroupInput): GroupInput {
    const o = { ...inp };
    o.name = cleanName(o.name);
    if (o.kind === "") o.kind = KIND_CHECKLIST;
    else if (o.kind !== KIND_CHECKLIST && o.kind !== KIND_TEMPLATE) throw invalid("kind must be checklist or template");
    if (o.source === "") o.source = SOURCE_USER;
    else if (o.source !== SOURCE_USER && o.source !== SOURCE_ASSISTANT) throw invalid("source must be user or assistant");
    o.clientId = o.clientId.trim();
    o.externalRef = o.externalRef.trim();
    if (o.clientId.length > 100 || o.externalRef.length > 100) throw invalid("client_id and external_ref are at most 100 characters");
    if (o.items.length > MAX_GROUP_ITEMS) throw invalid(`at most ${MAX_GROUP_ITEMS} items at once`);
    return o;
  }

  /** Every line is prepared before anything is written, so a bad line fails the whole call. */
  private resolveLines(lines: Input[], source: string): Input[] {
    return lines.map((l, i) => {
      const x = { ...l, clientId: "", groupId: null as number | null };
      if (x.source === "") x.source = source;
      try {
        return this.resolve(x);
      } catch (e) {
        if (e instanceof ApiError && e.status === 400) throw new ApiError(400, e.title, `item ${i + 1}: ${e.detail}`);
        throw e;
      }
    });
  }

  /**
   * Makes a group and all its items in one transaction. With a client_id a repeat returns the group the first
   * call made; with an external_ref (assistants) a repeat returns the existing group of that source and ref.
   */
  createGroup(raw: GroupInput): GroupResult {
    const inp = this.normalise(raw);
    const replayed = this.replayGroup(inp);
    if (replayed) return replayed;
    const lines = this.resolveLines(inp.items, inp.source);
    let gid = 0;
    let ids: number[] = [];
    try {
      this.db.tx(() => {
        const now = this.stamp();
        let sort: number;
        if (inp.sort !== null) sort = inp.sort;
        else sort = this.db.one<{ m: number }>("SELECT CAST(COALESCE(MAX(sort), 0) AS INTEGER) AS m FROM shopping_list_groups")!.m + 1;
        gid = this.db.insert(
          "INSERT INTO shopping_list_groups (name, kind, note, source, external_ref, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          inp.name, inp.kind, inp.note, inp.source, nullIfEmpty(inp.externalRef), sort, now, now,
        );
        if (inp.clientId !== "") this.putClientId(inp.clientId, gid, KIND_GROUP, now);
        ids = [];
        lines.forEach((l, i) => {
          const r = this.addItemTx({ ...l, groupId: gid }, now);
          ids.push(r.id);
          if (inp.clientId !== "") this.putClientId(lineKey(inp.clientId, i), r.id, KIND_ITEM, now);
        });
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        const r = this.replayGroup(inp);
        if (r) return r;
      }
      throw e;
    }
    return { group: this.loadGroup(gid, true), itemIds: ids, created: true };
  }

  private replayGroup(inp: { clientId: string; externalRef: string; source: string; items: Input[] }): GroupResult | null {
    if (inp.clientId !== "") {
      const ref = this.db.one<{ item_id: number; kind: string }>("SELECT item_id, kind FROM shopping_list_client_ids WHERE client_id = ?", inp.clientId);
      if (ref) {
        if (ref.kind !== KIND_GROUP) throw conflictErr("client_id was used for an item");
        if (!this.getGroupRow(ref.item_id)) throw gone();
        const g = this.loadGroup(ref.item_id, true);
        const ids: number[] = [];
        for (let i = 0; i < MAX_GROUP_ITEMS; i++) {
          const r = this.db.one<{ item_id: number }>("SELECT item_id FROM shopping_list_client_ids WHERE client_id = ?", lineKey(inp.clientId, i));
          if (!r) break;
          ids.push(r.item_id);
        }
        return { group: g, itemIds: ids, created: false };
      }
    }
    if (inp.externalRef !== "") {
      const row = this.db.one<GroupRow>("SELECT * FROM shopping_list_groups WHERE source = ? AND external_ref = ?", inp.source, inp.externalRef);
      if (row) return { group: this.loadGroup(row.id, true), itemIds: [], created: false };
    }
    return null;
  }

  updateGroup(id: number, p: GroupPatch): Group {
    this.db.tx(() => {
      const g = this.getGroupRow(id);
      if (!g) throw notFound();
      const now = this.stamp();
      let name = g.name, note = g.note, sort = g.sort, archived = g.archived_at;
      if (p.name !== undefined) name = cleanName(p.name);
      if (p.note !== undefined) note = nullIfEmpty(p.note.trim());
      if (p.sort !== undefined) sort = p.sort;
      if (p.archived !== undefined) {
        if (p.archived && g.archived_at === null) archived = now;
        else if (!p.archived) archived = null;
      }
      this.db.run("UPDATE shopping_list_groups SET name = ?, note = ?, sort = ?, archived_at = ?, updated_at = ? WHERE id = ?", name, note, sort, archived, now, id);
    });
    return this.loadGroup(id, true);
  }

  /** Puts items into a group (merging same-product lines) and returns them in request order. */
  addItems(groupId: number, lines: Input[], source: string): Item[] {
    if (lines.length === 0) throw invalid("items must not be empty");
    if (lines.length > MAX_GROUP_ITEMS) throw invalid(`at most ${MAX_GROUP_ITEMS} items at once`);
    if (source === "") source = SOURCE_USER;
    if (!this.getGroupRow(groupId)) throw notFound();
    const prepared = this.resolveLines(lines, source);
    const ids: number[] = [];
    this.db.tx(() => {
      const now = this.stamp();
      for (const l of prepared) ids.push(this.addItemTx({ ...l, groupId }, now).id);
    });
    return this.itemsByID(ids);
  }

  /**
   * Moves an item to a group, or to the main list (groupId null). If the target already has the same product open
   * the quantities are added and the target item is returned. Template items cannot move, nothing moves into one.
   */
  moveItem(itemId: number, groupId: number | null): Item {
    let out = 0;
    this.db.tx(() => {
      const it = this.getItemRow(itemId);
      if (!it) throw notFound();
      out = it.id;
      if (sameGroup(it.group_id, groupId)) return;
      if (it.group_id !== null) {
        const src = this.getGroupRow(it.group_id);
        if (src && src.kind === KIND_TEMPLATE) throw invalid("template items cannot be moved");
      }
      if (groupId !== null) {
        const dst = this.getGroupRow(groupId);
        if (!dst) throw notFound(`group ${groupId}`);
        if (dst.kind === KIND_TEMPLATE) throw invalid("cannot move an item into a template");
      }
      const now = this.stamp();
      if (it.checked_at === null && it.product_id !== null) {
        const twin = this.db.one<ItemRow>(
          "SELECT * FROM shopping_list_items WHERE product_id = ? AND checked_at IS NULL AND group_id IS ? LIMIT 1",
          it.product_id, groupId,
        );
        if (twin) {
          const qty = twin.qty ?? 1;
          const add = it.qty ?? 1;
          this.db.run("UPDATE shopping_list_items SET product_id = ?, text = ?, qty = ?, note = ?, updated_at = ? WHERE id = ?", twin.product_id, twin.text, qty + add, twin.note, now, twin.id);
          out = twin.id;
          this.deleteItemTx(it.id, now);
          this.touchGroup(it.group_id, now);
          this.touchGroup(groupId, now);
          return;
        }
      }
      this.db.run("UPDATE shopping_list_items SET group_id = ?, updated_at = ? WHERE id = ?", groupId, now, it.id);
      this.touchGroup(it.group_id, now);
      this.touchGroup(groupId, now);
    });
    return this.enrich(this.mustItem(out));
  }

  /** Deletes a group; with keepItems its items move to the main list, else they are deleted too. Undo-able. */
  deleteGroup(id: number, keepItems: boolean): DeleteResult {
    const res: DeleteResult = { kept: [], deletedItemIds: [], restoreUntil: "" };
    const keptIds: number[] = [];
    this.db.tx(() => {
      const g = this.getGroupRow(id);
      if (!g) throw notFound();
      if (g.kind === KIND_TEMPLATE) keepItems = false;
      const items = this.db.all<ItemRow>("SELECT * FROM shopping_list_items WHERE group_id = ? ORDER BY created_at, id", id);
      const snap = JSON.stringify({ group: g, items });
      const now = this.stamp();
      const mode = keepItems ? "keep" : "delete";
      for (const it of items) {
        if (keepItems) {
          this.db.run("UPDATE shopping_list_items SET group_id = ?, updated_at = ? WHERE id = ?", null, now, it.id);
          keptIds.push(it.id);
          continue;
        }
        this.deleteItemTx(it.id, now);
        res.deletedItemIds.push(it.id);
      }
      this.db.run("DELETE FROM shopping_list_groups WHERE id = ?", id);
      this.recordTombstone(KIND_GROUP, id, now);
      this.db.run(
        `INSERT INTO shopping_list_group_trash (group_id, mode, snapshot, deleted_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (group_id) DO UPDATE SET mode = excluded.mode, snapshot = excluded.snapshot, deleted_at = excluded.deleted_at, restored_at = NULL`,
        id, mode, snap, now,
      );
    });
    res.restoreUntil = ts(new Date(Math.floor(this.now().getTime() / 1000) * 1000 + RESTORE_WINDOW_MS));
    res.kept = this.itemsByID(keptIds);
    return res;
  }

  /** Undoes deleteGroup within the restore window; restoring twice returns the group again. */
  restoreGroup(id: number): Group {
    this.db.tx(() => {
      const tr = this.db.one<{ mode: string; snapshot: string; deleted_at: string; restored_at: string | null }>(
        "SELECT * FROM shopping_list_group_trash WHERE group_id = ?", id,
      );
      if (!tr) throw notFound();
      if (tr.restored_at !== null) return;
      const at = Date.parse(tr.deleted_at);
      if (this.now().getTime() > at + RESTORE_WINDOW_MS) throw new ApiError(410, "item was deleted", "this client_id's item has since been deleted");
      const snap = JSON.parse(tr.snapshot) as { group: GroupRow; items: ItemRow[] };
      const now = this.stamp();
      const g = snap.group;
      try {
        this.db.run(
          "INSERT INTO shopping_list_groups (id, name, kind, note, source, external_ref, sort, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          g.id, g.name, g.kind, g.note, g.source, g.external_ref, g.sort, g.archived_at, g.created_at, now,
        );
      } catch (e) {
        if (isUniqueViolation(e)) throw conflictErr("another group already uses this external_ref");
        throw e;
      }
      for (const it of snap.items) {
        const cur = this.getItemRow(it.id);
        if (cur) {
          if (tr.mode === "keep" && cur.group_id === null) this.db.run("UPDATE shopping_list_items SET group_id = ?, updated_at = ? WHERE id = ?", g.id, now, it.id);
          continue; // the id now belongs to something else, or the user moved the item on: leave it
        }
        if (tr.mode !== "delete") continue;
        let pid = it.product_id;
        if (pid !== null && !this.db.one("SELECT id FROM products WHERE id = ? AND deleted_at IS NULL", pid)) pid = null;
        this.db.run(
          `INSERT INTO shopping_list_items (id, product_id, text, qty, note, checked_at, group_id, source, created_at, updated_at,
                                            check_source, checked_receipt_id, checked_line_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          it.id, pid, it.text, it.qty, it.note, it.checked_at, g.id, it.source, it.created_at, now, it.check_source, it.checked_receipt_id, it.checked_line_id,
        );
      }
      this.db.run("UPDATE shopping_list_group_trash SET restored_at = ? WHERE group_id = ?", now, id);
    });
    return this.loadGroup(id, true);
  }

  /** Starts a checklist from a template: same items, all unchecked. */
  instantiate(templateId: number, name: string, clientId: string, source: string): GroupResult {
    return this.clone(templateId, KIND_TEMPLATE, KIND_CHECKLIST, name, clientId, source);
  }
  /** Saves a checklist's items (unchecked) as a template. */
  saveAsTemplate(groupId: number, name: string, clientId: string): GroupResult {
    return this.clone(groupId, KIND_CHECKLIST, KIND_TEMPLATE, name, clientId, "");
  }

  private clone(srcId: number, srcKind: string, dstKind: string, name: string, clientId: string, source: string): GroupResult {
    clientId = clientId.trim();
    if (clientId.length > 100) throw invalid("client_id is too long");
    if (source === "") source = SOURCE_USER;
    if (source !== SOURCE_USER && source !== SOURCE_ASSISTANT) throw invalid("source must be user or assistant");
    const probe = { clientId, externalRef: "", source: "", items: [] as Input[] };
    if (clientId !== "") {
      const r = this.replayGroup(probe);
      if (r) return r;
    }
    let gid = 0;
    const ids: number[] = [];
    try {
      this.db.tx(() => {
        const src = this.getGroupRow(srcId);
        if (!src) throw notFound();
        if (src.kind !== srcKind) throw invalid(`group ${srcId} is a ${src.kind}, expected a ${srcKind}`);
        if (name.trim() === "") name = src.name;
        name = cleanName(name);
        const items = this.db.all<ItemRow>("SELECT * FROM shopping_list_items WHERE group_id = ? ORDER BY created_at, id", srcId);
        const now = this.stamp();
        const max = this.db.one<{ m: number }>("SELECT CAST(COALESCE(MAX(sort), 0) AS INTEGER) AS m FROM shopping_list_groups")!.m;
        gid = this.db.insert(
          "INSERT INTO shopping_list_groups (name, kind, note, source, external_ref, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          name, dstKind, src.note, source, null, max + 1, now, now,
        );
        if (clientId !== "") this.putClientId(clientId, gid, KIND_GROUP, now);
        items.forEach((it, i) => {
          const id = this.db.insert(
            "INSERT INTO shopping_list_items (product_id, text, qty, note, group_id, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            it.product_id, it.text, it.qty, it.note, gid, source, now, now,
          );
          ids.push(id);
          if (clientId !== "") this.putClientId(lineKey(clientId, i), id, KIND_ITEM, now);
        });
      });
    } catch (e) {
      if (clientId !== "" && isUniqueViolation(e)) {
        const r = this.replayGroup(probe);
        if (r) return r;
      }
      throw e;
    }
    return { group: this.loadGroup(gid, true), itemIds: ids, created: true };
  }
}

const lineKey = (clientId: string, i: number) => `${clientId}#${i}`;

/** Cents per base unit for a paid line, like Go `stats.UnitPrice`. */
export function unitPrice(paid: number, qty: number, unit: string, netQty: number | null, netUnit: string | null): { cents: number; base: string } {
  if (qty <= 0) qty = 1;
  if (unit === "kg") return { cents: goRound(paid / qty), base: "kg" };
  if (unit === "l") return { cents: goRound(paid / qty), base: "l" };
  if (netQty !== null && netQty > 0 && netUnit !== null) {
    if (netUnit === "g") return { cents: goRound(paid / ((qty * netQty) / 1000)), base: "kg" };
    if (netUnit === "ml") return { cents: goRound(paid / ((qty * netQty) / 1000)), base: "l" };
    if (netUnit === "pc") return { cents: goRound(paid / (qty * netQty)), base: "pc" };
  }
  return { cents: goRound(paid / qty), base: "pc" };
}

export { chunks, qmarks };
