/**
 * Confirming a receipt checks off what was planned. Port of api/internal/shopping/receipt.go.
 *
 *  - only confirmed receipts dated within RECENT_DAYS of the confirmation can touch the list;
 *  - an open item whose linked product is on the receipt is checked;
 *  - free text whose best line scores >= CHECK_SCORE is checked, >= SUGGEST_SCORE is a suggestion;
 *  - a different product of the same category as a linked item is a suggestion (substitute), never a check;
 *  - a partial quantity keeps the item open with a reduced qty and the note "1 of 3 bought";
 *  - each (receipt, item) pair is handled once, and an undo is remembered.
 */
import { SUGGEST_THRESHOLD, normalise, score } from "../match";
import { notFound } from "../http";
import { ListService, type Item, type ItemRow } from "./service";
import { conflictErr } from "./util";

export const CHECK_SCORE = 0.9;
export const SUGGEST_SCORE = SUGGEST_THRESHOLD;
export const RECENT_DAYS = 3;
export const REASON_MATCH = "match";
export const REASON_SUBSTITUTE = "substitute";

export interface SuggestionRow {
  id: number; item_id: number; receipt_id: number; line_id: number | null; score: number; reason: string;
  state: string; created_at: string; resolved_at: string | null;
}
export interface Suggestion extends SuggestionRow { itemText: string; lineText: string }
export interface ReceiptResult { checked: Item[]; reduced: Item[]; suggestions: Suggestion[] }

interface LineRow {
  id: number; raw_text: string; qty: number; unit: string; product_id: number | null; product_name: string;
  product_name_en: string; product_category_id: number | null;
}
interface Line extends LineRow { texts: string[] }
interface Decision { item: ItemRow; line: Line; bound: number; score: number; check: boolean; why: string }

/** Calendar day number of an instant in a time zone (default UTC). */
function dayNumber(d: Date, tz: string): number {
  let y: number, m: number, day: number;
  if (tz === "UTC") {
    y = d.getUTCFullYear(); m = d.getUTCMonth() + 1; day = d.getUTCDate();
  } else {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
    const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
    y = get("year"); m = get("month"); day = get("day");
  }
  return Math.floor(Date.UTC(y, m - 1, day, 12) / 1000 / 86400);
}

const itemNeed = (it: ItemRow) => it.qty ?? 1;
const lineQty = (l: Line) => (l.qty <= 0 ? 1 : l.qty);
const fmtQty = (f: number) => String(f);

declare module "./service" {
  interface ListService {
    tz: string;
    eligible(rec: { status: string; confirmed_at: string | null; purchased_at: string | null }): boolean;
    reconcileReceipt(receiptId: number): ReceiptResult;
    suggestions(): Suggestion[];
    acceptSuggestion(id: number): Item;
    dismissSuggestion(id: number): void;
    undoReceipt(receiptId: number): Item[];
    revertReceipt(receiptId: number): Item[];
  }
}

const P = ListService.prototype;
P.tz = "UTC";

P.eligible = function (this: ListService, rec) {
  if (rec.status !== "ok" || !rec.confirmed_at || !rec.purchased_at) return false;
  const conf = Date.parse(rec.confirmed_at), bought = Date.parse(rec.purchased_at);
  if (Number.isNaN(conf) || Number.isNaN(bought)) return false;
  const days = dayNumber(new Date(conf), this.tz) - dayNumber(new Date(bought), this.tz);
  return days >= -1 && days <= RECENT_DAYS; // a day of slack ahead for time zones, never a future date
};

