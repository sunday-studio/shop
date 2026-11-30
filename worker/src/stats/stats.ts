/** Port of api/internal/stats: spend reports and price analytics. Money is integer cents. */
import type { Db } from "../db";
import { ts } from "../db";
import { addDays, civilOf, dateKey, goRound, isoWeek, midnight, monthKey, monthLabel, type Civil } from "./tz";

export type GroupBy = "day" | "week" | "month" | "shop" | "category" | "product";
const GROUPS = new Set<string>(["day", "week", "month", "shop", "category", "product"]);
const isTime = (g: string) => g === "day" || g === "week" || g === "month";

export interface Part { key: string; label: string; cents: number }
export interface Bucket {
  key: string; label: string; cents: number; receipts: number; qty?: number; unit?: string; split?: Part[];
}
export interface Spend {
  from: string; to: string; group_by: string; split_by?: string; total_cents: number; receipts: number; buckets: Bucket[];
}
export interface SpendQuery {
  from: number; to: number; /** ms, [from, to) */
  groupBy: string; splitBy: string; shopId: number | null; categoryId: number | null;
}

/** A bad spend query; the message becomes the 400 detail. */
export class InvalidQuery extends Error {}

export function validate(q: SpendQuery) {
  if (!GROUPS.has(q.groupBy)) throw new InvalidQuery("group_by must be day, week, month, shop, category or product");
  if (q.splitBy !== "" && (!isTime(q.groupBy) || (q.splitBy !== "category" && q.splitBy !== "shop")))
    throw new InvalidQuery("split_by must be category or shop, with group_by day, week or month");
  if (q.categoryId != null && q.groupBy !== "product") throw new InvalidQuery("category_id is only supported with group_by=product");
}

/** Parse a stored `YYYY-MM-DDTHH:MM:SSZ`; null when malformed (Go skips those rows). */
export function parseTs(s: string | null | undefined): number | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s)) return null;
  const n = Date.parse(s);
  return Number.isNaN(n) ? null : n;
}
const iso = (ms: number) => ts(new Date(ms));

// ---------------------------------------------------------------- spend

/** Equal-spend buckets sort by name ignoring case, then key. */
export function lessByName(la: string, ka: string, lb: string, kb: string): boolean {
  const a = la.toLowerCase(), b = lb.toLowerCase();
  if (a !== b) return a < b;
  return ka < kb;
}

/** Accumulates buckets, counting each receipt once per bucket. */
export class Grouper {
  private byKey = new Map<string, Bucket>();
  private seen = new Map<string, Set<number>>();
  private parts = new Map<string, Map<string, Part>>();
  private qty = new Map<string, Map<string, number>>();

  ensure(key: string, label: string): Bucket {
    let b = this.byKey.get(key);
    if (!b) {
      b = { key, label, cents: 0, receipts: 0 };
      this.byKey.set(key, b);
      this.seen.set(key, new Set());
    }
    return b;
  }
  add(key: string, label: string, cents: number, receipt: number): Bucket {
    const b = this.ensure(key, label);
    b.cents += cents;
    const s = this.seen.get(key)!;
    if (!s.has(receipt)) { s.add(receipt); b.receipts++; }
    return b;
  }
  addPart(b: Bucket, key: string, label: string, cents: number) {
    let m = this.parts.get(b.key);
    if (!m) this.parts.set(b.key, (m = new Map()));
    let p = m.get(key);
    if (!p) m.set(key, (p = { key, label, cents: 0 }));
    p.cents += cents;
  }
  addQty(b: Bucket, qty: number, unit: string) {
    let m = this.qty.get(b.key);
    if (!m) this.qty.set(b.key, (m = new Map()));
    m.set(unit, (m.get(unit) ?? 0) + qty);
  }

