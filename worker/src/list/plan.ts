/**
 * GET /v1/list/plan: which shop for which item on the open list. Port of api/internal/listplan/plan.go.
 *
 * Prices come only from ok receipts with a date and a shop (price_points view); an item's price at a shop is the
 * median of its last 3 purchases there inside the window (90 days, 30 for fresh produce); items in a product group
 * are priced from every member; prices in different base units are never mixed. The usual shop is the one with
 * the most receipts in the last 90 days; the plan tries it alone and with up to max_stops-1 of the next shops.
 */
import type { Db } from "../db";
import { ts } from "../db";
import { ApiError } from "../http";
import { GroupsService } from "../groups/service";
import { chunks, goRound, qmarks, uniq } from "./util";

export const DEFAULT_EXTRA_STOP_CENTS = 250;
export const MAX_EXTRA_STOP_CENTS = 2000;
export const DEFAULT_MAX_STOPS = 2;
export const MAX_MAX_STOPS = 3;
export const WINDOW_DAYS = 90;
export const FRESH_WINDOW_DAYS = 30;
export const LAST_PURCHASES = 3;
export const MIN_COMPARED = 2;
const MAX_CANDIDATES = 4;
const SETTINGS_KEY = "list_plan";
/** Go `listplan.MaxSuggestions`. */
export const MAX_PAIR_SUGGESTIONS = 50;

const STATUS_SPLIT = "split";
const STATUS_ONE_SHOP_FINE = "one_shop_fine";
const STATUS_NOT_ENOUGH = "not_enough_data";
const ITEM_COMPARED = "compared";
const ITEM_ONLY_HERE = "only_here";
const ITEM_ONLY_ELSEWHERE = "only_elsewhere";
const ITEM_NO_PRICE = "no_price";
const CONF_SEEN_ONCE = "seen_once";
const CONF_OLD_PRICE = "old_price";
const CONF_DIFFERENT_PACK = "different_pack";
const CONF_NOT_ENOUGH = "not_enough_data";

const DAY = 24 * 3600 * 1000;
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);

export interface PlanSettings { extra_stop_cents: number; max_stops: number }
export interface PlanOptions { extraStopCents?: number; maxStops?: number }

const invalidPlan = (msg: string) => new ApiError(400, "invalid input", `invalid input: ${msg}`);

function validateSettings(st: PlanSettings) {
  if (!Number.isInteger(st.extra_stop_cents) || st.extra_stop_cents < 0 || st.extra_stop_cents > MAX_EXTRA_STOP_CENTS)
    throw invalidPlan(`extra_stop_cents must be 0..${MAX_EXTRA_STOP_CENTS}`);
  if (!Number.isInteger(st.max_stops) || st.max_stops < 1 || st.max_stops > MAX_MAX_STOPS) throw invalidPlan(`max_stops must be 1..${MAX_MAX_STOPS}`);
}

/** Group `effectiveGroup`: a product's own group, or the group of a product merged into it. */
const EFFECTIVE_GROUP = `COALESCE(p.group_id, (SELECT m.group_id FROM products m WHERE m.merged_into_id = p.id AND m.group_id IS NOT NULL ORDER BY m.id LIMIT 1))`;

/** An open "same kind of item?" question between two products; supplied by the product-groups module. */
export interface PairSuggestion {
  a: { product_id: number; name: string; shops: { id: number; name: string }[] };
  b: { product_id: number; name: string; shops: { id: number; name: string }[] };
}
export type PairSource = (db: Db, limit: number) => PairSuggestion[];
let pairSource: PairSource = (db, limit) => new GroupsService(db).suggestions(limit);
/** Replace where `pair_confirmation` questions come from (default: the product-groups suggestions). */
export function setPairSuggestionSource(fn: PairSource) {
  pairSource = fn;
}

// ---- response types ----
export interface PlanPoint { at: string; unit_cents: number; paid_cents: number; product_id: number; product_name: string }
export interface PlanShopPrice {
  shop_id: number; shop_name: string; unit_cents: number; base_unit: string; purchases: number; latest_at: string;
  age_days: number; is_usual: boolean; points: PlanPoint[];
}
export interface PlanStore {
  shop_id: number; name: string; chain?: string; item_count: number; estimate_cents: number; unpriced_count: number;
  is_usual: boolean; receipts_90d: number;
}
export interface PlanItem {
  item_id: number; text: string; product_id: number | null; product_group_id: number | null; group_id: number | null; qty: number;
  shop_id: number | null; status: string; no_price_reason?: string; unit_cents: number | null; base_unit?: string;
  pack_size_known: boolean; basis?: string; estimate_cents: number | null; saving_cents: number;
  other_prices: { shop_id: number; unit_cents: number }[]; prices: PlanShopPrice[]; confidence: string[];
  last_seen: string | null; last_seen_shop_id: number | null; explanation: string;
  pair_confirmation: Record<string, unknown> | null;
}

