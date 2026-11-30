import type { Hono } from "hono";
import type { Household, HEnv } from "../household";
import { bad } from "../http";
import { search } from "../search/search";

export function registerSearch(app: Hono<HEnv>, h: Household) {
  app.get("/v1/search", (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (q === "") throw bad("q is required");
    const lv = c.req.query("limit");
    let limit = 10;
    if (lv) {
      const n = /^[+-]?\d+$/.test(lv) ? Number(lv) : NaN;
      if (!(n >= 1 && n <= 50)) throw bad("limit must be 1..50");
      limit = n;
    }
    return c.json(search(h.db, q, limit));
  });
}
