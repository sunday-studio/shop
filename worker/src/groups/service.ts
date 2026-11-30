/**
 * Product groups: "same kind of item" sets the user confirms once (the house-brand milk of two shops), on-demand
 * suggestions, and exact undo. Port of api/internal/listplan/groups.go and suggest.go.
 */
import type { Db } from "../db";
import { ts } from "../db";
import { ApiError } from "../http";
import { normalise, score } from "./match";

export const UNDO_WINDOW_MS = 30 * 24 * 3600 * 1000;
export const MAX_SUGGESTIONS = 50;
export const SUGGEST_MIN_SCORE = 0.8;
const SUGGEST_TTL_MS = 60_000;
const MAX_NAME_RUNES = 100;

const notFound = () => new ApiError(404, "not found");
const invalid = (m: string) => new ApiError(400, "invalid input", "invalid input: " + m);
const conflict = (m: string) => new ApiError(409, "conflict", "conflict: " + m);

/** The group a live product counts in: its own, or the group of a product merged into it. */
const EFFECTIVE_GROUP = `COALESCE(p.group_id, (SELECT m.group_id FROM products m WHERE m.merged_into_id = p.id AND m.group_id IS NOT NULL ORDER BY m.id LIMIT 1))`;

export interface ShopRef { id: number; name: string; chain?: string }
export interface Member {
  product_id: number; name: string; name_en?: string; brand?: string; category_id: number | null; base_unit: string;
  pack_size_known: boolean; shops: ShopRef[]; purchases: number; last_bought_at: string | null;
}
export interface Group {
  id: number; name: string; category_id: number | null; base_unit: string; created_at: string; updated_at: string;
  members: Member[]; shop_count: number;
}
export interface Result { group: Group | null; op_id: number; dissolved_group_ids: number[] }
export interface SuggestedProduct { product_id: number; name: string; name_en?: string; group_id: number | null; shops: ShopRef[] }
export interface Suggestion { a: SuggestedProduct; b: SuggestedProduct; score: number; reason: string }

interface ProdRow {
  id: number; name: string; nameEN: string; brand: string; categoryId: number | null;
  netQty: number | null; netUnit: string | null; group: number | null;
}
interface GroupRow { id: number; name: string; category_id: number | null; base_unit: string | null; created_at: string; updated_at: string }
interface ProdGroup { id: number; group: number | null }
interface Snapshot { groups?: GroupRow[]; created?: number[]; products?: ProdGroup[]; denied?: [number, number][]; denied_removed?: [number, number][] }

/** g -> kg, ml -> l, pc -> pc; no size means "pc" with known=false. */
function unitOf(qty: number | null, unit: string | null): { base: string; known: boolean } {
  if (qty != null && qty > 0 && unit != null) {
    if (unit === "g") return { base: "kg", known: true };
    if (unit === "ml") return { base: "l", known: true };
    if (unit === "pc") return { base: "pc", known: true };
  }
  return { base: "pc", known: false };
}

function cleanName(name: string): string {
  const n = name.trim();
  if (n === "") throw invalid("name is required");
  if ([...n].length > MAX_NAME_RUNES) throw invalid(`name is too long (max ${MAX_NAME_RUNES} characters)`);
  return n;
}

const ordered = (a: number, b: number): [number, number] => (a > b ? [b, a] : [a, b]);
const uniq = (ids: number[]) => [...new Set(ids)];

function chunks<T>(xs: T[], n = 90): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}
const marks = (n: number) => Array(n).fill("?").join(",");

function loadProducts(db: Db, where: string, ...args: unknown[]): ProdRow[] {
  return db
    .all<Record<string, number | string | null>>(
      `SELECT p.id, p.name, COALESCE(p.name_en, '') AS name_en, COALESCE(p.brand, '') AS brand, p.category_id, p.net_quantity, p.net_unit,
              ${EFFECTIVE_GROUP} AS grp FROM products p WHERE p.deleted_at IS NULL AND ${where} ORDER BY p.id`,
      ...args,
    )
    .map((r) => ({
      id: r.id as number, name: r.name as string, nameEN: r.name_en as string, brand: r.brand as string,
      categoryId: r.category_id as number | null, netQty: r.net_quantity as number | null, netUnit: r.net_unit as string | null,
      group: r.grp as number | null,
    }));
}