interface ShopStat { id: number; name: string; chain: string; receipts: number; last: string }
interface Point {
  at: Date; shop: number; unit: number; base: string; known: boolean; paid: number; product: number; name: string;
  weighed: boolean; qty: number; packBase: number;
}
interface ItemRow { id: number; productId: number | null; text: string; qty: number | null; group: number | null }
interface ProdInfo { id: number; netQty: number | null; netUnit: string | null; category: string }

const isFresh = (category: string) => {
  const c = category.toLowerCase();
  return c.includes("groente") || c.includes("fruit") || c.includes("vegetable") || c.includes("produce");
};

/** Like stats.UnitPrice but also says whether the pack size was known and how big one pack is in base units. */
export function unitPrice(paid: number, qty: number, unit: string, netQty: number | null, netUnit: string | null) {
  if (qty <= 0) qty = 1;
  if (unit === "kg") return { cents: goRound(paid / qty), base: "kg", known: true, packBase: 0 };
  if (unit === "l") return { cents: goRound(paid / qty), base: "l", known: true, packBase: 0 };
  if (netQty !== null && netQty > 0 && netUnit !== null) {
    switch (netUnit) {
      case "g": return { cents: goRound(paid / ((qty * netQty) / 1000)), base: "kg", known: true, packBase: netQty / 1000 };
      case "ml": return { cents: goRound(paid / ((qty * netQty) / 1000)), base: "l", known: true, packBase: netQty / 1000 };
      case "pc": return { cents: goRound(paid / (qty * netQty)), base: "pc", known: true, packBase: netQty };
    }
  }
  return { cents: goRound(paid / qty), base: "pc", known: false, packBase: 0 };
}

export const medianOf = (v: number[]) => {
  const c = [...v].sort((a, b) => a - b);
  const n = c.length;
  return n % 2 === 1 ? c[(n - 1) / 2] : goRound((c[n / 2 - 1] + c[n / 2]) / 2);
};
const medianF = (v: number[]) => {
  const c = [...v].sort((a, b) => a - b);
  const n = c.length;
  return n % 2 === 1 ? c[(n - 1) / 2] : (c[n / 2 - 1] + c[n / 2]) / 2;
};

interface ItemPricing {
  row: ItemRow; members: number[]; groupId: number | null; window: number; refBase: string;
  prices: Map<number, PlanShopPrice>; pieces: boolean; known: boolean; mismatch: boolean; packDiff: boolean; amount: number;
  staleLast: Date | null; staleShop: number; anyPoint: boolean; reason: string; counts: Map<number, number>;
}
const costAt = (ip: ItemPricing, shop: number): number | null => {
  const p = ip.prices.get(shop);
  return p ? goRound(p.unit_cents * ip.amount) : null;
};

export class PlanService {
  constructor(public db: Db, public now: () => Date = () => new Date()) {}

  settings(): PlanSettings {
    let st: PlanSettings = { extra_stop_cents: DEFAULT_EXTRA_STOP_CENTS, max_stops: DEFAULT_MAX_STOPS };
    const r = this.db.one<{ value: string }>("SELECT value FROM settings WHERE key = ?", SETTINGS_KEY);
    if (!r) return st;
    try {
      const stored = JSON.parse(r.value) as PlanSettings;
      validateSettings(stored);
      st = { extra_stop_cents: stored.extra_stop_cents, max_stops: stored.max_stops };
    } catch { /* keep defaults */ }
    return st;
  }

  updateSettings(extra: number | null, maxStops: number | null): PlanSettings {
    const st = this.settings();
    if (extra !== null) st.extra_stop_cents = extra;
    if (maxStops !== null) st.max_stops = maxStops;
    validateSettings(st);
    this.db.run(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      SETTINGS_KEY, JSON.stringify(st), ts(this.now()),
    );
    return st;
  }

