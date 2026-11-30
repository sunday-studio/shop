import type { Context, Hono } from "hono";
import type { Household, HEnv } from "../household";
import { ApiError, bad, body, pathId, problem } from "../http";
import {
  barcodeLookup, createProduct, deleteAlias, deleteProduct, getProduct, imageVersion, linkLine, listAliases, listProducts,
  lineOut, hEnv, MAX_UPLOAD, parseNutrition, parseProductInput, productOut, getNutrition, rememberHousehold, restoreProduct, round3, setImage,
  setNutrition, toPrefill, unmatchedLinesFor, unmatchedOut, updateProduct, withSummaries, type ProductRow, type NutritionRow,
} from "../products/service";
import {
  createFromBarcode, getBackfill, installConfirmHook, loadFromReceipt, merge, refresh, review, reviewQueue, split, startBackfill, suggestedMergeFor, undo,
  type SuggestedMerge,
} from "../products/auto";

const toSuggested = (m: SuggestedMerge | null) => {
  if (!m) return undefined;
  const out: Record<string, unknown> = { product_id: m.product_id, name: m.name, score: round3(m.score) };
  if (m.name_en) out.name_en = m.name_en;
  if (m.brand) out.brand = m.brand;
  return out;
};

/** Optional JSON body (max 64 KB), as the Go handlers that read `io.ReadAll(LimitReader)`. */
async function optionalBody<T extends Record<string, unknown>>(c: Context): Promise<Partial<T>> {
  const text = (await c.req.text()).slice(0, 1 << 16);
  if (text.trim() === "") return {};
  try {
    const v = JSON.parse(text);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v as Partial<T>;
  } catch { throw bad("invalid JSON body"); }
}

function intParam(c: Context, name: string, def: number, min: number, max: number, msg: string): number {
  const v = c.req.query(name);
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!/^-?\d+$/.test(v) || !Number.isInteger(n) || n < min || n > max) throw bad(msg);
  return n;
}