  /** The result; non-time groupings are sorted by spend. */
  buckets(bySpend: boolean): Bucket[] {
    const out: Bucket[] = [];
    for (const src of this.byKey.values()) {
      const b: Bucket = { ...src };
      const ps = this.parts.get(src.key);
      if (ps && ps.size > 0) {
        b.split = [...ps.values()].sort((x, y) =>
          x.cents !== y.cents ? y.cents - x.cents : lessByName(x.label, x.key, y.label, y.key) ? -1 : 1);
      }
      const qs = this.qty.get(src.key);
      if (qs && qs.size > 0) {
        let best = "";
        for (const [u, q] of qs) if (best === "" || q > qs.get(best)! || (q === qs.get(best) && u < best)) best = u;
        b.qty = Math.round(qs.get(best)! * 1000) / 1000;
        b.unit = best;
      }
      out.push(b);
    }
    return out.sort((a, b) => {
      if (bySpend && a.cents !== b.cents) return b.cents - a.cents;
      if (bySpend) return lessByName(a.label, a.key, b.label, b.key) ? -1 : 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
  }
}

interface SpendReceiptRow { id: number; shop_id: number | null; shop_name: string; at: string; total_cents: number }
interface SpendLineRow {
  receipt_id: number; shop_id: number | null; shop_name: string; at: string; kind: string; qty: number; unit: string;
  line_total_cents: number; product_id: number | null; product_name: string | null;
  category_id: number | null; category_name: string | null;
}

const SPEND_RECEIPTS = `
SELECT r.id, r.shop_id, CAST(COALESCE(s.name, 'Unassigned') AS TEXT) AS shop_name,
       CAST(COALESCE(r.purchased_at, r.created_at) AS TEXT) AS at,
       CAST(COALESCE(r.total_cents, r.parsed_sum_cents, 0) AS INTEGER) AS total_cents
FROM receipts r LEFT JOIN shops s ON s.id = r.shop_id
WHERE r.status IN ('ok', 'needs_review')
  AND COALESCE(r.purchased_at, r.created_at) >= ?
  AND COALESCE(r.purchased_at, r.created_at) < ?
  AND (? IS NULL OR r.shop_id = ?)
ORDER BY at`;

const SPEND_LINES = `
SELECT r.id AS receipt_id, r.shop_id, CAST(COALESCE(s.name, 'Unassigned') AS TEXT) AS shop_name,
       CAST(COALESCE(r.purchased_at, r.created_at) AS TEXT) AS at,
       l.kind, l.qty, l.unit, l.line_total_cents,
       p.id AS product_id, p.name AS product_name,
       c.id AS category_id, c.name AS category_name
FROM receipt_lines l
JOIN receipts r ON r.id = l.receipt_id
LEFT JOIN shops s ON s.id = r.shop_id
LEFT JOIN receipt_lines pl ON pl.id = l.parent_line_id
LEFT JOIN products p ON p.id = COALESCE(l.product_id, pl.product_id)
LEFT JOIN categories c ON c.id = p.category_id
WHERE r.status IN ('ok', 'needs_review')
  AND COALESCE(r.purchased_at, r.created_at) >= ?
  AND COALESCE(r.purchased_at, r.created_at) < ?
  AND (? IS NULL OR r.shop_id = ?)`;

const shopKey = (id: number | null) => (id == null ? "none" : String(id));

function period(ms: number, g: string, tz: string): { key: string; label: string } {
  const c = civilOf(ms, tz);
  if (g === "day") { const k = dateKey(c); return { key: k, label: k }; }
  if (g === "week") { const [y, w] = isoWeek(c); const k = `${y}-W${String(w).padStart(2, "0")}`; return { key: k, label: k }; }
  return { key: monthKey(c), label: monthLabel(c) };
}

/** Every bucket between from and to (exclusive), capped like Go to keep a huge range from exploding. */
function periods(from: number, to: number, g: string, tz: string) {
  const out: { key: string; label: string }[] = [];
  const seen = new Set<string>();
  let c: Civil = civilOf(from, tz);
  if (g === "month") c = { y: c.y, m: c.m, d: 1 };
  for (let i = 0; i < 1000; i++) {
    const t = midnight(c, tz);
    if (t >= to) break;
    const b = period(t, g, tz);
    if (!seen.has(b.key)) { seen.add(b.key); out.push(b); }
    c = g === "day" ? addDays(c, 1) : g === "week" ? addDays(c, 7) : c.m === 12 ? { y: c.y + 1, m: 1, d: 1 } : { y: c.y, m: c.m + 1, d: 1 };
  }
  return out;
}

/**
 * Totals receipts in [from, to). Time buckets include empty periods; shop and plain time buckets sum receipt
 * totals; category and product buckets sum lines (discounts count towards their item). total_cents and receipts
 * always describe all receipts in the range.
 */
export function spend(db: Db, q: SpendQuery, tz: string): Spend {
  validate(q);
  const out: Spend = {
    from: iso(q.from), to: iso(q.to), group_by: q.groupBy, total_cents: 0, receipts: 0, buckets: [],
  };
  if (q.splitBy) out.split_by = q.splitBy;
  const args = [iso(q.from), iso(q.to), q.shopId, q.shopId];
  const rows = db.all<SpendReceiptRow>(SPEND_RECEIPTS, ...args);
  for (const r of rows) out.total_cents += r.total_cents;
  out.receipts = rows.length;

  const lines = q.groupBy === "category" || q.groupBy === "product" || q.splitBy === "category"
    ? db.all<SpendLineRow>(SPEND_LINES, ...args) : [];
  const g = new Grouper();
  const categoryOf = (l: SpendLineRow): [string, string] =>
    l.category_id != null ? [String(l.category_id), l.category_name ?? ""] : ["none", "Uncategorised"];

  if (q.groupBy === "shop") {
    for (const r of rows) g.add(shopKey(r.shop_id), r.shop_name, r.total_cents, r.id);
  } else if (q.groupBy === "category") {
    for (const l of lines) { const [k, lb] = categoryOf(l); g.add(k, lb, l.line_total_cents, l.receipt_id); }
  } else if (q.groupBy === "product") {
    for (const l of lines) {
      if (l.product_id == null || (q.categoryId != null && (l.category_id == null || l.category_id !== q.categoryId))) continue;
      const b = g.add(String(l.product_id), l.product_name ?? "", l.line_total_cents, l.receipt_id);
      if (l.kind === "item") g.addQty(b, l.qty, l.unit);
    }
  } else {
    for (const p of periods(q.from, q.to, q.groupBy, tz)) g.ensure(p.key, p.label);
    if (q.splitBy === "category") {
      for (const l of lines) {
        const t = parseTs(l.at);
        if (t == null) continue;
        const p = period(t, q.groupBy, tz);
        const b = g.add(p.key, p.label, l.line_total_cents, l.receipt_id);
        const [ck, cl] = categoryOf(l);
        g.addPart(b, ck, cl, l.line_total_cents);
      }
    } else {
      for (const r of rows) {
        const t = parseTs(r.at);
        if (t == null) continue;
        const p = period(t, q.groupBy, tz);
        const b = g.add(p.key, p.label, r.total_cents, r.id);
        if (q.splitBy === "shop") g.addPart(b, shopKey(r.shop_id), r.shop_name, r.total_cents);
      }
    }
  }
  out.buckets = g.buckets(!isTime(q.groupBy));
  return out;
}

// --------------------------------------------------------------- prices

export interface PricePoint {
  line_id: number; shop_id: number; shop_name: string; at: string; qty: number; unit: string;
  paid_cents: number; unit_cents: number; base_unit: string;
}
interface PointRow {
  line_id: number; product_id: number; shop_id: number; shop_name: string; purchased_at: string; qty: number; unit: string;
  paid_cents: number; product_name: string; net_quantity: number | null; net_unit: string | null;
}
interface Point extends PricePoint { ms: number }

const POINT_COLS = `
SELECT pp.line_id, pp.product_id, pp.shop_id, s.name AS shop_name,
       CAST(pp.purchased_at AS TEXT) AS purchased_at, pp.qty, pp.unit,
       CAST(pp.paid_cents AS INTEGER) AS paid_cents,
       p.name AS product_name, p.net_quantity, p.net_unit
FROM price_points pp
JOIN shops s ON s.id = pp.shop_id
JOIN products p ON p.id = pp.product_id`;

/** Cents per base unit: weighed lines divide by qty; piece lines use the package size when known. */
export function unitPrice(paid: number, qty: number, unit: string, netQty: number | null, netUnit: string | null): [number, string] {
  if (qty <= 0) qty = 1;
  if (unit === "kg") return [goRound(paid / qty), "kg"];
  if (unit === "l") return [goRound(paid / qty), "l"];
  if (netQty != null && netQty > 0 && netUnit != null) {
    if (netUnit === "g") return [goRound(paid / ((qty * netQty) / 1000)), "kg"];
    if (netUnit === "ml") return [goRound(paid / ((qty * netQty) / 1000)), "l"];
    if (netUnit === "pc") return [goRound(paid / (qty * netQty)), "pc"];
  }
  return [goRound(paid / qty), "pc"];
}

function toPoint(r: PointRow): Point | null {
  const ms = parseTs(r.purchased_at);
  if (ms == null) return null;
  const [uc, base] = unitPrice(r.paid_cents, r.qty, r.unit, r.net_quantity, r.net_unit);
  return {
    ms, line_id: r.line_id, shop_id: r.shop_id, shop_name: r.shop_name, at: r.purchased_at, qty: r.qty, unit: r.unit,
    paid_cents: r.paid_cents, unit_cents: uc, base_unit: base,
  };
}
const publicPoint = ({ ms: _ms, ...p }: Point): PricePoint => p;

function points(db: Db, productId: number | null, shopId: number | null): Point[] {
  const rows = db.all<PointRow>(
    `${POINT_COLS}
WHERE pp.purchased_at IS NOT NULL AND (? IS NULL OR pp.product_id = ?) AND (? IS NULL OR pp.shop_id = ?)
  AND p.deleted_at IS NULL
ORDER BY pp.purchased_at, pp.line_id`, productId, productId, shopId, shopId);
  return rows.map(toPoint).filter((p): p is Point => p != null);
}

/** A product's purchases, oldest first. */
export function priceHistory(db: Db, productId: number, shopId: number | null): PricePoint[] {
  return points(db, productId, shopId).map(publicPoint);
}

export interface ShopPrice {
  shop_id: number; shop_name: string; base_unit: string; latest_unit_cents: number; latest_at: string;
  min_unit_cents: number; max_unit_cents: number; purchases: number; cheapest: boolean;
}

function compareFrom(pts: Point[]): ShopPrice[] {
  const by = new Map<number, ShopPrice>();
  for (const p of pts) { // oldest to newest: the last write is the latest
    let sp = by.get(p.shop_id);
    if (!sp) {
      sp = {
        shop_id: p.shop_id, shop_name: p.shop_name, base_unit: p.base_unit, latest_unit_cents: p.unit_cents, latest_at: p.at,
        min_unit_cents: p.unit_cents, max_unit_cents: p.unit_cents, purchases: 0, cheapest: false,
      };
      by.set(p.shop_id, sp);
    }
    sp.base_unit = p.base_unit; sp.latest_unit_cents = p.unit_cents; sp.latest_at = p.at;
    sp.min_unit_cents = Math.min(sp.min_unit_cents, p.unit_cents);
    sp.max_unit_cents = Math.max(sp.max_unit_cents, p.unit_cents);
    sp.purchases++;
  }
  const out = [...by.values()].sort((a, b) => a.latest_unit_cents - b.latest_unit_cents);
  if (out.length > 0) out[0].cheapest = true;
  return out;
}

/** A product's price per shop, cheapest latest price first. */
export function compare(db: Db, productId: number): ShopPrice[] {
  return compareFrom(points(db, productId, null));
}

export interface ProductSummary { cheapest?: ShopPrice; lastBoughtAt?: string; purchases: number }

const chunk = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));