  plan(opt: PlanOptions = {}) {
    const st = this.settings();
    if (opt.extraStopCents !== undefined) st.extra_stop_cents = opt.extraStopCents;
    if (opt.maxStops !== undefined) st.max_stops = opt.maxStops;
    validateSettings(st);
    const now = this.now();
    const plan = {
      computed_at: ts(now),
      list_rev: this.db.one<{ rev: number }>("SELECT rev FROM shopping_list_rev WHERE id = 1")!.rev,
      status: "",
      usual_shop_id: null as number | null,
      stores: [] as PlanStore[],
      items: [] as PlanItem[],
      summary: {} as Record<string, unknown>,
      basis: {
        window_days: WINDOW_DAYS, fresh_window_days: FRESH_WINDOW_DAYS, median_of: LAST_PURCHASES, comparison: "per_kg_l_or_piece",
        pieces_note: "Products without a pack size are compared per piece.",
      },
    };
    const items = this.openItems();
    let shops = this.rankShops(now);
    if (shops.length > MAX_CANDIDATES) shops = shops.slice(0, MAX_CANDIDATES);
    const groupOf = this.groupMembers();
    const pricing = this.priceItems(items, groupOf, now);
    const sugs = pairSource(this.db, MAX_PAIR_SUGGESTIONS);

    let usual = 0;
    if (shops.length > 0) {
      usual = shops[0].id;
      plan.usual_shop_id = usual;
    }
    const candidate = new Set(shops.map((s) => s.id));
    let assign = new Map<number, number>();
    let chosen: number[] = [];
    const sum = {
      item_count: items.length, priced_count: 0, compared_count: 0, no_price_count: 0, per_piece_count: 0,
      saving_cents: 0, gross_saving_cents: 0, extra_stops: 0, extra_stop_cents: st.extra_stop_cents, extra_stop_total_cents: 0,
      max_stops: st.max_stops, one_shop_fine: false, split_saving_cents: 0, baseline_cents: 0, plan_cents: 0,
      confidence: "none", coverage: 0,
    };

    let status = STATUS_NOT_ENOUGH;
    if (shops.length > 0) {
      let comparedAll = 0;
      for (const ip of pricing) if (ip.prices.has(usual) && hasOther(ip, usual, candidate)) comparedAll++;
      const best = bestSubset(pricing, shops, usual, st);
      if (comparedAll < MIN_COMPARED) {
        status = STATUS_NOT_ENOUGH;
        chosen = [usual];
      } else if (best.net > 0) {
        status = STATUS_SPLIT;
        chosen = best.shops;
        assign = best.assign;
        sum.gross_saving_cents = best.gross;
        sum.extra_stops = best.shops.length - 1;
        sum.extra_stop_total_cents = sum.extra_stops * st.extra_stop_cents;
        sum.saving_cents = best.net;
      } else {
        status = STATUS_ONE_SHOP_FINE;
        chosen = [usual];
        if (best.gross > 0) sum.split_saving_cents = best.gross;
      }
    }
    plan.status = status;
    sum.one_shop_fine = status === STATUS_ONE_SHOP_FINE;
    const inPlan = new Set(chosen);
    for (const sh of shops)
      if (inPlan.has(sh.id)) {
        const s: PlanStore = { shop_id: sh.id, name: sh.name, item_count: 0, estimate_cents: 0, unpriced_count: 0, is_usual: sh.id === usual, receipts_90d: sh.receipts };
        if (sh.chain !== "") s.chain = sh.chain;
        plan.stores.push(s);
      }
    plan.stores.sort((a, b) => (a.is_usual !== b.is_usual ? (a.is_usual ? -1 : 1) : a.shop_id - b.shop_id));
    const storeIdx = new Map(plan.stores.map((s) => [s.shop_id, s]));
    const shopNames = new Map(shops.map((s) => [s.id, s]));

    for (const ip of pricing) {
      const pi = this.planItem(ip, usual, shops.length > 0, assign, candidate, shopNames, sugs);
      if (pi.shop_id !== null) {
        const stv = storeIdx.get(pi.shop_id);
        if (stv) {
          stv.item_count++;
          if (pi.estimate_cents !== null) stv.estimate_cents += pi.estimate_cents;
          else stv.unpriced_count++;
        }
      }
      if (pi.status === ITEM_NO_PRICE) sum.no_price_count++;
      else sum.priced_count++;
      if (pi.status !== ITEM_NO_PRICE && !pi.pack_size_known && pi.basis === "per_piece") sum.per_piece_count++;
      if (pi.status === ITEM_COMPARED) {
        sum.compared_count++;
        const bc = costAt(ip, usual);
        if (bc !== null) {
          sum.baseline_cents += bc;
          if (pi.estimate_cents !== null) sum.plan_cents += pi.estimate_cents;
        }
      }
      plan.items.push(pi);
    }
    if (sum.item_count > 0) sum.coverage = goRound((sum.compared_count / sum.item_count) * 100) / 100;
    sum.confidence = confidence(status, plan.items, sum.compared_count, sum.coverage);
    plan.summary = sum;
    return plan;
  }