interface ShopInfo { purchases: number; last: string; shops: Map<number, ShopRef> }

/** Per product: the shops it was bought at (dated, paid purchases) and when last. */
function purchaseInfo(db: Db, ids: number[]): Map<number, ShopInfo> {
  const out = new Map<number, ShopInfo>();
  for (const part of chunks(ids)) {
    const rows = db.all<{ product_id: number; shop_id: number; name: string; chain: string; n: number; last: string }>(
      `SELECT pp.product_id, pp.shop_id, s.name, COALESCE(s.chain, '') AS chain, COUNT(*) AS n, MAX(pp.purchased_at) AS last
       FROM price_points pp JOIN shops s ON s.id = pp.shop_id AND s.deleted_at IS NULL
       WHERE pp.product_id IN (${marks(part.length)}) AND pp.purchased_at IS NOT NULL AND pp.paid_cents > 0
       GROUP BY pp.product_id, pp.shop_id`,
      ...part,
    );
    for (const r of rows) {
      let si = out.get(r.product_id);
      if (!si) out.set(r.product_id, (si = { purchases: 0, last: "", shops: new Map() }));
      si.purchases += r.n;
      if (r.last > si.last) si.last = r.last;
      si.shops.set(r.shop_id, r.chain ? { id: r.shop_id, name: r.name, chain: r.chain } : { id: r.shop_id, name: r.name });
    }
  }
  return out;
}

const shopList = (si: ShopInfo | undefined): ShopRef[] => (si ? [...si.shops.values()].sort((a, b) => a.id - b.id) : []);

const GROUP_COLS = "id, name, category_id, base_unit, created_at, updated_at";
const getGroupRow = (db: Db, id: number): GroupRow => {
  const g = db.one<GroupRow>(`SELECT ${GROUP_COLS} FROM product_groups WHERE id = ?`, id);
  if (!g) throw notFound();
  return g;
};

/** Collects a snapshot while a transaction edits groups. */
class Change {
  snap: Snapshot = {};
  private seen = new Set<number>();
  private gone = new Set<number>();
  constructor(private db: Db, readonly at: string) {}

  recordGroup(id: number) {
    if (this.gone.has(id)) return;
    this.gone.add(id);
    const g = this.db.one<GroupRow>(`SELECT ${GROUP_COLS} FROM product_groups WHERE id = ?`, id);
    if (g) (this.snap.groups ??= []).push(g);
  }

  created(id: number) { (this.snap.created ??= []).push(id); }

  /** Put a product (and anything merged into it) in a group, or in none when to is null. */
  setGroup(productId: number, to: number | null) {
    const touched = this.db.all<{ id: number; group_id: number | null }>(
      "SELECT id, group_id FROM products WHERE id = ? OR (merged_into_id = ? AND group_id IS NOT NULL)", productId, productId,
    );
    for (const t of touched) {
      if (!this.seen.has(t.id)) {
        this.seen.add(t.id);
        (this.snap.products ??= []).push({ id: t.id, group: t.group_id });
      }
      this.db.run("UPDATE products SET group_id = ?, updated_at = ? WHERE id = ?", t.id === productId ? to : null, this.at, t.id);
    }
  }

  memberIds(group: number): number[] {
    return loadProducts(this.db, `${EFFECTIVE_GROUP} = ?`, group).map((p) => p.id);
  }