/** Summaries for many products in a few queries (what product lists show next to each row). */
export function productSummaries(db: Db, ids: number[]): Map<number, ProductSummary> {
  const out = new Map<number, ProductSummary>();
  for (const part of chunk(ids, 90)) {
    const byProduct = new Map<number, Point[]>();
    const ph = part.map(() => "?").join(",");
    const rows = db.all<PointRow>(
      `${POINT_COLS}
WHERE pp.purchased_at IS NOT NULL AND pp.product_id IN (${ph}) AND p.deleted_at IS NULL
ORDER BY pp.purchased_at, pp.line_id`, ...part);
    for (const r of rows) {
      const p = toPoint(r);
      if (!p) continue;
      (byProduct.get(r.product_id) ?? byProduct.set(r.product_id, []).get(r.product_id)!).push(p);
    }
    for (const [id, pts] of byProduct) {
      const cmp = compareFrom(pts);
      if (cmp.length > 0) out.set(id, { purchases: 0, cheapest: cmp[0] });
    }
    const sums = db.all<{ product_id: number; purchases: number; last_at: string }>(
      `SELECT l.product_id AS product_id, CAST(COUNT(DISTINCT r.id) AS INTEGER) AS purchases,
              CAST(MAX(COALESCE(r.purchased_at, r.created_at)) AS TEXT) AS last_at
       FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
       WHERE l.kind = 'item' AND l.product_id IN (${ph}) AND r.status IN ('ok', 'needs_review')
       GROUP BY l.product_id`, ...part);
    for (const r of sums) {
      const ps = out.get(r.product_id) ?? { purchases: 0 };
      ps.purchases = r.purchases;
      if (parseTs(r.last_at) != null) ps.lastBoughtAt = r.last_at;
      out.set(r.product_id, ps);
    }
  }
  return out;
}

