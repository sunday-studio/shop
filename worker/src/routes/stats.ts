import type { Context, Hono } from "hono";
import type { Household, HEnv } from "../household";
import { bad, notFound, pathId } from "../http";
import * as stats from "../stats/stats";
import { addDays, civilOf, DEFAULT_TZ, midnight, parseDateOnly } from "../stats/tz";

const tzOf = (h: Household) => (h["env"] as unknown as { TIMEZONE?: string }).TIMEZONE || DEFAULT_TZ;

/** `YYYY-MM-DD` as local midnight plus addDays (the Go `localDate`); null when absent. */
function localDate(v: string | undefined, add: number, tz: string): number | null {
  if (!v) return null;
  const c = parseDateOnly(v);
  if (!c) throw bad(`invalid date "${v}", want YYYY-MM-DD`);
  return midnight(addDays(c, add), tz);
}

function optInt(c: Context, name: string): number | null {
  const v = c.req.query(name);
  if (!v) return null;
  if (!/^[+-]?\d+$/.test(v)) throw bad(`invalid ${name}`);
  return Number(v);
}

function intParam(c: Context, name: string, def: number, lo: number, hi: number): number {
  const v = c.req.query(name);
  if (!v) return def;
  const n = /^[+-]?\d+$/.test(v) ? Number(v) : NaN;
  if (!(n >= lo && n <= hi)) throw bad(`${name} must be ${lo}..${hi}`);
  return n;
}

export function registerStats(app: Hono<HEnv>, h: Household) {
  const tz = tzOf(h);

  app.get("/v1/stats/spend", (c) => {
    const today = civilOf(Date.now(), tz);
    let from = midnight(addDays(today, -29), tz), to = midnight(addDays(today, 1), tz);
    from = localDate(c.req.query("from"), 0, tz) ?? from;
    to = localDate(c.req.query("to"), 1, tz) ?? to;
    if (!(from < to)) throw bad("from must be before to");
    const shopId = optInt(c, "shop_id"), categoryId = optInt(c, "category_id");
    const q: stats.SpendQuery = {
      from, to, groupBy: c.req.query("group_by") || "month", splitBy: c.req.query("split_by") ?? "", shopId, categoryId,
    };
    try {
      return c.json(stats.spend(h.db, q, tz));
    } catch (e) {
      if (e instanceof stats.InvalidQuery) throw bad(e.message);
      throw e;
    }
  });

  const productId = (c: Context) => {
    const id = pathId(c);
    if (!h.db.one("SELECT id FROM products WHERE id = ? AND deleted_at IS NULL", id)) throw notFound();
    return id;
  };

  app.get("/v1/stats/products/:id/prices", (c) => {
    const id = productId(c);
    return c.json(stats.priceHistory(h.db, id, optInt(c, "shop_id")));
  });

  app.get("/v1/stats/products/:id/compare", (c) => c.json(stats.compare(h.db, productId(c))));

  app.get("/v1/stats/price-changes", (c) => {
    const since = localDate(c.req.query("since"), 0, tz) ?? Date.now() - 90 * 86400000;
    let minPct = 5;
    const v = c.req.query("min_pct");
    if (v) {
      const f = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v) ? Number(v) : NaN;
      if (!(f >= 0)) throw bad("invalid min_pct");
      minPct = f;
    }
    return c.json(stats.priceChanges(h.db, since, minPct));
  });

  app.get("/v1/stats/frequent-items", (c) => {
    const lookback = intParam(c, "lookback_days", 180, 1, 730);
    const minCount = intParam(c, "min_count", 3, 2, 1000);
    return c.json(stats.frequentItems(h.db, lookback, minCount, Date.now()));
  });
}