  // ---- reading the data ----

  private openItems(): ItemRow[] {
    return this.db
      .all<{ id: number; product_id: number | null; text: string; qty: number | null; group_id: number | null }>(
        `SELECT i.id, i.product_id, i.text, i.qty, i.group_id
         FROM shopping_list_items i LEFT JOIN shopping_list_groups g ON g.id = i.group_id
         WHERE i.checked_at IS NULL AND (g.id IS NULL OR (g.kind = 'checklist' AND g.archived_at IS NULL))
         ORDER BY i.created_at, i.id`,
      )
      .map((r) => ({ id: r.id, productId: r.product_id, text: r.text, qty: r.qty, group: r.group_id }));
  }

  private rankShops(now: Date): ShopStat[] {
    return this.db
      .all<{ shop_id: number; name: string; chain: string; n: number; last: string }>(
        `SELECT r.shop_id, s.name, COALESCE(s.chain, '') AS chain, COUNT(*) AS n, MAX(r.purchased_at) AS last
         FROM receipts r JOIN shops s ON s.id = r.shop_id AND s.deleted_at IS NULL
         WHERE r.status = 'ok' AND r.purchased_at >= ? AND r.purchased_at <= ?
         GROUP BY r.shop_id ORDER BY COUNT(*) DESC, MAX(r.purchased_at) DESC, r.shop_id`,
        ts(addDays(now, -WINDOW_DAYS)), ts(new Date(now.getTime() + 36 * 3600 * 1000)),
      )
      .map((r) => ({ id: r.shop_id, name: r.name, chain: r.chain, receipts: r.n, last: r.last }));
  }

  /** A product to the live products of its group (including itself). Ungrouped products are absent. */
  private groupMembers(): Map<number, number[]> {
    const ps = this.db.all<{ id: number; grp: number }>(
      `SELECT p.id, ${EFFECTIVE_GROUP} AS grp FROM products p WHERE p.deleted_at IS NULL AND ${EFFECTIVE_GROUP} IS NOT NULL ORDER BY p.id`,
    );
    const byGroup = new Map<number, number[]>();
    for (const p of ps) byGroup.set(p.grp, [...(byGroup.get(p.grp) ?? []), p.id]);
    const out = new Map<number, number[]>();
    for (const p of ps) {
      const m = byGroup.get(p.grp)!;
      if (m.length >= 2) out.set(p.id, m); // a group with a single live member is inert
    }
    return out;
  }

  private productGroupId(productId: number): number | null {
    return this.db.one<{ g: number | null }>(`SELECT ${EFFECTIVE_GROUP} AS g FROM products p WHERE p.id = ?`, productId)?.g ?? null;
  }