export interface PriceChange {
  product_id: number; product_name: string; shop_id: number; shop_name: string; base_unit: string;
  old_unit_cents: number; new_unit_cents: number; pct: number; latest_at: string;
}

function median(ps: Point[]): number {
  const v = ps.map((p) => p.unit_cents).sort((a, b) => a - b);
  const n = v.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? v[(n - 1) / 2] : Math.trunc((v[n / 2 - 1] + v[n / 2]) / 2);
}

/**
 * Per product and shop, the median of the latest 3 purchases against the 3 before. Only pairs with a purchase on
 * or after `since` and a change of at least minPct, biggest change first.
 */
export function priceChanges(db: Db, since: number, minPct: number): PriceChange[] {
  const series = new Map<string, { product: number; shop: number; pts: Point[]; name: string }>();
  const rows = db.all<PointRow>(
    `${POINT_COLS}
WHERE pp.purchased_at IS NOT NULL AND p.deleted_at IS NULL
ORDER BY pp.purchased_at, pp.line_id`);
  for (const r of rows) {
    const p = toPoint(r);
    if (!p) continue;
    const k = `${r.product_id}:${r.shop_id}`;
    let s = series.get(k);
    if (!s) series.set(k, (s = { product: r.product_id, shop: r.shop_id, pts: [], name: r.product_name }));
    s.pts.push(p);
    s.name = r.product_name;
  }
  const out: PriceChange[] = [];
  for (const s of series.values()) {
    const pts = s.pts;
    const base = pts[pts.length - 1].base_unit; // like with like
    const vals = pts.filter((p) => p.base_unit === base);
    if (vals.length < 2 || vals[vals.length - 1].ms < since) continue;
    const n = vals.length;
    let recent = vals.slice(Math.max(0, n - 3));
    let prev = vals.slice(Math.max(0, n - 3 - recent.length), Math.max(0, n - recent.length));
    if (prev.length === 0) {
      const half = Math.floor(n / 2);
      prev = vals.slice(0, half); recent = vals.slice(half);
    }
    const oldC = median(prev), newC = median(recent);
    if (oldC === 0) continue;
    const pct = ((newC - oldC) / oldC) * 100;
    if (Math.abs(pct) < minPct) continue;
    out.push({
      product_id: s.product, product_name: s.name, shop_id: s.shop, shop_name: pts[0].shop_name, base_unit: base,
      old_unit_cents: oldC, new_unit_cents: newC, pct: goRound(pct * 10) / 10, latest_at: vals[n - 1].at,
    });
  }
  return out.sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct));
}

