/** Product categories: unique case-insensitive names, colours, deletion with reassignment. Port of api/internal/categories. */
import type { Db } from "../db";
import { now } from "../db";
import { ApiError, conflict } from "../http";

export const COLORS = ["blue", "green", "red", "orange", "yellow", "cyan", "purple", "teal", "pink", "grey"];

export interface Category { id: number; name: string; sort: number; deleted_at: string | null; color: string | null }
export interface Item extends Category { product_count: number }

const invalid = (m: string) => new ApiError(400, "invalid input", "invalid input: " + m);
const notFound = () => new ApiError(404, "not found");
const nameTaken = () => conflict("category name taken", "a category with this name exists", "category_name_taken");

export function list(db: Db): Item[] {
  return db.all<Item>(
    `SELECT c.*, CAST((SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.deleted_at IS NULL) AS INTEGER) AS product_count
     FROM categories c WHERE c.deleted_at IS NULL ORDER BY c.name COLLATE NOCASE`,
  );
}

const getRow = (db: Db, id: number) => db.one<Category>("SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL", id);
const countProducts = (db: Db, id: number) =>
  db.one<{ n: number }>("SELECT COUNT(*) AS n FROM products WHERE category_id = ? AND deleted_at IS NULL", id)!.n;

export function get(db: Db, id: number): Item {
  const c = getRow(db, id);
  if (!c) throw notFound();
  return { ...c, product_count: countProducts(db, id) };
}

function cleanName(name: string): string {
  const n = name.split(/\s+/).filter(Boolean).join(" ");
  if (n === "") throw invalid("name is required");
  return n;
}

function checkColor(c: string | null) {
  if (c !== null && !COLORS.includes(c)) throw invalid("color must be one of " + COLORS.join(", "));
}

/** First token no active category uses, wrapping when all ten are taken. */
function firstUnusedColor(db: Db): string {
  const cats = db.all<{ color: string | null }>("SELECT color FROM categories WHERE deleted_at IS NULL");
  const used = new Set(cats.map((c) => c.color));
  return COLORS.find((c) => !used.has(c)) ?? COLORS[cats.length % COLORS.length];
}

const sameName = (db: Db, name: string) =>
  db.all<Category>("SELECT * FROM categories WHERE name = ? COLLATE NOCASE ORDER BY deleted_at IS NOT NULL, id", name);

/** Add a category. A soft-deleted one with the same name (any case) is brought back instead. */
export function create(db: Db, rawName: string, color: string | null): Item {
  const name = cleanName(rawName);
  checkColor(color);
  const id = db.tx(() => {
    const same = sameName(db, name);
    if (same.some((s) => s.deleted_at === null)) throw nameTaken();
    const dead = same[0];
    const col = color ?? dead?.color ?? firstUnusedColor(db);
    if (dead) {
      db.run("UPDATE categories SET deleted_at = NULL, name = ?, color = ? WHERE id = ?", name, col, dead.id);
      return dead.id;
    }
    return db.insert("INSERT INTO categories (name, sort, color) VALUES (?, 0, ?)", name, col);
  });
  return get(db, id);
}

/** Rename and/or recolour. Another active category with the name conflicts; a soft-deleted one is renamed out of the way. */
export function update(db: Db, id: number, rawName: string, color: string | null): Item {
  const name = cleanName(rawName);
  checkColor(color);
  db.tx(() => {
    const cur = getRow(db, id);
    if (!cur) throw notFound();
    for (const o of sameName(db, name)) {
      if (o.id === id) continue;
      if (o.deleted_at === null) throw nameTaken();
      db.run("UPDATE categories SET name = name || ' (deleted ' || id || ')' WHERE id = ?", o.id);
    }
    db.run("UPDATE categories SET name = ?, color = ? WHERE id = ? AND deleted_at IS NULL", name, color ?? cur.color, id);
  });
  return get(db, id);
}

/**
 * Soft-delete. Products move to moveTo (null = not given; 0 = no category) in the same transaction. With products
 * and no moveTo nothing is deleted and a 409 category_has_products is thrown.
 */
export function remove(db: Db, id: number, moveTo: number | null): void {
  db.tx(() => {
    if (!getRow(db, id)) throw notFound();
    const n = countProducts(db, id);
    const t = now();
    let to: number | null = null;
    if (moveTo !== null && moveTo !== 0) {
      if (moveTo === id) throw invalid("move_to is the category being deleted");
      if (!getRow(db, moveTo)) throw invalid(`move_to category ${moveTo} does not exist`);
      to = moveTo;
    }
    if (n > 0 && moveTo === null) {
      throw conflict("category has products", `category has ${n} products; say where to move them`, "category_has_products", { product_count: n });
    }
    if (n > 0) {
      db.run(
        "UPDATE products SET category_id = ?, category_source = ?, updated_at = ? WHERE category_id = ? AND deleted_at IS NULL",
        to, to !== null ? "manual" : null, t, id,
      );
    }
    // taught keywords follow the products, or go with the category
    if (to !== null) db.run("UPDATE category_keywords SET category_id = ? WHERE category_id = ?", to, id);
    else db.run("DELETE FROM category_keywords WHERE category_id = ?", id);
    db.run("UPDATE categories SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL", t, id);
  });
}