  private priceItems(items: ItemRow[], groupOf: Map<number, number[]>, now: Date): ItemPricing[] {
    const wantList: number[] = [];
    for (const it of items) {
      if (it.productId === null) continue;
      wantList.push(it.productId, ...(groupOf.get(it.productId) ?? []));
    }
    const want = uniq(wantList);
    const pts = new Map<number, Point[]>();
    const prods = new Map<number, ProdInfo>();
    const horizon = now.getTime() + 36 * 3600 * 1000;
    for (const part of chunks(want)) {
      const ph = qmarks(part.length);
      const rows = this.db.all<{
        product_id: number; shop_id: number; at: string; qty: number; unit: string; paid: number; name: string; nq: number | null; nu: string | null;
      }>(
        `SELECT pp.product_id, pp.shop_id, CAST(pp.purchased_at AS TEXT) AS at, pp.qty, pp.unit,
                CAST(pp.paid_cents AS INTEGER) AS paid, p.name, p.net_quantity AS nq, p.net_unit AS nu
         FROM price_points pp
         JOIN shops s ON s.id = pp.shop_id AND s.deleted_at IS NULL
         JOIN products p ON p.id = pp.product_id AND p.deleted_at IS NULL
         WHERE pp.product_id IN (${ph}) AND pp.purchased_at IS NOT NULL AND pp.paid_cents > 0
         ORDER BY pp.purchased_at DESC, pp.line_id DESC`,
        ...part,
      );
      for (const r of rows) {
        const t = new Date(r.at);
        if (Number.isNaN(t.getTime()) || t.getTime() > horizon) continue;
        const u = unitPrice(r.paid, r.qty, r.unit, r.nq, r.nu);
        const list = pts.get(r.product_id) ?? [];
        list.push({
          at: t, shop: r.shop_id, unit: u.cents, base: u.base, known: u.known, paid: r.paid, product: r.product_id, name: r.name,
          weighed: r.unit === "kg" || r.unit === "l", qty: r.qty, packBase: u.packBase,
        });
        pts.set(r.product_id, list);
      }
      for (const r of this.db.all<{ id: number; nq: number | null; nu: string | null; cat: string }>(
        `SELECT p.id, p.net_quantity AS nq, p.net_unit AS nu, COALESCE(c.name, '') AS cat
         FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id IN (${ph})`,
        ...part,
      ))
        prods.set(r.id, { id: r.id, netQty: r.nq, netUnit: r.nu, category: r.cat });
    }
    const shopName = new Map<number, string>();
    for (const r of this.db.all<{ id: number; name: string }>("SELECT id, name FROM shops")) shopName.set(r.id, r.name);

    const out: ItemPricing[] = [];
    for (const row of items) {
      const ip: ItemPricing = {
        row, members: [], groupId: null, window: WINDOW_DAYS, refBase: "", prices: new Map(), pieces: false, known: false, mismatch: false,
        packDiff: false, amount: 0, staleLast: null, staleShop: 0, anyPoint: false, reason: "", counts: new Map(),
      };
      out.push(ip);
      if (row.productId === null) { ip.reason = "not_linked"; continue; }
      const pid = row.productId;
      ip.members = [pid];
      const ms = groupOf.get(pid);
      if (ms && ms.length > 0) {
        ip.members = ms;
        ip.groupId = this.productGroupId(pid);
      }
      if (isFresh(prods.get(pid)?.category ?? "")) ip.window = FRESH_WINDOW_DAYS;
      const all: Point[] = [];
      for (const m of ip.members) all.push(...(pts.get(m) ?? []));
      all.sort((a, b) => b.at.getTime() - a.at.getTime()); // stable
      ip.anyPoint = all.length > 0;
      if (all.length > 0) { ip.staleLast = all[0].at; ip.staleShop = all[0].shop; }
      const cutoff = addDays(now, -ip.window).getTime();
      const fresh = all.filter((p) => p.at.getTime() >= cutoff);
      if (fresh.length === 0) {
        ip.reason = ip.anyPoint ? "stale" : "never_bought";
        continue;
      }
      const cb = chooseBase(fresh);
      ip.refBase = cb.base; ip.mismatch = cb.mismatch;
      const use = fresh.filter((p) => p.base === ip.refBase);
      ip.known = use.every((p) => p.known);
      ip.pieces = ip.refBase === "pc" && !ip.known;
      const byShop = new Map<number, Point[]>();
      for (const p of use) byShop.set(p.shop, [...(byShop.get(p.shop) ?? []), p]);
      for (const [sid, list] of byShop) {
        ip.counts.set(sid, list.length);
        const top = list.slice(0, LAST_PURCHASES);
        const sp: PlanShopPrice = {
          shop_id: sid, shop_name: shopName.get(sid) ?? "", unit_cents: medianOf(top.map((p) => p.unit)), base_unit: ip.refBase,
          purchases: list.length, latest_at: ts(top[0].at), age_days: Math.trunc((now.getTime() - top[0].at.getTime()) / 3600000 / 24),
          is_usual: false, points: top.map((p) => ({ at: ts(p.at), unit_cents: p.unit, paid_cents: p.paid, product_id: p.product, product_name: p.name })),
        };
        ip.prices.set(sid, sp);
      }
      ip.amount = amountOf(row, use, prods.get(pid) ?? { id: pid, netQty: null, netUnit: null, category: "" }, ip.refBase);
      ip.packDiff = packsDiffer(use);
    }
    return out;
  }