/** Checks off or suggests list items for a confirmed receipt. Safe to call again: handled pairs are skipped. */
P.reconcileReceipt = function (this: ListService, receiptId: number): ReceiptResult {
  const out: ReceiptResult = { checked: [], reduced: [], suggestions: [] };
  const rec = this.db.one<{ status: string; confirmed_at: string | null; purchased_at: string | null }>("SELECT * FROM receipts WHERE id = ?", receiptId);
  if (!rec) throw notFound();
  if (!this.eligible(rec)) return out;
  const open = this.db.all<ItemRow>(
    `SELECT i.* FROM shopping_list_items i LEFT JOIN shopping_list_groups g ON g.id = i.group_id
     WHERE i.checked_at IS NULL AND (g.id IS NULL OR (g.kind = 'checklist' AND g.archived_at IS NULL))
     ORDER BY i.created_at, i.id`,
  );
  if (open.length === 0) return out;
  const rows = this.db.all<LineRow>(
    `SELECT l.id, l.raw_text, l.qty, l.unit, l.product_id, COALESCE(p.name, '') AS product_name, COALESCE(p.name_en, '') AS product_name_en,
            p.category_id AS product_category_id
     FROM receipt_lines l LEFT JOIN products p ON p.id = l.product_id
     WHERE l.receipt_id = ? AND l.kind = 'item' ORDER BY l.line_no, l.id`,
    receiptId,
  );
  if (rows.length === 0) return out;
  const lines: Line[] = rows.map((r) => ({
    ...r,
    texts: [r.raw_text, r.product_name, r.product_name_en].map((t) => normalise(t)).filter((n) => n !== ""),
  }));
  const cats = new Map<number, number | null>();
  for (const it of open) {
    if (it.product_id !== null) {
      const p = this.db.one<{ category_id: number | null }>("SELECT category_id FROM products WHERE id = ? AND deleted_at IS NULL", it.product_id);
      if (p) cats.set(it.product_id, p.category_id);
    }
  }
  const decisions = planDecisions(open, lines, cats);
  if (decisions.length === 0) return out;

  const checkedIds: number[] = [], reducedIds: number[] = [], sugItemIds: number[] = [];
  this.db.tx(() => {
    const now = this.stamp();
    for (const d of decisions) {
      const cur = this.getItemRow(d.item.id);
      if (!cur || cur.checked_at !== null) continue; // deleted or checked meanwhile
      if (!d.check) {
        const n = this.db.run(
          `INSERT INTO shopping_list_suggestions (item_id, receipt_id, line_id, score, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (item_id, receipt_id) DO NOTHING`,
          cur.id, receiptId, d.line.id, d.score, d.why, now,
        ).rowsWritten;
        if (n > 0) sugItemIds.push(cur.id);
        continue;
      }
      const kind = this.applyBought(cur, receiptId, d.line.id, d.bound, now);
      if (kind === "checked") checkedIds.push(cur.id);
      else if (kind === "reduced") reducedIds.push(cur.id);
    }
  });
  out.checked = this.itemsByID(checkedIds);
  out.reduced = this.itemsByID(reducedIds);
  const fresh = new Set(sugItemIds);
  for (const sg of this.db.all<SuggestionRow>("SELECT * FROM shopping_list_suggestions WHERE receipt_id = ? AND state = 'open' ORDER BY id", receiptId))
    if (fresh.has(sg.item_id)) out.suggestions.push(this.suggestionOf(sg));
  return out;
};

declare module "./service" {
  interface ListService {
    applyBought(it: ItemRow, receiptId: number, lineId: number, bought: number, now: string): string;
    suggestionOf(sg: SuggestionRow): Suggestion;
    getSuggestion(id: number): SuggestionRow;
    revert(receiptId: number, purge: boolean): Item[];
  }
}

/** Records what a receipt did to the item and updates it. Returns "" when the (receipt, item) pair was already handled. */
P.applyBought = function (this: ListService, it, receiptId, lineId, bought, now) {
  const need = it.qty ?? 1;
  if (bought > 0 && bought < need) {
    let note = `${fmtQty(bought)} of ${fmtQty(need)} bought`;
    if (it.note !== null && it.note !== "") note = it.note + " · " + note;
    const n = this.db.run(
      `INSERT INTO shopping_list_receipt_checks (receipt_id, item_id, kind, line_id, bought_qty, prev_qty, prev_note, set_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (receipt_id, item_id) DO NOTHING`,
      receiptId, it.id, "reduced", lineId, bought, it.qty, it.note, note, now,
    ).rowsWritten;
    if (n === 0) return "";
    this.db.run("UPDATE shopping_list_items SET qty = ?, note = ?, updated_at = ? WHERE id = ?", need - bought, note, now, it.id);
    return "reduced";
  }
  const n = this.db.run(
    `INSERT INTO shopping_list_receipt_checks (receipt_id, item_id, kind, line_id, bought_qty, prev_qty, prev_note, set_note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (receipt_id, item_id) DO NOTHING`,
    receiptId, it.id, "checked", lineId, bought, null, null, null, now,
  ).rowsWritten;
  if (n === 0) return "";
  this.checkFromReceipt(it.id, now, receiptId, lineId);
  return "checked";
};

declare module "./service" {
  interface ListService {
    checkFromReceipt(itemId: number, now: string, receiptId: number, lineId: number | null): void;
  }
}
P.checkFromReceipt = function (this: ListService, itemId, now, receiptId, lineId) {
  this.db.run(
    "UPDATE shopping_list_items SET checked_at = ?, updated_at = ?, check_source = 'receipt', checked_receipt_id = ?, checked_line_id = ? WHERE id = ? AND checked_at IS NULL",
    now, now, receiptId, lineId, itemId,
  );
};

