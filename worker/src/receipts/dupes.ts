// Possible-duplicate detection (Go: receipts/duplicates.go). Computed on read; only "keep both" is stored.
import type { Household } from "../household";
import { now, ts } from "../db";
import { localDayKey, localMidnight, hasLocalTime, TZ } from "./text";

export const LINE_OVERLAP = 0.6;
export const SMALL_BASKET_CENTS = 1000;
export const MIN_SMALL_BASKET_ITEMS = 3;
export const MATCH_TOTAL_DATE = "total+date";
export const MATCH_TOTAL_DATE_LINES = "total+date+lines";

export interface Duplicate {
  receiptId: number; purchasedAt: string; totalCents: number; shopId: number | null; match: string;
  sharedLines: number; itemLines: number; otherItemLines: number; timeMatches: boolean;
}
interface DupRec { id: number; shop: number | null; at: Date; atStr: string; total: number }

const toRec = (id: number, shop: number | null, at: string, total: number): DupRec | null => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? null : { id, shop, at: d, atStr: at, total };
};
const compatible = (a: number | null, b: number | null) => a === null || b === null || a === b;
const day = (d: Date) => localDayKey(d, TZ);
const minute = (d: Date) => Math.floor(d.getTime() / 60000);

function sharedLines(a: string[], b: string[]): number {
  const count = new Map<string, number>();
  for (const x of b) count.set(x, (count.get(x) ?? 0) + 1);
  let n = 0;
  for (const x of a) if ((count.get(x) ?? 0) > 0) { count.set(x, count.get(x)! - 1); n++; }
  return n;
}

function itemNorms(h: Household, ids: number[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    for (const r of h.db.all<{ receipt_id: number; norm_text: string }>(
      `SELECT receipt_id, norm_text FROM receipt_lines WHERE kind = 'item' AND norm_text != '' AND receipt_id IN (${chunk.map(() => "?").join(",")}) ORDER BY receipt_id, line_no`, ...chunk)) {
      (out.get(r.receipt_id) ?? out.set(r.receipt_id, []).get(r.receipt_id)!).push(r.norm_text);
    }
  }
  return out;
}

function pair(me: DupRec, o: DupRec, mine: string[], theirs: string[]): Duplicate | null {
  if (me.total !== o.total || me.total <= 0 || !compatible(me.shop, o.shop) || day(me.at) !== day(o.at)) return null;
  const shared = sharedLines(mine, theirs);
  const longest = Math.max(mine.length, theirs.length);
  const strong = longest > 0 && shared / longest >= LINE_OVERLAP;
  if (me.total < SMALL_BASKET_CENTS && !strong && Math.min(mine.length, theirs.length) < MIN_SMALL_BASKET_ITEMS) return null;
  return {
    receiptId: o.id, purchasedAt: o.atStr, totalCents: o.total, shopId: o.shop, match: strong ? MATCH_TOTAL_DATE_LINES : MATCH_TOTAL_DATE,
    sharedLines: shared, itemLines: mine.length, otherItemLines: theirs.length,
    timeMatches: hasLocalTime(me.at) && hasLocalTime(o.at) && minute(me.at) === minute(o.at),
  };
}

/** Strongest match among older receipts: line overlap, equal time of day, oldest date, lowest id. */
function best(me: DupRec, older: DupRec[], norms: Map<number, string[]>): Duplicate | null {
  const found: Duplicate[] = [];
  for (const o of older) { const d = pair(me, o, norms.get(me.id) ?? [], norms.get(o.id) ?? []); if (d) found.push(d); }
  if (found.length === 0) return null;
  found.sort((a, b) => {
    const x = a.match === MATCH_TOTAL_DATE_LINES, y = b.match === MATCH_TOTAL_DATE_LINES;
    if (x !== y) return x ? -1 : 1;
    if (a.timeMatches !== b.timeMatches) return a.timeMatches ? -1 : 1;
    const c = Date.parse(a.purchasedAt) - Date.parse(b.purchasedAt);
    return c !== 0 ? c : a.receiptId - b.receiptId;
  });
  return found[0];
}

export function possibleDuplicate(h: Household, id: number): Duplicate | null {
  const rec = h.db.one<{ shop_id: number | null; total_cents: number | null; purchased_at: string | null; status: string }>("SELECT shop_id, total_cents, purchased_at, status FROM receipts WHERE id = ?", id);
  if (!rec || rec.total_cents === null || rec.total_cents <= 0 || rec.purchased_at === null || (rec.status !== "ok" && rec.status !== "needs_review")) return null;
  if (h.db.one("SELECT 1 AS x FROM receipt_duplicate_dismissals WHERE receipt_id = ?", id)) return null;
  const me = toRec(id, rec.shop_id, rec.purchased_at, rec.total_cents);
  if (!me) return null;
  const rows = h.db.all<{ id: number; shop_id: number | null; purchased_at: string; total_cents: number }>(
    "SELECT id, shop_id, purchased_at, total_cents FROM receipts WHERE total_cents = ? AND purchased_at >= ? AND purchased_at < ? AND id < ? AND status IN ('ok', 'needs_review') ORDER BY id",
    me.total, ts(localMidnight(day(me.at))), ts(localMidnight(day(me.at), 1)), id);
  if (rows.length === 0) return null;
  const older = rows.map((r) => toRec(r.id, r.shop_id, r.purchased_at, r.total_cents)).filter((x): x is DupRec => x !== null);
  return best(me, older, itemNorms(h, [id, ...older.map((o) => o.id)]));
}

/** For every receipt that currently looks like an older one, that match. Dismissed receipts are left out. */
export function possibleDuplicates(h: Household): Map<number, Duplicate> {
  const rows = h.db.all<{ id: number; shop_id: number | null; purchased_at: string; total_cents: number }>(
    `SELECT id, shop_id, purchased_at, total_cents FROM receipts
     WHERE total_cents IS NOT NULL AND total_cents > 0 AND purchased_at IS NOT NULL AND status IN ('ok', 'needs_review') ORDER BY id`);
  const skip = new Set(h.db.all<{ receipt_id: number }>("SELECT receipt_id FROM receipt_duplicate_dismissals").map((r) => r.receipt_id));
  const groups = new Map<string, DupRec[]>();
  for (const r of rows) {
    const rec = toRec(r.id, r.shop_id, r.purchased_at, r.total_cents);
    if (!rec) continue;
    const k = `${rec.total}|${day(rec.at)}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(rec);
  }
  const out = new Map<number, Duplicate>();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const norms = itemNorms(h, g.map((r) => r.id));
    g.forEach((me, i) => {
      if (skip.has(me.id) || i === 0) return;
      const d = best(me, g.slice(0, i), norms);
      if (d) out.set(me.id, d);
    });
  }
  return out;
}

export const dismissDuplicate = (h: Household, id: number) =>
  void h.db.run("INSERT INTO receipt_duplicate_dismissals (receipt_id, dismissed_at) VALUES (?, ?) ON CONFLICT (receipt_id) DO NOTHING", id, now());
export const undismissDuplicate = (h: Household, id: number) =>
  void h.db.run("DELETE FROM receipt_duplicate_dismissals WHERE receipt_id = ?", id);