  private planItem(
    ip: ItemPricing, usual: number, haveUsual: boolean, assign: Map<number, number>, candidate: Set<number>,
    shopNames: Map<number, ShopStat>, sugs: PairSuggestion[],
  ): PlanItem {
    const row = ip.row;
    const pi: PlanItem = {
      item_id: row.id, text: row.text, product_id: row.productId, product_group_id: ip.groupId, group_id: row.group,
      qty: row.qty !== null && row.qty > 0 ? row.qty : 1, shop_id: null, status: "", unit_cents: null, pack_size_known: false,
      estimate_cents: null, saving_cents: 0, other_prices: [], prices: [], confidence: [], last_seen: null, last_seen_shop_id: null,
      explanation: "", pair_confirmation: null,
    };
    if (ip.staleLast) {
      pi.last_seen = ts(ip.staleLast);
      pi.last_seen_shop_id = ip.staleShop;
    }
    if (haveUsual) pi.shop_id = usual;

    const ids = [...ip.prices.keys()].sort((a, b) => {
      const pa = ip.prices.get(a)!, pb = ip.prices.get(b)!;
      return pa.unit_cents !== pb.unit_cents ? pa.unit_cents - pb.unit_cents : pa.shop_id - pb.shop_id;
    });
    for (const id of ids) {
      const sp: PlanShopPrice = { ...ip.prices.get(id)! };
      sp.is_usual = haveUsual && id === usual;
      const sh = shopNames.get(id);
      if (sh) sp.shop_name = sh.name;
      pi.prices.push(sp);
    }

    if (ip.prices.size === 0) {
      pi.status = ITEM_NO_PRICE;
      pi.no_price_reason = ip.reason;
      if (!haveUsual && ip.reason === "") pi.no_price_reason = "no_usual_shop";
      if (!pi.no_price_reason) delete pi.no_price_reason;
      pi.explanation = noPriceText(ip);
      pi.pair_confirmation = this.pairFor(ip, sugs);
      return pi;
    }

    pi.base_unit = ip.refBase;
    pi.basis = basisOf(ip.refBase);
    pi.pack_size_known = ip.known;
    if (!haveUsual) {
      pi.status = ITEM_NO_PRICE;
      pi.no_price_reason = "no_usual_shop";
      pi.shop_id = null;
      pi.explanation = "There is no usual shop yet: scan receipts from the last 90 days first.";
      return pi;
    }

    const atUsual = ip.prices.has(usual);
    let bestOther = 0;
    for (const p of pi.prices) if (p.shop_id !== usual && candidate.has(p.shop_id)) { bestOther = p.shop_id; break; }

    const moved = assign.get(row.id);
    const isMoved = moved !== undefined;
    if (atUsual && (isMoved || bestOther !== 0)) pi.status = ITEM_COMPARED;
    else if (atUsual) pi.status = ITEM_ONLY_HERE;
    else pi.status = ITEM_ONLY_ELSEWHERE;
    let target = usual;
    if (isMoved) { target = moved!; pi.shop_id = moved!; }
    for (const p of pi.prices) if (p.shop_id !== target) pi.other_prices.push({ shop_id: p.shop_id, unit_cents: p.unit_cents });
    if (pi.status !== ITEM_ONLY_ELSEWHERE) {
      pi.unit_cents = ip.prices.get(target)!.unit_cents;
      pi.estimate_cents = costAt(ip, target)!;
    }
    if (isMoved) pi.saving_cents = costAt(ip, usual)! - pi.estimate_cents!;

    // confidence flags look at the prices that make the call: the usual shop and the best other one
    const judged: number[] = [];
    if (atUsual) judged.push(usual);
    if (isMoved) judged.push(moved!);
    else if (bestOther !== 0) judged.push(bestOther);
    else if (!atUsual) judged.push(...ids);
    for (const id of judged) {
      const sp = ip.prices.get(id)!;
      if (ip.counts.get(id) === 1 && !pi.confidence.includes(CONF_SEEN_ONCE)) pi.confidence.push(CONF_SEEN_ONCE);
      if (sp.age_days * 2 > ip.window && !pi.confidence.includes(CONF_OLD_PRICE)) pi.confidence.push(CONF_OLD_PRICE);
    }
    if (!ip.known || ip.mismatch || ip.packDiff) pi.confidence.push(CONF_DIFFERENT_PACK);
    if (pi.status === ITEM_ONLY_HERE || pi.status === ITEM_ONLY_ELSEWHERE) pi.confidence.push(CONF_NOT_ENOUGH);
    pi.explanation = explain(ip, pi, usual, target);
    if (pi.status !== ITEM_COMPARED) pi.pair_confirmation = this.pairFor(ip, sugs);
    return pi;
  }