  /** Recompute category and unit from members; a group with fewer than two members is dissolved. True if it still exists. */
  refresh(group: number): boolean {
    this.recordGroup(group);
    const ps = loadProducts(this.db, `${EFFECTIVE_GROUP} = ?`, group);
    if (ps.length < 2) {
      for (const p of ps) this.setGroup(p.id, null);
      this.db.run("DELETE FROM product_groups WHERE id = ?", group);
      return false;
    }
    let cat: number | null = null, base = "pc", haveBase = false;
    for (const p of ps) {
      if (cat === null && p.categoryId !== null) cat = p.categoryId;
      const u = unitOf(p.netQty, p.netUnit);
      if (u.known && !haveBase) { base = u.base; haveBase = true; }
    }
    this.db.run("UPDATE product_groups SET category_id = ?, base_unit = ?, updated_at = ? WHERE id = ?", cat, base, this.at, group);
    return true;
  }

  finish(kind: string): number {
    return this.db.insert("INSERT INTO product_group_ops (kind, snapshot, created_at) VALUES (?, ?, ?)", kind, JSON.stringify(this.snap), this.at);
  }
}

export class GroupsService {
  private cache: { at: number; items: Suggestion[] } | null = null;

  constructor(private db: Db, private clock: () => Date = () => new Date()) {}

  private stamp = () => ts(this.clock());

  private tx<T>(fn: () => T): T {
    const r = this.db.tx(fn);
    this.cache = null;
    return r;
  }

  // ------------------------------------------------------------ reads

