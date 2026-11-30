import type { Hono } from "hono";
import type { Household, HEnv } from "../household";
import { now } from "../db";
import { bad, body, notFound, pathId } from "../http";

interface ShopRow {
  id: number; name: string; chain: string | null; branch: string | null; address: string | null; city: string | null;
  notes: string | null; domain: string | null; created_at: string; updated_at: string;
}

/** Same JSON as the Go `toShop`: null columns are omitted. */
function toShop(r: ShopRow) {
  const out: Record<string, unknown> = { id: r.id, name: r.name, created_at: r.created_at, updated_at: r.updated_at };
  for (const k of ["chain", "branch", "address", "city", "notes", "domain"] as const) if (r[k] != null) out[k] = r[k];
  return out;
}

const opt = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

function input(b: Record<string, unknown>) {
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name) throw bad("name is required");
  return { name, chain: opt(b.chain), branch: opt(b.branch), address: opt(b.address), city: opt(b.city), notes: opt(b.notes), domain: b.domain };
}

export function registerShops(app: Hono<HEnv>, h: Household) {
  const get = (id: number) => h.db.one<ShopRow>("SELECT * FROM shops WHERE id = ? AND deleted_at IS NULL", id);

  app.get("/v1/shops", (c) => c.json(h.db.all<ShopRow>("SELECT * FROM shops WHERE deleted_at IS NULL ORDER BY name").map(toShop)));

  app.get("/v1/shops/:id", (c) => {
    const s = get(pathId(c));
    if (!s) throw notFound();
    return c.json(toShop(s));
  });

  app.post("/v1/shops", async (c) => {
    const i = input(await body(c));
    const t = now();
    const id = h.db.insert(
      "INSERT INTO shops (name, chain, branch, address, city, notes, domain, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      i.name, i.chain, i.branch, i.address, i.city, i.notes, opt(i.domain), t, t,
    );
    return c.json(toShop(get(id)!), 201);
  });

  app.patch("/v1/shops/:id", async (c) => {
    const id = pathId(c);
    const cur = get(id);
    if (!cur) throw notFound();
    const i = input(await body(c));
    const domain = i.domain === undefined ? cur.domain : opt(i.domain);
    h.db.run(
      "UPDATE shops SET name=?, chain=?, branch=?, address=?, city=?, notes=?, domain=?, updated_at=? WHERE id=?",
      i.name, i.chain, i.branch, i.address, i.city, i.notes, domain, now(), id,
    );
    return c.json(toShop(get(id)!));
  });

  app.delete("/v1/shops/:id", (c) => {
    const t = now();
    const r = h.db.run("UPDATE shops SET deleted_at=?, updated_at=? WHERE id=? AND deleted_at IS NULL", t, t, pathId(c));
    if (r.rowsWritten === 0) throw notFound();
    return c.body(null, 204);
  });
}