/** Decides, without writing, what each open item gets from the receipt. */
export function planDecisions(open: ItemRow[], lines: Line[], cats: Map<number, number | null>): Decision[] {
  const out: Decision[] = [];
  const usedLine = new Set<number>();
  const handled = new Set<number>();

  // 1. Items linked to a product that is on the receipt.
  const byProduct = new Map<number, Line[]>();
  for (const l of lines) if (l.product_id !== null) byProduct.set(l.product_id, [...(byProduct.get(l.product_id) ?? []), l]);
  // One purchase checks the product everywhere it is open, so each item is measured against the whole purchase.
  const remaining = new Map<number, number>();
  for (const [pid, ls] of byProduct) remaining.set(pid, ls.reduce((a, l) => a + lineQty(l), 0));
  for (const it of open) {
    if (it.product_id === null) continue;
    const ls = byProduct.get(it.product_id);
    if (!ls || ls.length === 0) continue;
    const have = remaining.get(it.product_id) ?? 0;
    if (have <= 0) continue;
    const need = itemNeed(it);
    let got = Math.min(have, need);
    if (ls[0].unit !== "pc") got = need; // weighed or by volume: any purchase covers the item
    for (const l of ls) usedLine.add(l.id);
    handled.add(it.id);
    out.push({ item: it, line: ls[0], bound: got, score: 1, check: true, why: REASON_MATCH });
  }

  // 2. Everything else against the lines no linked item claimed.
  interface Pair { item: ItemRow; line: Line; score: number; why: string }
  const pairs: Pair[] = [];
  for (const it of open) {
    if (handled.has(it.id)) continue;
    const itemNorm = normalise(it.text);
    for (const l of lines) {
      if (usedLine.has(l.id)) continue;
      let best = 0;
      for (const b of l.texts) best = Math.max(best, score(itemNorm, b));
      if (best < SUGGEST_SCORE) continue;
      const p: Pair = { item: it, line: l, score: best, why: REASON_MATCH };
      if (it.product_id !== null) {
        if (l.product_id === null || l.product_id === it.product_id) continue;
        // A linked item whose product was not bought: only a similar product of the same category, as a suggestion.
        const ic = cats.get(it.product_id) ?? null, lc = l.product_category_id;
        if (ic === null || lc === null || ic !== lc) continue;
        p.why = REASON_SUBSTITUTE;
      }
      pairs.push(p);
    }
  }
  pairs.sort((a, b) => b.score - a.score); // stable
  const itemDone = new Set<number>();
  for (const p of pairs) {
    if (itemDone.has(p.item.id) || usedLine.has(p.line.id)) continue;
    itemDone.add(p.item.id);
    usedLine.add(p.line.id);
    const d: Decision = { item: p.item, line: p.line, bound: 0, score: p.score, check: false, why: p.why };
    if (p.why === REASON_MATCH && p.score >= CHECK_SCORE) {
      d.check = true;
      const need = itemNeed(p.item);
      d.bound = lineQty(p.line);
      if (p.line.unit !== "pc" || d.bound > need) d.bound = need;
    }
    out.push(d);
  }

  // 3. The same free text open in another group is the same purchase: it gets the same decision.
  const twinKey = (it: ItemRow) => `${it.product_id ?? 0}|${normalise(it.text)}`;
  const decided = new Set<number>();
  const byKey = new Map<string, Decision>();
  for (const d of out) {
    decided.add(d.item.id);
    if (d.item.product_id === null) byKey.set(twinKey(d.item), d);
  }
  for (const it of open) {
    if (decided.has(it.id) || it.product_id !== null) continue;
    const d0 = byKey.get(twinKey(it));
    if (d0) {
      const d = { ...d0, item: it };
      if (d.check) d.bound = Math.min(d.bound, itemNeed(it));
      out.push(d);
    }
  }
  return out;
}

P.suggestionOf = function (this: ListService, sg) {
  const out: Suggestion = { ...sg, itemText: "", lineText: "" };
  const it = this.db.one<{ text: string }>("SELECT text FROM shopping_list_items WHERE id = ?", sg.item_id);
  if (it) out.itemText = it.text;
  if (sg.line_id !== null) {
    const l = this.db.one<{ raw_text: string }>("SELECT raw_text FROM receipt_lines WHERE id = ?", sg.line_id);
    if (l) out.lineText = l.raw_text;
  }
  return out;
};

