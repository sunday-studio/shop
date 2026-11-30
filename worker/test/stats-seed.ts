import { runInDurableObject } from "cloudflare:test";
import { env, type World } from "./helpers";
import type { Household } from "../src/household";
import type { Db } from "../src/db";

/** Run SQL directly in the household's Durable Object (the receipts routes belong to another module). */
export async function inDb<T>(w: World, fn: (db: Db) => T): Promise<T> {
  const stub = env.HOUSEHOLD.get(env.HOUSEHOLD.idFromName("h:" + w.householdId));
  return runInDurableObject(stub, (h: Household) => fn(h.db));
}

export interface SeedLine { raw: string; total: number; product?: number; kind?: string; qty?: number; unit?: string; parent?: number }

let sha = 0;
/** An `ok` receipt with lines; returns [receiptId, ...lineIds]. */
export function receipt(db: Db, shop: number | null, at: string, total: number, lines: SeedLine[], status = "ok"): number[] {
  const t = "2026-10-10T00:00:00Z";
  const id = db.insert(
    "INSERT INTO receipts (shop_id, purchased_at, total_cents, image_path, image_sha256, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
    shop, at, total, "x.jpg", "sha" + ++sha + Math.random(), status, t, t);
  const ids = lines.map((l, i) =>
    db.insert(
      "INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, line_total_cents, product_id, parent_line_id) VALUES (?,?,?,?,?,?,?,?,?,?)",
      id, i + 1, l.raw, l.raw.toLowerCase(), l.kind ?? "item", l.qty ?? 1, l.unit ?? "pc", l.total, l.product ?? null, l.parent ?? null));
  return [id, ...ids];
}

export interface Fixture { ah: number; lidl: number; dairy: number; milk: number; bananas: number; r: number[][] }

/** Two shops, milk bought 4x (3 at AH, 1 at Lidl), bananas once (the Go `newStatsFixture`). */
export function statsFixture(db: Db): Fixture {
  const t = "2026-10-10T00:00:00Z";
  const ah = db.insert("INSERT INTO shops (name, created_at, updated_at) VALUES ('AH', ?, ?)", t, t);
  const lidl = db.insert("INSERT INTO shops (name, created_at, updated_at) VALUES ('Lidl', ?, ?)", t, t);
  const dairy = db.one<{ id: number }>("SELECT id FROM categories WHERE name = 'Dairy'")!.id;
  const milk = db.insert(
    "INSERT INTO products (name, category_id, net_quantity, net_unit, created_at, updated_at) VALUES ('Halfvolle melk', ?, 1500, 'ml', ?, ?)", dairy, t, t);
  const bananas = db.insert("INSERT INTO products (name, created_at, updated_at) VALUES ('Bananen', ?, ?)", t, t);
  const r1 = receipt(db, ah, "2026-09-01T10:00:00Z", 328, [
    { raw: "MELK", total: 129, product: milk },
    { raw: "BANANEN", total: 199, qty: 1, unit: "kg", product: bananas },
  ]);
  const r2 = receipt(db, ah, "2026-09-15T10:00:00Z", 139, [{ raw: "MELK", total: 139, product: milk }]);
  const r3 = receipt(db, lidl, "2026-09-20T10:00:00Z", 119, [{ raw: "HALFVOLLE MELK", total: 119, product: milk }]);
  const r4 = receipt(db, ah, "2026-10-01T10:00:00Z", 139, [{ raw: "MELK", total: 149, product: milk }]);
  db.insert("INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, line_total_cents, parent_line_id) VALUES (?,?,?,?,?,?,?,?,?)",
    r4[0], 2, "BONUS MELK", "bonus melk", "discount", 1, "pc", -10, r4[1]);
  return { ah, lidl, dairy, milk, bananas, r: [r1, r2, r3, r4] };
}
