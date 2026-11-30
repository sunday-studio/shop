import type { Hono } from "hono";
import type { Household, HEnv } from "../household";
import { bad, body, pathId } from "../http";
import { GroupsService, MAX_SUGGESTIONS } from "../groups/service";

function str(b: Record<string, unknown>, k: string): string {
  const v = b[k];
  if (v == null) return "";
  if (typeof v !== "string") throw bad(`invalid JSON: ${k} must be a string`);
  return v;
}
function int(b: Record<string, unknown>, k: string): number {
  const v = b[k];
  if (v == null) return 0;
  if (typeof v !== "number" || !Number.isInteger(v)) throw bad(`invalid JSON: ${k} must be an integer`);
  return v;
}
function ids(b: Record<string, unknown>, k: string): number[] {
  const v = b[k];
  if (v == null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "number" || !Number.isInteger(x))) throw bad(`invalid JSON: ${k} must be a list of integers`);
  return v as number[];
}

export function registerProductGroups(app: Hono<HEnv>, h: Household) {
  const svc = new GroupsService(h.db);

  app.get("/v1/product-groups", (c) => c.json(svc.groups()));

  // Registered before /:id so "suggestions" is not read as an id.
  app.get("/v1/product-groups/suggestions", (c) => {
    const v = c.req.query("limit");
    let limit = MAX_SUGGESTIONS;
    if (v !== undefined && v !== "") {
      const n = /^[+-]?\d+$/.test(v) ? Number(v) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > MAX_SUGGESTIONS) throw bad(`limit must be 1..${MAX_SUGGESTIONS}`);
      limit = n;
    }
    return c.json(svc.suggestions(limit));
  });

  const confirm = async (c: Parameters<typeof body>[0]) => {
    const b = await body(c);
    return c.json(svc.confirm(ids(b, "product_ids"), str(b, "name")));
  };
  app.post("/v1/product-groups", confirm);
  app.post("/v1/product-groups/confirm", confirm);

  app.post("/v1/product-groups/deny", async (c) => {
    const b = await body(c);
    return c.json({ op_id: svc.deny(int(b, "product_a_id"), int(b, "product_b_id")) });
  });

  app.get("/v1/product-groups/:id", (c) => c.json(svc.getGroup(pathId(c))));

  app.patch("/v1/product-groups/:id", async (c) => {
    const id = pathId(c);
    return c.json(svc.rename(id, str(await body(c), "name")));
  });

  app.delete("/v1/product-groups/:id", (c) => c.json(svc.delete(pathId(c))));

  app.post("/v1/product-groups/:id/merge", async (c) => {
    const id = pathId(c);
    return c.json(svc.merge(id, int(await body(c), "into_group_id")));
  });

  app.post("/v1/product-groups/:id/split", async (c) => {
    const id = pathId(c);
    const b = await body(c);
    if (b.keep_together != null && typeof b.keep_together !== "boolean") throw bad("invalid JSON: keep_together must be a boolean");
    return c.json(svc.split(id, ids(b, "product_ids"), b.keep_together === true, str(b, "name")));
  });

  app.post("/v1/product-group-ops/:id/undo", (c) => c.json(svc.undo(pathId(c))));
}