  /** An unconfirmed "same kind of item" suggestion that could give this item a comparison. */
  private pairFor(ip: ItemPricing, sugs: PairSuggestion[]): Record<string, unknown> | null {
    if (ip.row.productId === null) return null;
    const mine = new Set(ip.members);
    for (const sg of sugs) {
      let me = sg.a, other = sg.b;
      if (mine.has(sg.a.product_id)) { /* a is mine */ }
      else if (mine.has(sg.b.product_id)) { me = sg.b; other = sg.a; }
      else continue;
      let shopA = "", shopAId = 0, shopB = "", shopBId = 0;
      if (me.shops.length > 0) { shopA = me.shops[0].name; shopAId = me.shops[0].id; }
      for (const sh of other.shops) if (sh.id !== shopAId) { shopB = sh.name; shopBId = sh.id; break; }
      if (shopB === "" && other.shops.length > 0) { shopB = other.shops[0].name; shopBId = other.shops[0].id; }
      return {
        product_a: me.product_id, product_b: other.product_id, name_a: me.name, name_b: other.name,
        shop_a: shopA, shop_b: shopB, shop_a_id: shopAId, shop_b_id: shopBId,
      };
    }
    return null;
  }
}

function confidence(status: string, items: PlanItem[], compared: number, coverage: number): string {
  if (status === STATUS_NOT_ENOUGH || compared < MIN_COMPARED) return "none";
  let weak = 0;
  for (const it of items) {
    if (it.status !== ITEM_COMPARED) continue;
    if (it.confidence.some((c) => c === CONF_SEEN_ONCE || c === CONF_OLD_PRICE || c === CONF_DIFFERENT_PACK)) weak++;
  }
  if (compared < 3 || coverage < 0.34) return "low";
  if (compared >= 6 && coverage >= 0.6 && weak * 3 <= compared) return "high";
  return "medium";
}

function hasOther(ip: ItemPricing, usual: number, candidate: Set<number>): boolean {
  for (const id of ip.prices.keys()) if (id !== usual && candidate.has(id)) return true;
  return false;
}

interface SubsetResult { shops: number[]; gross: number; net: number; assign: Map<number, number> }

/** The usual shop alone and with up to max_stops-1 of the others; best split by net saving (net <= 0 means none pays). */
function bestSubset(pricing: ItemPricing[], shops: ShopStat[], usual: number, st: PlanSettings): SubsetResult {
  const others = shops.filter((s) => s.id !== usual).map((s) => s.id);
  let best: SubsetResult = { shops: [], gross: 0, net: -Infinity, assign: new Map() };
  const maxExtra = st.max_stops - 1;
  const evalSet = (extra: number[]) => {
    const r: SubsetResult = { shops: [usual, ...extra], gross: 0, net: 0, assign: new Map() };
    for (const ip of pricing) {
      const uc = costAt(ip, usual);
      if (uc === null) continue;
      let bestShop = usual, bestCost = uc;
      for (const sh of extra) {
        const c = costAt(ip, sh);
        if (c !== null && c < bestCost) { bestShop = sh; bestCost = c; }
      }
      if (bestShop !== usual) {
        r.assign.set(ip.row.id, bestShop);
        r.gross += uc - bestCost;
      }
    }
    r.net = r.gross - extra.length * st.extra_stop_cents;
    if (r.net > best.net || (r.net === best.net && r.shops.length < best.shops.length)) best = r;
  };
  const tryFrom = (start: number, cur: number[]) => {
    if (cur.length > 0) evalSet(cur);
    if (cur.length === maxExtra) return;
    for (let i = start; i < others.length; i++) tryFrom(i + 1, [...cur, others[i]]);
  };
  tryFrom(0, []);
  if (best.net === -Infinity) return { shops: [usual], gross: 0, net: 0, assign: new Map() };
  return best;
}

