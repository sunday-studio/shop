import type { Hono } from "hono";
import type { Household, HEnv } from "../household";
import { bad, body } from "../http";
import { forget, glossaryFor, preview, teach, terms, todo, type TermInput, type TermOut } from "../glossary/english";
import { resultOk, resultStatus } from "../glossary/translate";

/** Same JSON as the Go `toTerm`: english omitted when empty. */
function toTerm(t: TermOut) {
  const out: Record<string, unknown> = { dutch: t.dutch, keep_as_is: t.keepAsIs, products_count: t.productsCount, updated_at: t.updatedAt };
  if (t.english !== "") out.english = t.english;
  return out;
}

function termInput(b: Record<string, unknown>): TermInput {
  if (b.english != null && typeof b.english !== "string") throw bad("invalid JSON: english must be a string");
  if (b.keep_as_is != null && typeof b.keep_as_is !== "boolean") throw bad("invalid JSON: keep_as_is must be a boolean");
  return { english: (b.english as string | undefined) ?? "", keepAsIs: (b.keep_as_is as boolean | undefined) ?? false };
}

function intParam(v: string | undefined, name: string, def: number, lo: number, hi: number): number {
  if (v === undefined || v === "") return def;
  const n = /^[+-]?\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < lo || n > hi) throw bad(`${name} must be ${lo}..${hi}`);
  return n;
}

export function registerGlossary(app: Hono<HEnv>, h: Household) {
  app.get("/v1/glossary", (c) => c.json(terms(h.db).map(toTerm)));

  app.post("/v1/glossary/preview", async (c) => {
    const b = await body(c);
    if (b.dutch != null && typeof b.dutch !== "string") throw bad("invalid JSON: dutch must be a string");
    let n = 3;
    if (b.examples != null) {
      if (typeof b.examples !== "number" || !Number.isInteger(b.examples)) throw bad("invalid JSON: examples must be an integer");
      n = Math.max(0, Math.min(b.examples, 20));
    }
    const r = preview(h.db, (b.dutch as string | undefined) ?? "", termInput(b), n);
    return c.json({ products_affected: r.affected, examples: r.examples });
  });

  app.put("/v1/glossary/:dutch", async (c) => {
    const r = teach(h.db, c.req.param("dutch"), termInput(await body(c)));
    const previous = r.previous
      ? { keep_as_is: r.previous.keepAsIs, ...(r.previous.english !== "" ? { english: r.previous.english } : {}) }
      : null;
    return c.json({ term: toTerm(r.term), previous, products_updated: r.updated });
  });

  app.delete("/v1/glossary/:dutch", (c) => c.json({ products_updated: forget(h.db, c.req.param("dutch")) }));

  app.get("/v1/translations/todo", (c) => {
    const limit = intParam(c.req.query("limit"), "limit", 50, 1, 500);
    const t = todo(h.db, limit);
    return c.json({
      totals: { words_left: t.wordsLeft, products_left: t.productsLeft },
      words: t.words,
      products: t.products.map((p) => {
        const o: Record<string, unknown> = { id: p.id, name: p.name, name_en_status: p.status.status, name_en_unknown: p.status.unknown };
        if (p.name_en != null) o.name_en = p.name_en;
        if (p.shop_name != null) o.shop_name = p.shop_name;
        if (p.shop_chain != null) o.shop_chain = p.shop_chain;
        return o;
      }),
    });
  });

  app.get("/v1/translate", (c) => {
    const text = c.req.query("text") ?? "";
    if (text === "") throw bad("text is required");
    const res = glossaryFor(h.db).translate(text);
    const out: Record<string, unknown> = { status: resultStatus(res) };
    if (resultOk(res)) { out.english = res.text; out.unknown = res.unknown; } else out.unknown = res.unknownInput;
    return c.json(out);
  });
}