  private build(rows: GroupRow[]): Group[] {
    const ps = loadProducts(this.db, `${EFFECTIVE_GROUP} IS NOT NULL`);
    const info = purchaseInfo(this.db, ps.map((p) => p.id));
    const byGroup = new Map<number, Member[]>();
    const groupShops = new Map<number, Set<number>>();
    for (const p of ps) {
      const { base, known } = unitOf(p.netQty, p.netUnit);
      const si = info.get(p.id);
      const m: Member = {
        product_id: p.id, name: p.name, category_id: p.categoryId, base_unit: base, pack_size_known: known,
        shops: shopList(si), purchases: si?.purchases ?? 0, last_bought_at: si?.last ? si.last : null,
      };
      if (p.nameEN) m.name_en = p.nameEN;
      if (p.brand) m.brand = p.brand;
      const g = p.group!;
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g)!.push(m);
      if (!groupShops.has(g)) groupShops.set(g, new Set());
      for (const sh of m.shops) groupShops.get(g)!.add(sh.id);
    }
    return rows.map((r) => ({
      id: r.id, name: r.name, category_id: r.category_id, base_unit: r.base_unit ?? "", created_at: r.created_at, updated_at: r.updated_at,
      members: byGroup.get(r.id) ?? [], shop_count: groupShops.get(r.id)?.size ?? 0,
    }));
  }

  groups(): Group[] {
    return this.build(this.db.all<GroupRow>(`SELECT ${GROUP_COLS} FROM product_groups ORDER BY name COLLATE NOCASE, id`));
  }

  getGroup(id: number): Group {
    return this.build([getGroupRow(this.db, id)])[0];
  }

  rename(id: number, rawName: string): Group {
    const name = cleanName(rawName);
    if (this.db.run("UPDATE product_groups SET name = ?, updated_at = ? WHERE id = ?", name, this.stamp(), id).rowsWritten === 0) throw notFound();
    this.cache = null;
    return this.getGroup(id);
  }

  // --------------------------------------------------------- changes

  /** Say the given products are the same kind of item; existing groups they belong to are pulled in. */
  confirm(rawIds: number[], rawName: string): Result {
    const productIds = uniq(rawIds);
    if (productIds.length < 2) throw invalid("at least two different products are needed");
    if (productIds.length > 50) throw invalid("at most 50 products at once");
    let name = rawName.trim();
    if (name !== "") name = cleanName(name);
    const res: Result = { group: null, op_id: 0, dissolved_group_ids: [] };
    const gid = this.tx(() => {
      const ps = loadProducts(this.db, `p.id IN (${marks(productIds.length)})`, ...productIds);
      if (ps.length !== productIds.length) throw invalid("a product does not exist");
      const c = new Change(this.db, this.stamp());
      const existing = uniq(ps.filter((p) => p.group !== null).map((p) => p.group!)).sort((a, b) => a - b);
      let all = [...productIds];
      for (const g of existing) all.push(...c.memberIds(g));
      all = uniq(all);
      let target: number;
      if (existing.length === 0) {
        if (name === "") name = ps.find((p) => p.nameEN)?.nameEN ?? ps[0].name;
        target = this.db.insert("INSERT INTO product_groups (name, created_at, updated_at) VALUES (?, ?, ?)", name, c.at, c.at);
        c.created(target);
      } else {
        target = existing[0];
        c.recordGroup(target);
        if (name !== "") this.db.run("UPDATE product_groups SET name = ?, updated_at = ? WHERE id = ?", name, c.at, target);
      }
      for (const other of existing) {
        if (other !== target) { c.recordGroup(other); res.dissolved_group_ids.push(other); }
      }
      for (const id of all) c.setGroup(id, target);
      for (const other of existing) if (other !== target) this.db.run("DELETE FROM product_groups WHERE id = ?", other);
      c.refresh(target);
      // a pair the user denied earlier is now confirmed
      for (let i = 0; i < all.length; i++) {
        for (let j = i + 1; j < all.length; j++) {
          const [a, b] = ordered(all[i], all[j]);
          if (this.db.run("DELETE FROM product_group_denied WHERE a_id = ? AND b_id = ?", a, b).rowsWritten > 0) (c.snap.denied_removed ??= []).push([a, b]);
        }
      }
      res.op_id = c.finish("confirm");
      return target;
    });
    res.group = this.getGroup(gid);
    return res;
  }

  /** Group id disappears into intoId: its members move over. */
  merge(id: number, intoId: number): Result {
    if (id === intoId) throw invalid("a group cannot be merged into itself");
    const res: Result = { group: null, op_id: 0, dissolved_group_ids: [] };
    this.tx(() => {
      getGroupRow(this.db, id);
      getGroupRow(this.db, intoId);
      const c = new Change(this.db, this.stamp());
      c.recordGroup(id);
      c.recordGroup(intoId);
      for (const m of c.memberIds(id)) c.setGroup(m, intoId);
      this.db.run("DELETE FROM product_groups WHERE id = ?", id);
      res.dissolved_group_ids = [id];
      c.refresh(intoId);
      res.op_id = c.finish("merge");
    });
    res.group = this.getGroup(intoId);
    return res;
  }

  /** Take products out of a group; with keepTogether (and at least two) they form a new group. */
  split(id: number, rawIds: number[], keepTogether: boolean, rawName: string): Result {
    const productIds = uniq(rawIds);
    if (productIds.length === 0) throw invalid("product_ids is required");
    let newName = rawName.trim();
    if (newName !== "") newName = cleanName(newName);
    const res: Result = { group: null, op_id: 0, dissolved_group_ids: [] };
    let stillThere = false, newId = 0;
    this.tx(() => {
      const g = getGroupRow(this.db, id);
      const c = new Change(this.db, this.stamp());
      const members = c.memberIds(id);
      for (const p of productIds) if (!members.includes(p)) throw invalid(`product ${p} is not in this group`);
      c.recordGroup(id);
      if (keepTogether && productIds.length >= 2 && productIds.length < members.length) {
        if (newName === "") newName = g.name;
        newId = this.db.insert("INSERT INTO product_groups (name, created_at, updated_at) VALUES (?, ?, ?)", newName, c.at, c.at);
        c.created(newId);
      }
      for (const p of productIds) c.setGroup(p, newId !== 0 ? newId : null);
      if (newId !== 0) c.refresh(newId);
      stillThere = c.refresh(id);
      if (!stillThere) res.dissolved_group_ids = [id];
      res.op_id = c.finish("split");
    });
    const show = stillThere ? id : newId;
    if (show !== 0) res.group = this.getGroup(show);
    return res;
  }

  /** Dissolve a group: its products stay, the grouping goes. */
  delete(id: number): Result {
    const res: Result = { group: null, op_id: 0, dissolved_group_ids: [] };
    this.tx(() => {
      getGroupRow(this.db, id);
      const c = new Change(this.db, this.stamp());
      c.recordGroup(id);
      for (const m of c.memberIds(id)) c.setGroup(m, null);
      this.db.run("DELETE FROM product_groups WHERE id = ?", id);
      res.dissolved_group_ids = [id];
      res.op_id = c.finish("delete");
    });
    return res;
  }

  /** Record that two products are NOT the same kind of item; the pair is not suggested again. */
  deny(a0: number, b0: number): number {
    if (a0 === b0) throw invalid("two different products are needed");
    const [a, b] = ordered(a0, b0);
    return this.tx(() => {
      const ps = loadProducts(this.db, "p.id IN (?, ?)", a, b);
      if (ps.length !== 2) throw invalid("a product does not exist");
      if (ps[0].group !== null && ps[0].group === ps[1].group) throw conflict("these two are already in one group; split them first");
      const c = new Change(this.db, this.stamp());
      if (this.db.run("INSERT OR IGNORE INTO product_group_denied (a_id, b_id, created_at) VALUES (?, ?, ?)", a, b, c.at).rowsWritten > 0) {
        (c.snap.denied ??= []).push([a, b]);
      }
      return c.finish("deny");
    });
  }

  /** Reverse a group change exactly. Within the undo window, once. */
  undo(opId: number): Result {
    const res: Result = { group: null, op_id: opId, dissolved_group_ids: [] };
    let focus = 0;
    this.tx(() => {
      const op = this.db.one<{ snapshot: string; created_at: string; undone_at: string | null }>(
        "SELECT snapshot, created_at, undone_at FROM product_group_ops WHERE id = ?", opId,
      );
      if (!op) throw notFound();
      if (op.undone_at) throw conflict("already undone");
      const created = Date.parse(op.created_at);
      if (!Number.isNaN(created) && this.clock().getTime() - created > UNDO_WINDOW_MS) throw conflict("too old to undo");
      const snap = JSON.parse(op.snapshot) as Snapshot;
      const at = this.stamp();
      // groups first (products may point at them), then products, then the groups that did not exist
      for (const g of snap.groups ?? []) {
        this.db.run(
          "INSERT OR REPLACE INTO product_groups (id, name, category_id, base_unit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          g.id, g.name, g.category_id, g.base_unit, g.created_at, g.updated_at,
        );
        if (focus === 0) focus = g.id;
      }
      for (const p of snap.products ?? []) this.db.run("UPDATE products SET group_id = ?, updated_at = ? WHERE id = ?", p.group, at, p.id);
      for (const id of snap.created ?? []) this.db.run("DELETE FROM product_groups WHERE id = ?", id);
      for (const d of snap.denied ?? []) this.db.run("DELETE FROM product_group_denied WHERE a_id = ? AND b_id = ?", d[0], d[1]);
      for (const d of snap.denied_removed ?? []) this.db.run("INSERT OR IGNORE INTO product_group_denied (a_id, b_id, created_at) VALUES (?, ?, ?)", d[0], d[1], at);
      this.db.run("UPDATE product_group_ops SET undone_at = ? WHERE id = ?", at, opId);
    });
    if (focus !== 0) {
      try { res.group = this.getGroup(focus); } catch { /* the group no longer exists */ }
    }
    return res;
  }

  // ------------------------------------------------------ suggestions

  suggestions(limit: number): Suggestion[] {
    if (limit <= 0 || limit > MAX_SUGGESTIONS) limit = MAX_SUGGESTIONS;
    const t = this.clock().getTime();
    if (!this.cache || t - this.cache.at >= SUGGEST_TTL_MS) this.cache = { at: t, items: this.compute() };
    return this.cache.items.slice(0, limit);
  }

  suggestionCount(): number {
    return this.suggestions(MAX_SUGGESTIONS).length;
  }

  private shopWords(): Set<string> {
    const out = new Set<string>();
    for (const r of this.db.all<{ name: string; chain: string }>("SELECT name, COALESCE(chain, '') AS chain FROM shops WHERE deleted_at IS NULL")) {
      for (const w of normalise(r.name + " " + r.chain).split(" ")) if (w.length >= 2) out.add(w);
    }
    return out;
  }

  private compute(): Suggestion[] {
    const words = this.shopWords();
    const ps = loadProducts(
      this.db,
      "EXISTS (SELECT 1 FROM price_points pp WHERE pp.product_id = p.id AND pp.purchased_at IS NOT NULL AND pp.paid_cents > 0)",
    );
    const info = purchaseInfo(this.db, ps.map((p) => p.id));
    const pairs = new Set<string>();
    for (const q of ["SELECT a_id, b_id FROM product_group_denied", "SELECT a_id, b_id FROM product_distinct"]) {
      for (const r of this.db.all<{ a_id: number; b_id: number }>(q)) pairs.add(r.a_id + ":" + r.b_id);
    }
    type SP = ProdRow & { norm: string; normEN: string; shops: Map<number, ShopRef> };
    const blocks = new Map<string, SP[]>();
    for (const p of ps) {
      if (p.categoryId === null) continue;
      const si = info.get(p.id);
      if (!si || si.shops.size === 0) continue;
      const norm = comparable(p.name, words);
      if (norm === "") continue;
      const sp: SP = { ...p, norm, normEN: p.nameEN ? comparable(p.nameEN, words) : "", shops: si.shops };
      const k = p.categoryId + "|" + unitOf(p.netQty, p.netUnit).base;
      if (!blocks.has(k)) blocks.set(k, []);
      blocks.get(k)!.push(sp);
    }
    const best = new Map<string, Suggestion>();
    const keyOf = (p: SP) => (p.group !== null ? "g" + p.group : "p" + p.id);
    const sugOf = (p: SP): SuggestedProduct => {
      const o: SuggestedProduct = { product_id: p.id, name: p.name, group_id: p.group, shops: shopList(info.get(p.id)) };
      if (p.nameEN) o.name_en = p.nameEN;
      return o;
    };
    for (const list of blocks.values()) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          if (a.group !== null && a.group === b.group) continue;
          const [lo, hi] = ordered(a.id, b.id);
          if (pairs.has(lo + ":" + hi)) continue;
          if (new Set([...a.shops.keys(), ...b.shops.keys()]).size < 2) continue; // nothing to compare prices across
          let s = score(a.norm, b.norm);
          if (a.normEN && b.normEN) s = Math.max(s, score(a.normEN, b.normEN));
          if (s < SUGGEST_MIN_SCORE) continue;
          let ka = keyOf(a), kb = keyOf(b);
          if (ka > kb) [ka, kb] = [kb, ka];
          const k = ka + "," + kb;
          const cur = best.get(k);
          if (cur && (cur.score > s || (cur.score === s && cur.a.product_id < a.id))) continue;
          best.set(k, { a: sugOf(a), b: sugOf(b), score: s, reason: "similar_name_other_shop" });
        }
      }
    }
    return [...best.values()].sort((x, y) => y.score - x.score || x.a.product_id - y.a.product_id || x.b.product_id - y.b.product_id);
  }
}

/** Store-brand and generic words that say nothing about what the product is. */
const BRAND_WORDS = new Set([
  "ah", "jumbo", "dirk", "lidl", "aldi", "plus", "huismerk", "gwoon", "euroshopper", "basic", "de", "beste", "1", "everyday",
  "boni", "spar", "coop", "vomar", "hoogvliet", "deka", "poiesz", "emte", "ekoplaza", "marqt", "picnic",
]);
const sizeToken = /^\d+([.,]\d+)?(g|gr|kg|ml|cl|dl|l|ltr|st|stuks|x|pk|stk)?$/;

/** Strip store-brand words, shop names and pack sizes from a name. */
function comparable(name: string, shopWords: Set<string>): string {
  const keep: string[] = [];
  for (let w of normalise(name).split(" ")) {
    w = w.replace(/^[.,/]+|[.,/]+$/g, "");
    if (w === "" || BRAND_WORDS.has(w) || shopWords.has(w) || sizeToken.test(w)) continue;
    keep.push(w);
  }
  return keep.join(" ");
}