/** The base unit an item is compared in: seen at the most shops, then most purchases, then kg < l < pc. */
function chooseBase(fresh: Point[]): { base: string; mismatch: boolean } {
  const shops = new Map<string, Set<number>>();
  const count = new Map<string, number>();
  for (const p of fresh) {
    if (!shops.has(p.base)) shops.set(p.base, new Set());
    shops.get(p.base)!.add(p.shop);
    count.set(p.base, (count.get(p.base) ?? 0) + 1);
  }
  const bases = [...shops.keys()].sort();
  let best = bases[0];
  for (const b of bases.slice(1)) {
    const sb = shops.get(b)!.size, sbest = shops.get(best)!.size;
    if (sb > sbest || (sb === sbest && count.get(b)! > count.get(best)!)) best = b;
  }
  return { base: best, mismatch: bases.length > 1 };
}

/** How many base units one list entry needs: the pack size (or the usual weight of a weighed purchase) times qty. */
function amountOf(row: ItemRow, use: Point[], own: ProdInfo, base: string): number {
  const q = row.qty !== null && row.qty > 0 ? row.qty : 1;
  let pack = 0;
  const u = unitPrice(0, 1, "", own.netQty, own.netUnit);
  if (u.known && u.packBase > 0 && u.base === base) pack = u.packBase;
  if (pack === 0 && base !== "pc") {
    const w = use.filter((p) => p.weighed).map((p) => p.qty);
    if (w.length > 0) pack = medianF(w);
  }
  if (pack === 0) {
    const ps = use.filter((p) => p.packBase > 0).map((p) => p.packBase);
    if (ps.length > 0) pack = medianF(ps);
  }
  if (pack === 0) pack = 1;
  return pack * q;
}

/** Members were bought in packs more than 20% apart in size. */
function packsDiffer(use: Point[]): boolean {
  let lo = Number.MAX_VALUE, hi = 0;
  for (const p of use) if (p.packBase > 0) { lo = Math.min(lo, p.packBase); hi = Math.max(hi, p.packBase); }
  return hi > 0 && hi > lo * 1.2;
}

function eur(c: number): string {
  let sign = "";
  if (c < 0) { sign = "-"; c = -c; }
  return `${sign}€${Math.trunc(c / 100)}.${String(c % 100).padStart(2, "0")}`;
}
const perUnit = (base: string) => (base === "kg" ? "per kg" : base === "l" ? "per l" : "per piece");
const basisOf = (base: string) => (base === "kg" ? "per_kg" : base === "l" ? "per_l" : "per_piece");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dateOf = (iso: string) => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

function noPriceText(ip: ItemPricing): string {
  switch (ip.reason) {
    case "not_linked": return "Not linked to a product yet, so there is no price.";
    case "stale": return `The last price is over ${ip.window} days old, so it is not used.`;
    case "never_bought": return "No receipt has this item yet. Scan a receipt to learn the price.";
  }
  return "No price yet.";
}

function explain(ip: ItemPricing, pi: PlanItem, usual: number, target: number): string {
  const unit = perUnit(ip.refBase);
  const priceText = (id: number) => {
    const p = ip.prices.get(id)!;
    return `${eur(p.unit_cents)} ${unit} at ${p.shop_name} (median of ${Math.min(p.points.length, LAST_PURCHASES)}, latest ${dateOf(p.latest_at)})`;
  };
  let b = "";
  switch (pi.status) {
    case ITEM_COMPARED:
      if (target !== usual) b += `Cheaper at ${ip.prices.get(target)!.shop_name}: ${priceText(target)}, against ${priceText(usual)}.`;
      else {
        const other = pi.prices.find((p) => p.shop_id !== usual)?.shop_id ?? 0;
        b += `Stays at ${ip.prices.get(usual)!.shop_name}: ${priceText(usual)}. Elsewhere: ${other ? priceText(other) : ""}.`;
      }
      break;
    case ITEM_ONLY_HERE:
      b += `Only seen at ${ip.prices.get(usual)!.shop_name}: ${priceText(usual)}. Nothing to compare with.`;
      break;
    case ITEM_ONLY_ELSEWHERE: {
      const id = pi.prices.length > 0 ? pi.prices[0].shop_id : 0;
      b += `Only seen at ${ip.prices.get(id)!.shop_name}: ${priceText(id)}. No price at your usual shop, so it is left there without an estimate.`;
      break;
    }
  }
  if (!ip.known) b += " Pack size unknown, so this is a price per piece.";
  if (ip.mismatch) b += " Purchases in another unit were left out.";
  return b;
}