// ------------------------------------------------------- frequent items

export interface FrequentItem {
  product_id: number; product_name: string; purchases: number; last_bought: string;
  median_interval_days: number; days_since: number; due: boolean;
}

const DAY = 86400000;

/**
 * Products bought at least minCount times in the last lookbackDays. Due once the days since the last purchase reach
 * the median gap between purchases; due items first, most overdue first.
 */
export function frequentItems(db: Db, lookbackDays: number, minCount: number, now: number): FrequentItem[] {
  const rows = db.all<{ product_id: number; product_name: string; at: string }>(
    `SELECT l.product_id, p.name AS product_name, CAST(MIN(COALESCE(r.purchased_at, r.created_at)) AS TEXT) AS at
     FROM receipt_lines l
     JOIN receipts r ON r.id = l.receipt_id
     JOIN products p ON p.id = l.product_id AND p.deleted_at IS NULL
     WHERE l.kind = 'item' AND r.status IN ('ok', 'needs_review')
       AND COALESCE(r.purchased_at, r.created_at) >= ?
     GROUP BY l.product_id, r.id
     ORDER BY l.product_id, at`, iso(now - lookbackDays * DAY));
  const by = new Map<number, { name: string; dates: number[] }>();
  for (const r of rows) {
    const t = parseTs(r.at);
    if (t == null) continue;
    let a = by.get(r.product_id);
    if (!a) by.set(r.product_id, (a = { name: r.product_name, dates: [] }));
    a.dates.push(t);
  }
  const out: FrequentItem[] = [];
  for (const [id, a] of by) {
    if (a.dates.length < minCount) continue;
    a.dates.sort((x, y) => x - y);
    const gaps: number[] = [];
    for (let i = 1; i < a.dates.length; i++) gaps.push((a.dates[i] - a.dates[i - 1]) / DAY);
    gaps.sort((x, y) => x - y);
    let med = 0;
    const n = gaps.length;
    if (n > 0) med = n % 2 === 0 ? (gaps[n / 2 - 1] + gaps[n / 2]) / 2 : gaps[(n - 1) / 2];
    const last = a.dates[a.dates.length - 1];
    const since = (now - last) / DAY;
    out.push({
      product_id: id, product_name: a.name, purchases: a.dates.length, last_bought: iso(last),
      median_interval_days: goRound(med * 10) / 10, days_since: goRound(since * 10) / 10, due: med > 0 && since >= med,
    });
  }
  const overdue = (f: FrequentItem) => (f.median_interval_days === 0 ? 0 : f.days_since / f.median_interval_days);
  return out.sort((a, b) => (a.due !== b.due ? (a.due ? -1 : 1) : overdue(b) - overdue(a)));
}