/** The open "Looks bought?" rows. */
P.suggestions = function (this: ListService) {
  return this.db
    .all<SuggestionRow>(
      `SELECT s.* FROM shopping_list_suggestions s JOIN shopping_list_items i ON i.id = s.item_id
       WHERE s.state = 'open' AND i.checked_at IS NULL ORDER BY s.id`,
    )
    .map((r) => this.suggestionOf(r));
};

P.getSuggestion = function (this: ListService, id) {
  const sg = this.db.one<SuggestionRow>("SELECT * FROM shopping_list_suggestions WHERE id = ?", id);
  if (!sg) throw notFound();
  return sg;
};

/** Checks the item off as bought on that receipt. Accepting twice is harmless; accepting a dismissed one is a conflict. */
P.acceptSuggestion = function (this: ListService, id) {
  const sg = this.getSuggestion(id);
  if (sg.state === "dismissed") throw conflictErr("suggestion was dismissed");
  this.db.tx(() => {
    const now = this.stamp();
    if (sg.state === "open") this.db.run("UPDATE shopping_list_suggestions SET state = ?, resolved_at = ? WHERE id = ?", "accepted", now, id);
    const it = this.getItemRow(sg.item_id);
    if (!it) throw notFound();
    if (it.checked_at !== null || sg.state !== "open") return;
    // Insert ignores a pair the receipt already handled once; the user's accept still wins.
    this.db.run(
      `INSERT INTO shopping_list_receipt_checks (receipt_id, item_id, kind, line_id, bought_qty, prev_qty, prev_note, set_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (receipt_id, item_id) DO NOTHING`,
      sg.receipt_id, it.id, "checked", sg.line_id, null, null, null, null, now,
    );
    this.checkFromReceipt(it.id, now, sg.receipt_id, sg.line_id);
  });
  const row = this.getItemRow(sg.item_id);
  if (!row) throw notFound();
  return this.enrich(row);
};

/** Hides a suggestion for good (the same receipt never suggests the item again). */
P.dismissSuggestion = function (this: ListService, id) {
  const sg = this.getSuggestion(id);
  if (sg.state === "accepted") throw conflictErr("suggestion was accepted");
  if (sg.state === "dismissed") return;
  this.db.run("UPDATE shopping_list_suggestions SET state = ?, resolved_at = ? WHERE id = ?", "dismissed", this.stamp(), id);
};

/** Puts back every item the receipt checked or reduced. Items the user changed since are left alone. */
P.undoReceipt = function (this: ListService, receiptId) {
  if (!this.db.one("SELECT id FROM receipts WHERE id = ?", receiptId)) throw notFound();
  return this.revert(receiptId, false);
};

/** undoReceipt for a receipt that is being deleted or unconfirmed: also forgets what it did. */
P.revertReceipt = function (this: ListService, receiptId) {
  return this.revert(receiptId, true);
};

P.revert = function (this: ListService, receiptId, purge) {
  const ids: number[] = [];
  this.db.tx(() => {
    const now = this.stamp();
    const checks = this.db.all<{
      id: number; item_id: number; kind: string; bought_qty: number | null; prev_qty: number | null; prev_note: string | null; set_note: string | null;
    }>("SELECT * FROM shopping_list_receipt_checks WHERE receipt_id = ? AND undone_at IS NULL ORDER BY id DESC", receiptId);
    for (const c of checks) {
      const it = this.getItemRow(c.item_id);
      if (!it) continue;
      if (c.kind === "checked") {
        if (it.checked_at !== null && it.check_source === "receipt" && (it.checked_receipt_id ?? 0) === receiptId) {
          this.db.run(
            "UPDATE shopping_list_items SET checked_at = NULL, updated_at = ?, check_source = 'manual', checked_receipt_id = NULL, checked_line_id = NULL WHERE id = ?",
            now, it.id,
          );
          ids.push(it.id);
        }
      } else if (c.kind === "reduced") {
        if (it.checked_at !== null) continue;
        let qty = it.qty;
        if (c.bought_qty !== null) qty = it.qty === null ? c.prev_qty : (it.qty ?? 0) + c.bought_qty;
        let note = it.note;
        if (note === c.set_note) note = c.prev_note;
        this.db.run("UPDATE shopping_list_items SET qty = ?, note = ?, updated_at = ? WHERE id = ?", qty, note, now, it.id);
        ids.push(it.id);
      }
      this.db.run("UPDATE shopping_list_receipt_checks SET undone_at = ? WHERE id = ?", now, c.id);
    }
    if (purge) {
      this.db.run("DELETE FROM shopping_list_receipt_checks WHERE receipt_id = ?", receiptId);
      this.db.run("DELETE FROM shopping_list_suggestions WHERE receipt_id = ?", receiptId);
    }
  });
  return this.itemsByID(ids);
};
