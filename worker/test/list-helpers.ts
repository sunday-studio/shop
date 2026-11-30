import { runInDurableObject } from "cloudflare:test";
import { env, type World } from "./helpers";
import type { Household } from "../src/household";
import type { Db } from "../src/db";
import { ListService } from "../src/list";
import { PlanService } from "../src/list/plan";

/** Run code inside the household's Durable Object with direct database access. */
export async function inDb<T>(w: World, fn: (db: Db) => T): Promise<T> {
  const stub = env.HOUSEHOLD.get(env.HOUSEHOLD.idFromName("h:" + w.householdId));
  return runInDurableObject(stub as unknown as DurableObjectStub<Household>, (h: Household) => fn(h.db));
}

const T = "2026-10-10T00:00:00Z";
let seq = 0;

export const addShop = (db: Db, name: string) => db.insert("INSERT INTO shops (name, created_at, updated_at) VALUES (?, ?, ?)", name, T, T);
export const addCategory = (db: Db, name: string) => db.insert("INSERT INTO categories (name, sort) VALUES (?, 500)", name);
export function addProduct(db: Db, name: string, cat = 0, size = 0, unit = ""): number {
  return db.insert(
    "INSERT INTO products (name, category_id, net_quantity, net_unit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    name, cat || null, size > 0 ? size : null, size > 0 ? unit : null, T, T,
  );
}

export interface SeedLine { raw?: string; total: number; product?: number; kind?: string; qty?: number; unit?: string; parent?: number }
/** A receipt (default status ok, confirmed) with lines; returns [receiptId, ...lineIds]. */
export function addReceipt(db: Db, shop: number | null, at: string, lines: SeedLine[], opts: { status?: string; confirmed?: string | null } = {}): number[] {
  seq++;
  const id = db.insert(
    "INSERT INTO receipts (shop_id, purchased_at, image_path, image_sha256, status, confirmed_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
    shop, at, "p" + seq, "s" + seq + Math.random(), opts.status ?? "ok", opts.confirmed === undefined ? T : opts.confirmed, T, T,
  );
  const ids = lines.map((l, i) =>
    db.insert(
      "INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, line_total_cents, product_id, parent_line_id) VALUES (?,?,?,?,?,?,?,?,?,?)",
      id, i + 1, l.raw ?? "x", (l.raw ?? "x").toLowerCase(), l.kind ?? "item", l.qty ?? 1, l.unit ?? "pc", l.total, l.product ?? null, l.parent ?? null,
    ),
  );
  return [id, ...ids];
}

/** The "same kind of item" group the user confirmed (what GroupsService.confirm writes). */
export function confirmGroup(db: Db, ids: number[], name = "group") {
  const gid = db.insert("INSERT INTO product_groups (name, created_at, updated_at) VALUES (?, ?, ?)", name, T, T);
  for (const id of ids) db.run("UPDATE products SET group_id = ? WHERE id = ?", gid, id);
  return gid;
}

export function addItem(db: Db, text: string, product = 0, qty = 0, createdAt = T): number {
  return db.insert("INSERT INTO shopping_list_items (product_id, text, qty, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", product || null, text, qty || null, createdAt, T);
}

export interface Clock { t: number; now: () => Date; advance: (ms: number) => void }
export function clock(start = "2026-10-11T12:00:00Z"): Clock {
  const c: Clock = { t: Date.parse(start), now: () => new Date(c.t), advance: (ms) => { c.t += ms; } };
  return c;
}
export const listService = (db: Db, c?: Clock) => new ListService(db, c?.now);
export const planService = (db: Db, c?: Clock) => new PlanService(db, c?.now);