export function registerProducts(app: Hono<HEnv>, h: Household) {
  installConfirmHook();
  const hid = (c: Context) => rememberHousehold(h, (c.get("caller") as { householdId: string }).householdId);
  /** A product with its nutrition and suggested merge (Go productFull). */
  const full = (p: ProductRow, n: NutritionRow | null = getNutrition(h, p.id)) => {
    const out = productOut(h, p, n);
    const sm = toSuggested(suggestedMergeFor(h, p));
    if (sm) out.suggested_merge = sm;
    return out;
  };

  // ---- fixed paths first: they must win over /v1/products/:id ----
  app.get("/v1/products/review-queue", (c) => {
    const limit = intParam(c, "limit", 50, 0, 200, "limit must be 0-200");
    const offset = intParam(c, "offset", 0, 0, Number.MAX_SAFE_INTEGER, "offset must be >= 0");
    const res = reviewQueue(h, limit, offset, c.req.query("reason") ?? "");
    const items = res.items.map((it) => {
      const o: Record<string, unknown> = {
        product: full(it.product), reason: it.reason, source_line_count: it.sourceLineCount,
        source_lines: it.sourceLines.map((l) => ({
          line_id: l.line_id, receipt_id: l.receipt_id, raw_text: l.raw_text, shop_name: l.shop_name,
          line_total_cents: l.line_total_cents, purchased_at: l.purchased_at,
        })),
      };
      const sm = toSuggested(it.suggestedMerge);
      if (sm) o.suggested_merge = sm;
      return o;
    });
    // same_kind_total is the product-groups suggestion count; that port owns the number.
    return c.json({ total: res.total, counts: res.counts, items, same_kind_total: 0 });
  });

  app.get("/v1/products/autopopulate/backfill", (c) => c.json(getBackfill(h)));

  app.post("/v1/products/autopopulate/backfill", async (c) => {
    const b = await optionalBody<{ dry_run: boolean; skip_receipt_ids: number[] }>(c);
    const skip = Array.isArray(b.skip_receipt_ids) ? b.skip_receipt_ids.filter((n) => Number.isInteger(n)) : [];
    return c.json({ job_id: startBackfill(h, b.dry_run === true, skip) }, 202);
  });

  app.post("/v1/receipts/:id/load-products", async (c) => {
    const id = pathId(c);
    const b = await optionalBody<{ dry_run: boolean }>(c);
    hid(c);
    return c.json(loadFromReceipt(h, id, b.dry_run === true));
  });

  app.post("/v1/product-merges/:id/undo", (c) => {
    const u = undo(h, pathId(c));
    return c.json({
      kind: u.kind, product: full(u.product), into: full(u.into), lines_restored: u.linesRestored, lines_skipped: u.linesSkipped,
    });
  });

  app.post("/v1/lines/:id/split-product", async (c) => {
    const id = pathId(c);
    const b = await optionalBody<{ name: string }>(c);
    const m = split(h, id, typeof b.name === "string" ? b.name : "");
    return c.json({ merge_id: m.mergeId, kind: "split", product: full(m.product), lines_moved: m.linesMoved }, 201);
  });

  app.put("/v1/lines/:id/product", async (c) => {
    const id = pathId(c);
    const b = await body(c);
    for (const k of Object.keys(b)) if (k !== "product_id" && k !== "remember") throw bad(`invalid JSON: unknown field "${k}"`);
    const pid = b.product_id ?? null;
    if (pid !== null && typeof pid !== "number") throw bad(`invalid JSON: "product_id" must be a number`);
    if (b.remember !== undefined && b.remember !== null && typeof b.remember !== "boolean") throw bad(`invalid JSON: "remember" must be a boolean`);
    const r = linkLine(h, id, pid as number | null, b.remember == null || b.remember === true);
    return c.json({ line: lineOut(h, r.line), also_linked: r.alsoLinked, alias_created: r.aliasCreated });
  });

  app.get("/v1/barcodes/:code", async (c) => {
    const r = await barcodeLookup(h, c.req.param("code"));
    if (r.local) return c.json({ source: "local", product: productOut(h, r.local.p, r.local.n) });
    return c.json({ source: "openfoodfacts", prefill: toPrefill(r.prefill!) });
  });

  app.post("/v1/barcodes/:code/product", async (c) => {
    hid(c);
    const o = await createFromBarcode(h, c.req.param("code"));
    const out: Record<string, unknown> = {
      status: o.status, created_now: o.createdNow, product: full(o.product),
      merge_suggestion: toSuggested(o.mergeSuggestion) ?? null, // explicit null for the app
      unmatched_lines: o.unmatched.map((u) => unmatchedOut(h, u)),
    };
    if (o.offStatus) out.off_status = o.offStatus;
    return c.json(out, o.createdNow ? 201 : 200);
  });

  app.delete("/v1/aliases/:id", (c) => {
    deleteAlias(h, pathId(c));
    return c.body(null, 204);
  });

  // ---- catalogue ----
  app.get("/v1/products", (c) => {
    const limit = intParam(c, "limit", 50, 1, 200, "limit must be 1..200");
    const offset = intParam(c, "offset", 0, 0, Number.MAX_SAFE_INTEGER, "invalid offset");
    const catQ = c.req.query("category_id");
    let cat: number | null = null;
    if (catQ !== undefined && catQ !== "") {
      if (!/^-?\d+$/.test(catQ)) throw bad("invalid category_id");
      cat = Number(catQ);
    }
    const q = c.req.query("q") ?? "";
    const res = listProducts(h, q, cat, limit, offset, c.req.query("sort") ?? "");
    const out = res.map((r) => {
      const o = productOut(h, r.p);
      if (q !== "") o.score = round3(r.score);
      return o;
    });
    withSummaries(h, out);
    return c.json(out);
  });

  app.post("/v1/products", async (c) => {
    hid(c);
    const { p, n } = await createProduct(h, parseProductInput(await body(c)));
    return c.json(productOut(h, p, n), 201);
  });

  app.get("/v1/products/:id", (c) => {
    const { p, n } = getProduct(h, pathId(c));
    const out = productOut(h, p, n);
    const sm = toSuggested(suggestedMergeFor(h, p));
    if (sm) out.suggested_merge = sm;
    withSummaries(h, [out]);
    return c.json(out);
  });

  app.patch("/v1/products/:id", async (c) => {
    const id = pathId(c);
    const in_ = parseProductInput(await body(c));
    if (in_.image_url != null) throw bad("image_url is only accepted on create; use PUT /image");
    const { p, n } = updateProduct(h, id, in_);
    return c.json(productOut(h, p, n));
  });

  app.delete("/v1/products/:id", (c) => {
    deleteProduct(h, pathId(c));
    return c.body(null, 204);
  });

  app.post("/v1/products/:id/restore", (c) => {
    const { p, n } = restoreProduct(h, pathId(c));
    return c.json(full(p, n));
  });

  app.post("/v1/products/:id/review", async (c) => {
    const id = pathId(c);
    const b = await body(c);
    for (const k of Object.keys(b)) if (!["action", "category_id", "name", "into_product_id"].includes(k)) throw bad(`invalid JSON: unknown field "${k}"`);
    if (typeof b.action !== "string") throw bad(`invalid JSON: "action" must be a string`);
    const res = review(h, id, {
      action: b.action, category_id: (b.category_id as number | null | undefined) ?? null, name: (b.name as string | null | undefined) ?? null,
      into_product_id: (b.into_product_id as number | null | undefined) ?? null,
    });
    const out: Record<string, unknown> = { product: full(res.product) };
    if (res.merge) {
      out.kind = "merge"; out.merge_id = res.merge.mergeId;
      out.merged_away = res.merge.mergedAway; out.lines_moved = res.merge.linesMoved; out.aliases_moved = res.merge.aliasesMoved;
    } else if (res.discard) {
      out.kind = "discard"; out.discard_id = res.discard.mergeId; out.lines_unlinked = res.discard.linesMoved;
    }
    return c.json(out);
  });

  app.post("/v1/products/:id/merge", async (c) => {
    const id = pathId(c);
    let into = 0;
    try { const b = await body(c); into = typeof b.into_product_id === "number" ? b.into_product_id : 0; } catch { /* reported below */ }
    if (!into) throw bad("into_product_id is required");
    const m = merge(h, id, into);
    return c.json({
      merge_id: m.mergeId, kind: "merge", product: full(m.product), merged_away: m.mergedAway, lines_moved: m.linesMoved, aliases_moved: m.aliasesMoved,
    });
  });

  app.post("/v1/products/:id/refresh", async (c) => {
    hid(c);
    const r = await refresh(h, pathId(c));
    return c.json({ product: full(r.p), off_status: r.status });
  });

  app.get("/v1/products/:id/image", async (c) => {
    const { p } = getProduct(h, pathId(c));
    if (!p.image_path) {
      const r = problem(new ApiError(404, "no image"));
      r.headers.set("cache-control", "no-store"); // a negative answer must never be cached
      return r;
    }
    // Same bytes for every device and member of the household. The ETag is the picture's version: ?v=<version> (as in
    // image_url) names exactly one picture and may be cached for good; without it the client revalidates.
    const ver = imageVersion(p);
    const headers = new Headers({ etag: `"${ver}"`, vary: "Authorization" });
    headers.set("cache-control", c.req.query("v") === ver ? "private, max-age=31536000, immutable" : "private, no-cache");
    const inm = c.req.header("if-none-match");
    if (inm && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === `"${ver}"` || t.trim() === "*")) return new Response(null, { status: 304, headers });
    const obj = await hEnv(h).IMAGES.get(p.image_path);
    if (!obj) {
      const r = problem(new ApiError(404, "no image"));
      r.headers.set("cache-control", "no-store");
      return r;
    }
    headers.set("content-type", obj.httpMetadata?.contentType ?? "image/jpeg");
    headers.set("content-length", String(obj.size));
    return new Response(obj.body, { status: 200, headers });
  });

  app.put("/v1/products/:id/image", async (c) => {
    const id = pathId(c);
    hid(c);
    getProduct(h, id); // 404 before reading the upload
    let file: unknown;
    try { file = (await c.req.formData()).get("image"); } catch { throw bad("image file is required"); }
    if (!file || typeof file === "string") throw bad("image file is required");
    const blob = file as File;
    if (blob.size > MAX_UPLOAD) throw new ApiError(413, "payload too large");
    const { p, n } = await setImage(h, id, new Uint8Array(await blob.arrayBuffer()));
    return c.json(productOut(h, p, n));
  });

  app.put("/v1/products/:id/nutrition", async (c) => {
    const id = pathId(c);
    const { p, n } = setNutrition(h, id, parseNutrition(await body(c)));
    return c.json(productOut(h, p, n));
  });

  app.delete("/v1/products/:id/nutrition", (c) => {
    setNutrition(h, pathId(c), null);
    return c.body(null, 204);
  });

  app.get("/v1/products/:id/aliases", (c) => {
    return c.json(listAliases(h, pathId(c)).map((a) => {
      const o: Record<string, unknown> = { id: a.id, text: a.norm_text, product_id: a.product_id, created_at: a.created_at };
      if (a.shop_id !== null) o.shop_id = a.shop_id;
      if (a.shop_name !== null) o.shop_name = a.shop_name;
      return o;
    }));
  });

  app.get("/v1/products/:id/unmatched-lines", (c) => {
    const id = pathId(c);
    const days = intParam(c, "days", 14, 1, 365, "days must be 1..365");
    return c.json(unmatchedLinesFor(h, id, days).map((u) => unmatchedOut(h, u)));
  });

}
