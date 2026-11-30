import type { Hono } from "hono";
import type { Household, HEnv } from "../household";
import { bad, body, pathId } from "../http";
import { create, list, remove, update, type Item } from "../categories/service";

/** Same JSON as the Go `toCategory`: color omitted when null, sort always 0 (categories are alphabetical). */
function toCategory(c: Item) {
  const out: Record<string, unknown> = { id: c.id, name: c.name, sort: 0, product_count: c.product_count };
  if (c.color != null) out.color = c.color;
  return out;
}

async function input(c: Parameters<typeof body>[0]) {
  const b = await body(c);
  if (b.name != null && typeof b.name !== "string") throw bad("invalid JSON: name must be a string");
  if (b.color != null && typeof b.color !== "string") throw bad("invalid JSON: color must be a string");
  // `sort` is accepted and ignored: categories are alphabetical
  return { name: (b.name as string | undefined) ?? "", color: (b.color as string | null | undefined) ?? null };
}

export function registerCategories(app: Hono<HEnv>, h: Household) {
  app.get("/v1/categories", (c) => c.json(list(h.db).map(toCategory)));

  app.post("/v1/categories", async (c) => {
    const i = await input(c);
    return c.json(toCategory(create(h.db, i.name, i.color)), 201);
  });

  app.patch("/v1/categories/:id", async (c) => {
    const id = pathId(c);
    const i = await input(c);
    return c.json(toCategory(update(h.db, id, i.name, i.color)));
  });

  app.delete("/v1/categories/:id", (c) => {
    const id = pathId(c);
    const v = c.req.query("move_to");
    let moveTo: number | null = null;
    if (v !== undefined && v !== "") {
      const n = /^[+-]?\d+$/.test(v) ? Number(v) : NaN;
      if (!Number.isSafeInteger(n) || n < 0) throw bad("move_to must be a category id, or 0 for no category");
      moveTo = n;
    }
    remove(h.db, id, moveTo);
    return c.body(null, 204);
  });
}
