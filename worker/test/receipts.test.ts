import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { api, env, newWorld, type World } from "./helpers";
import { jobConfig } from "../src/jobs";
import { detect, sameBranch } from "../src/receipts/detect";
import type { Household } from "../src/household";

// OCR input uses the Go test convention: "left|right" rows laid out as a receipt (names left, amounts right), parsed by the
// real parser port.
const png = (seed: number) => {
  const b = new Uint8Array(40);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  b[20] = seed; b[21] = seed >> 8;
  return b;
};
const ocrJson = (rows: string[], engine = "apple-vision") => {
  const lines: { text: string; conf: number; box: number[] }[] = [];
  rows.forEach((row, i) => {
    const [left, right = ""] = row.split("|");
    const y = 40 + i * 40;
    if (left) lines.push({ text: left, conf: 0.99, box: [10, y, 200, y + 25] });
    if (right) lines.push({ text: right, conf: 0.99, box: [300, y, 360, y + 25] });
  });
  return JSON.stringify({ engine, ms: 300, width: 400, height: 600, lines });
};

function form(img: Uint8Array, fields: Record<string, string> = {}) {
  const f = new FormData();
  f.set("image", new File([img], "r.png", { type: "image/png" }));
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

const stubOf = (w: World) => env.HOUSEHOLD.get(env.HOUSEHOLD.idFromName("h:" + w.householdId));
const inDO = <T>(w: World, fn: (h: Household) => T | Promise<T>) => runInDurableObject(stubOf(w), (inst) => fn(inst as Household));

/**
 * Waits until the household's job queue is idle. The alarm armed by the upload fires by itself; when a retry is
 * waiting (backoff 0 in these tests) the alarm is run by hand instead of waiting for its timer.
 */
async function drain(w: World) {
  const open = () => inDO(w, (h) => h.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','running')")!.n);
  for (let i = 0; i < 200 && (await open()) > 0; i++) {
    if (i % 5 === 4) await runDurableObjectAlarm(stubOf(w));
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function upload(w: World, img: Uint8Array, rows: string[] | null, fields: Record<string, string> = {}) {
  const call = api(w);
  const res = await call("POST", "/v1/receipts", form(img, rows ? { ocr: ocrJson(rows), ...fields } : fields));
  return res;
}

async function rcpt(w: World, seed: number, rows: string[], fields: Record<string, string> = {}): Promise<number> {
  const res = await upload(w, png(seed), rows, fields);
  expect(res.status).toBe(202);
  const id = ((await res.json()) as { id: number }).id;
  await drain(w);
  return id;
}

const get = async (w: World, id: number) => (await api(w)("GET", `/v1/receipts/${id}`)).json() as Promise<any>;
const fmt = (c: number) => `${Math.floor(c / 100)},${String(c % 100).padStart(2, "0")}`;
/** Rows of a receipt: the date row ("DD-MM-YYYY HH:MM", Amsterdam time), items summing to total, the total. */
const basket = (date: string, total: number, ...names: string[]) => {
  const per = Math.floor(total / names.length);
  return [date, ...names.map((n, i) => `${n}|${fmt(i === names.length - 1 ? total - per * (names.length - 1) : per)}`), `TOTAAL|${fmt(total)}`];
};

let fetchSpy: ReturnType<typeof vi.spyOn>;
const touched: World[] = [];
/** The DO's env object is shared between households, so every test that sets the OCR service resets it afterwards. */
async function withOcrEnv(w: World, url: string, token?: string) {
  touched.push(w);
  await inDO(w, (h) => { const e = (h as any).env; e.OCR_URL = url; e.OCR_TOKEN = token; });
}
beforeEach(() => { jobConfig.backoffMs = () => 0; });
afterEach(async () => {
  fetchSpy?.mockRestore();
  for (const w of touched.splice(0)) await inDO(w, (h) => { const e = (h as any).env; e.OCR_URL = ""; delete e.OCR_TOKEN; });
});

describe("upload and processing", () => {
  it("parses text recognised on the device without calling the OCR service", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
    const w = await newWorld();
    const res = await upload(w, png(77), ["MELK|1,29", "TOTAAL|1,29"]);
    expect(res.status).toBe(202);
    const up = (await res.json()) as { id: number; status: string };
    expect(res.headers.get("location")).toBe(`/v1/receipts/${up.id}`);
    expect(up.status).toBe("pending");
    await drain(w);
    const got = await get(w, up.id);
    expect(got.total_cents).toBe(129);
    expect(got.lines).toHaveLength(1);
    expect(got.ocr_engine).toBe("device:apple-vision");
    expect(fetchSpy).not.toHaveBeenCalled();
    // the image is stored in R2 under the household
    const key = await inDO(w, (h) => h.db.one<{ image_path: string }>("SELECT image_path FROM receipts WHERE id = ?", up.id)!.image_path);
    expect(key).toMatch(new RegExp(`^h/${w.householdId}/receipts/[0-9a-f]{2}/[0-9a-f]{64}\\.png$`));
    expect(await env.IMAGES.head(key)).not.toBeNull();
    // bad device OCR is a 400
    expect((await upload(w, png(78), null, { ocr: '{"lines":[]}' })).status).toBe(400);
    expect((await upload(w, png(79), null, { ocr: "nope" })).status).toBe(400);
  });

  it("rejects HEIC and other types (415), duplicates (409), missing image and bad fields (400), big files (413)", async () => {
    const w = await newWorld();
    const call = api(w);
    const heic = new Uint8Array(32); heic.set([0, 0, 0, 24]); heic.set(new TextEncoder().encode("ftypheic"), 4);
    const r = await call("POST", "/v1/receipts", form(heic));
    expect(r.status).toBe(415);
    expect(((await r.json()) as { detail: string }).detail).toMatch(/HEIC/);
    expect((await call("POST", "/v1/receipts", form(new TextEncoder().encode("hello world, not an image")))).status).toBe(415);

    const first = await upload(w, png(1), ["MELK|1,29", "TOTAAL|1,29"]);
    const id = ((await first.json()) as { id: number }).id;
    const dup = await upload(w, png(1), ["MELK|1,29", "TOTAAL|1,29"]);
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ title: "duplicate receipt", detail: String(id) });

    expect((await call("POST", "/v1/receipts", new FormData())).status).toBe(400);
    expect((await upload(w, png(2), null, { shop_id: "x" })).status).toBe(400);
    expect((await upload(w, png(3), null, { shop_id: "999" })).status).toBe(400);
    expect((await upload(w, png(4), null, { purchased_at: "yesterday" })).status).toBe(400);

    const big = new Uint8Array(10 * 1024 * 1024 + 1); big.set(png(9));
    expect((await call("POST", "/v1/receipts", form(big))).status).toBe(413);
  });

  it("uses the OCR service when configured, with the bearer token and multipart image", async () => {
    const w = await newWorld();
    await withOcrEnv(w, "http://ocr.test", "secret");
    let seen: { url: string; auth: string | null; image: boolean } | null = null;
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
      const body = init?.body as FormData;
      seen = { url: String(input), auth: new Headers(init?.headers).get("authorization"), image: body.get("image") instanceof Blob };
      return new Response(ocrJson(["BANANEN|2,00", "TOTAAL|2,00"], "ppocr"), { headers: { "content-type": "application/json" } });
    });
    const res = await upload(w, png(10), null);
    expect(res.status).toBe(202);
    const id = ((await res.json()) as { id: number }).id;
    await drain(w);
    expect(seen).toEqual({ url: "http://ocr.test/ocr", auth: "Bearer secret", image: true });
    const got = await get(w, id);
    expect(got.ocr_engine).toBe("ppocr");
    expect(got.total_cents).toBe(200);
  });

  it("without any OCR the receipt waits for review instead of failing", async () => {
    const w = await newWorld();
    const res = await upload(w, png(11), null);
    const id = ((await res.json()) as { id: number }).id;
    await drain(w);
    const got = await get(w, id);
    expect(got.status).toBe("needs_review");
    expect(got.review_reasons.length).toBeGreaterThan(0);
  });

  it("retries a failing OCR call, then marks the receipt failed", async () => {
    const w = await newWorld();
    await withOcrEnv(w, "http://ocr.test");
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("boom", { status: 500 }));
    const id = ((await (await upload(w, png(12), null)).json()) as { id: number }).id;
    await drain(w);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect((await get(w, id)).status).toBe("failed");
    const job = await inDO(w, (h) => h.db.one<{ status: string; attempts: number; last_error: string }>("SELECT status, attempts, last_error FROM jobs")!);
    expect(job).toMatchObject({ status: "failed", attempts: 3 });
    expect(job.last_error).toMatch(/ocr: 500/);
    // a retry that works
    fetchSpy.mockImplementation(async () => new Response(ocrJson(["MELK|1,00", "TOTAAL|1,00"], "ppocr")));
    expect((await api(w)("POST", `/v1/receipts/${id}/reocr`)).status).toBe(202);
    await drain(w);
    expect((await get(w, id)).status).toBe("needs_review"); // no date on the receipt
  });

  it("keeps an upload date over the parsed one", async () => {
    const w = await newWorld();
    const id = await rcpt(w, 20, basket("14-10-2026 11:30", 500, "MELK"), { purchased_at: "2026-09-01T10:00:00Z" });
    expect((await get(w, id)).purchased_at).toBe("2026-09-01T10:00:00Z");
    const id2 = await rcpt(w, 21, basket("14-10-2026 11:30", 500, "MELK"), { photo_taken_at: "2026-10-15T10:00:00+02:00" });
    const g = await get(w, id2);
    expect(g.purchased_at).toBe("2026-10-14T09:30:00Z");
    expect(g.photo_taken_at).toBe("2026-10-15T08:00:00Z");
  });
});

describe("receipt lifecycle", () => {
  it("lists, counts, edits, confirms, reparses and deletes", async () => {
    const w = await newWorld();
    const call = api(w);
    const id = await rcpt(w, 30, ["MELK|1,29", "KAAS|3,00", "TOTAAL|4,29"]);
    let g = await get(w, id);
    expect(g.status).toBe("needs_review"); // no date
    expect(g.review_reasons).toEqual(["no_date"]);
    expect(g.line_count).toBe(2);
    expect(g.unlinked_count).toBe(2);
    expect(g.lines[0]).toMatchObject({ raw_text: "MELK", kind: "item", line_total_cents: 129, user_edited: false });

    const list = (await (await call("GET", "/v1/receipts")).json()) as any;
    expect(list.items).toHaveLength(1);
    expect(list.items[0].lines).toBeUndefined();
    expect(list.next_cursor).toBeUndefined();
    expect(((await (await call("GET", "/v1/receipts?limit=1")).json()) as any).next_cursor).toBe(String(id));
    expect((await call("GET", "/v1/receipts?limit=0")).status).toBe(400);
    expect((await call("GET", "/v1/receipts?from=nope")).status).toBe(400);
    expect(await (await call("GET", "/v1/receipts/counts")).json()).toMatchObject({ needs_review: 1, ok: 0, total: 1, possible_duplicates: 0 });

    // header edit: the date fixes the review reasons
    const patched = await call("PATCH", `/v1/receipts/${id}`, { purchased_at: "2026-10-14T09:30:00Z" });
    expect(patched.status).toBe(200);
    g = (await patched.json()) as any;
    expect(g.status).toBe("ok");
    expect(g.purchased_at).toBe("2026-10-14T09:30:00Z");
    expect((await call("PATCH", `/v1/receipts/${id}`, { shop_id: 999 })).status).toBe(400);
    expect((await call("PATCH", `/v1/receipts/${id}`, { nope: 1 })).status).toBe(400);
    expect((await call("PATCH", "/v1/receipts/9999", { total_cents: 1 })).status).toBe(404);

    // line edits recompute the sum and review state
    const added = await call("POST", `/v1/receipts/${id}/lines`, { raw_text: "BROOD", kind: "item", line_total_cents: 250 });
    expect(added.status).toBe(201);
    const line = (await added.json()) as any;
    expect(line).toMatchObject({ raw_text: "BROOD", qty: 1, unit: "pc", user_edited: true, line_no: 3 });
    g = await get(w, id);
    expect(g.parsed_sum_cents).toBe(679);
    expect(g.review_reasons).toEqual(["total_mismatch"]);
    expect((await call("POST", `/v1/receipts/${id}/lines`, { raw_text: "x", kind: "bogus", line_total_cents: 1 })).status).toBe(400);
    const upd = await call("PATCH", `/v1/lines/${line.id}`, { raw_text: "BROOD", kind: "item", line_total_cents: 0 });
    expect(upd.status).toBe(200);
    expect((await get(w, id)).status).toBe("ok");
    expect((await call("DELETE", `/v1/lines/${line.id}`)).status).toBe(204);
    expect((await call("DELETE", `/v1/lines/${line.id}`)).status).toBe(404);

    // confirm; then a re-parse needs force
    const conf = await call("POST", `/v1/receipts/${id}/confirm`);
    expect(conf.status).toBe(200);
    expect(((await conf.json()) as any).confirmed_at).toBeTruthy();
    const noForce = await call("POST", `/v1/receipts/${id}/reparse`);
    expect(noForce.status).toBe(409);
    expect(((await noForce.json()) as any).title).toBe("receipt edited");
    const forced = await call("POST", `/v1/receipts/${id}/reparse?force=true`);
    expect(forced.status).toBe(202);
    expect(((await forced.json()) as any).status).toBe("pending");
    await drain(w);
    g = await get(w, id);
    expect(g.confirmed_at).toBeUndefined();
    expect(g.lines).toHaveLength(2);

    // image, delete
    const img = await call("GET", `/v1/receipts/${id}/image`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await img.arrayBuffer())[1]).toBe(0x50);
    const key = await inDO(w, (h) => h.db.one<{ image_path: string }>("SELECT image_path FROM receipts WHERE id = ?", id)!.image_path);
    expect((await call("DELETE", `/v1/receipts/${id}`)).status).toBe(204);
    expect((await call("GET", `/v1/receipts/${id}`)).status).toBe(404);
    expect(await env.IMAGES.head(key)).toBeNull();
    expect((await call("GET", "/v1/receipts/abc")).status).toBe(400);
  });

  it("a reparse keeps the links the user made", async () => {
    const w = await newWorld();
    const call = api(w);
    const id = await rcpt(w, 40, ["MELK|1,29", "TOTAAL|1,29"]);
    const pid = await inDO(w, (h) => h.db.insert("INSERT INTO products (name, created_via, created_at, updated_at) VALUES ('Melk', 'manual', 't', 't')"));
    const line = (await get(w, id)).lines[0];
    const linked = await call("PUT", `/v1/lines/${line.id}/product`, { product_id: pid });
    expect(linked.status).toBe(200);
    expect(await linked.json()).toMatchObject({ also_linked: 0, alias_created: false, line: { product_id: pid, matched_by: "user" } });
    expect((await call("PUT", `/v1/lines/${line.id}/product`, { product_id: 12345 })).status).toBe(400);
    expect((await call("POST", `/v1/receipts/${id}/reparse`)).status).toBe(202);
    await drain(w);
    const again = (await get(w, id)).lines[0];
    expect(again.product_id).toBe(pid);
    expect(again.product_name).toBe("Melk");
  });

  it("links by alias at scan time and teaches aliases from a shop", async () => {
    const w = await newWorld();
    const call = api(w);
    const shop = (await (await call("POST", "/v1/shops", { name: "AH" })).json()) as { id: number };
    const pid = await inDO(w, (h) => h.db.insert("INSERT INTO products (name, created_via, created_at, updated_at) VALUES ('Halfvolle melk', 'manual', 't', 't')"));
    const a = await rcpt(w, 50, ["XQZ KRUID|1,29", "TOTAAL|1,29"], { shop_id: String(shop.id) });
    const b = await rcpt(w, 51, ["XQZ KRUID|1,39", "TOTAAL|1,39"], { shop_id: String(shop.id) });
    const la = (await get(w, a)).lines[0], lb = (await get(w, b)).lines[0];
    expect(la.product_id).toBeUndefined();
    const res = (await (await call("PUT", `/v1/lines/${la.id}/product`, { product_id: pid })).json()) as any;
    expect(res).toMatchObject({ alias_created: true, also_linked: 1 });
    expect((await get(w, b)).lines[0].product_id).toBe(pid);
    expect(lb.id).not.toBe(la.id);
    // a new scan links through the alias
    const c = await rcpt(w, 52, ["XQZ KRUID|1,45", "TOTAAL|1,45"], { shop_id: String(shop.id) });
    expect((await get(w, c)).lines[0]).toMatchObject({ product_id: pid, matched_by: "alias", match_score: 1 });
  });
});

describe("possible duplicates", () => {
  const A = ["HALFVOLLE MELK", "BANANEN", "BROOD VOLKOREN", "KAASSCHIJVEN", "PASTA PENNE", "TOMATEN", "KIPFILET", "YOGHURT VOL", "APPELS", "KOFFIE"];
  const B = ["PINDAKAAS", "RIJST", "SPINAZIE", "ZALM", "CHIPS", "BIER 6PK", "WASMIDDEL", "TONIJN", "SINAASAPPELSAP", "UIEN"];

  it("flags a newer receipt with the same total, day and lines, and remembers keep both", async () => {
    const w = await newWorld();
    const call = api(w);
    const first = await rcpt(w, 60, basket("14-10-2026 11:30", 4250, ...A));
    const second = await rcpt(w, 61, basket("14-10-2026 11:31", 4250, ...A));
    const other = await rcpt(w, 62, basket("14-10-2026 11:30", 4250, ...B));
    const g = await get(w, second);
    expect(g.possible_duplicate_of).toMatchObject({ receipt_id: first, match: "total+date+lines", shared_lines: 10, item_count: 10, other_item_count: 10, total_cents: 4250 });
    expect((await get(w, first)).possible_duplicate_of).toBeUndefined();
    expect((await get(w, other)).possible_duplicate_of).toMatchObject({ receipt_id: first, match: "total+date" });
    expect(await (await call("GET", "/v1/receipts/counts")).json()).toMatchObject({ possible_duplicates: 2 });
    const list = (await (await call("GET", "/v1/receipts")).json()) as any;
    expect(list.items.find((r: any) => r.id === second).possible_duplicate_of.receipt_id).toBe(first);

    expect((await call("POST", `/v1/receipts/${second}/duplicate/keep`)).status).toBe(204);
    expect((await get(w, second)).possible_duplicate_of).toBeUndefined();
    expect(await (await call("GET", "/v1/receipts/counts")).json()).toMatchObject({ possible_duplicates: 1 });
    expect((await call("DELETE", `/v1/receipts/${second}/duplicate/keep`)).status).toBe(204);
    expect((await get(w, second)).possible_duplicate_of.receipt_id).toBe(first);
    expect((await call("POST", "/v1/receipts/9999/duplicate/keep")).status).toBe(404);
  });

  it("ignores different totals, other days and small unrelated baskets", async () => {
    const w = await newWorld();
    const base = await rcpt(w, 70, basket("14-10-2026 11:30", 4250, ...A));
    const diffTotal = await rcpt(w, 71, basket("14-10-2026 11:30", 4251, ...A));
    const diffDay = await rcpt(w, 72, basket("15-10-2026 11:30", 4250, ...A));
    const smallA = await rcpt(w, 73, basket("20-10-2026 11:30", 500, "THEE"));
    const smallB = await rcpt(w, 74, basket("20-10-2026 12:30", 500, "SNOEP"));
    for (const id of [base, diffTotal, diffDay, smallA, smallB]) expect((await get(w, id)).possible_duplicate_of).toBeUndefined();
    // The purchase day is the Amsterdam day (Go: TestDuplicateUsesLocalDay).
    const rows = basket("09-10-2026 10:00", 5000, ...A);
    const x = await rcpt(w, 76, rows), y = await rcpt(w, 77, rows), z = await rcpt(w, 78, rows);
    const set = (id: number, at: string) => inDO(w, (h) => h.db.run("UPDATE receipts SET total_cents = 5000, purchased_at = ? WHERE id = ?", at, id));
    await set(x, "2026-10-08T22:00:00Z"); // 9 Oct 00:00 local, date only
    await set(y, "2026-10-09T21:59:00Z"); // 9 Oct 23:59 local
    await set(z, "2026-10-09T22:00:00Z"); // 10 Oct 00:00 local: next day
    expect((await get(w, y)).possible_duplicate_of).toMatchObject({ receipt_id: x, match: "total+date+lines", time_matches: false });
    expect((await get(w, z)).possible_duplicate_of).toBeUndefined();
    await set(x, "2027-01-08T23:00:00Z"); // winter time (UTC+1): 9 Jan 00:00 local
    await set(y, "2027-01-09T22:30:00Z"); // 9 Jan 23:30 local
    await set(z, "2027-01-09T23:00:00Z"); // 10 Jan 00:00 local
    expect((await get(w, y)).possible_duplicate_of?.receipt_id).toBe(x);
    expect((await get(w, z)).possible_duplicate_of).toBeUndefined();
  });
});

describe("shop suggestion", () => {
  const ah = (street: string) => ["command", "Albert Heijn", `${street} Teststad`, "MELK|1,29", "TOTAAL|1,29"];

  it("suggests a new shop, accepts it for the whole branch, and remembers a rejection", async () => {
    const w = await newWorld();
    const call = api(w);
    const a = await rcpt(w, 80, ah("Hoofdstraat 12"));
    const b = await rcpt(w, 81, ah("Hoofdstraat 12"));
    const other = await rcpt(w, 82, ah("Hoofdstraat 9"));
    const s = ((await (await call("GET", `/v1/receipts/${a}/shop-suggestion`)).json()) as any).suggestion;
    expect(s).toMatchObject({ kind: "new", name: "Albert Heijn", domain: "ah.nl", branch: "Hoofdstraat 12, Teststad", waiting_receipt_ids: [b] });
    expect((await get(w, a)).shop_suggestion.key).toBe(s.key);

    const acc = await call("POST", `/v1/receipts/${a}/shop-suggestion/accept`, { name: "AH Teststad", domain: "ah.nl" });
    expect(acc.status).toBe(200);
    const res = (await acc.json()) as any;
    expect(res.shop).toMatchObject({ name: "AH Teststad", domain: "ah.nl" });
    expect(res.linked_receipt_ids.sort()).toEqual([a, b].sort());
    expect((await get(w, a)).shop_id).toBe(res.shop.id);
    expect((await get(w, b)).shop_id).toBe(res.shop.id);
    expect((await get(w, other)).shop_id).toBeUndefined();
    expect((await get(w, a)).shop_suggestion).toBeUndefined();

    const rej = await call("POST", `/v1/receipts/${other}/shop-suggestion/reject`);
    expect(rej.status).toBe(204);
    expect(((await (await call("GET", `/v1/receipts/${other}/shop-suggestion`)).json()) as any).suggestion).toBeNull();
    expect((await call("GET", "/v1/receipts/9999/shop-suggestion")).status).toBe(404);
    expect((await call("POST", `/v1/receipts/${other}/shop-suggestion/accept`, { shop_id: 9999 })).status).toBe(400);
    await call("POST", `/v1/receipts/${a}/confirm`);
    expect((await call("POST", `/v1/receipts/${a}/shop-suggestion/accept`, {})).status).toBe(409);
  });

  it("points an unassigned receipt at the existing shop of the chain", async () => {
    const w = await newWorld();
    const call = api(w);
    const shop = (await (await call("POST", "/v1/shops", { name: "Albert Heijn", chain: "Albert Heijn" })).json()) as any;
    const id = await rcpt(w, 90, ah("Hoofdstraat 12"));
    const s = ((await (await call("GET", `/v1/receipts/${id}/shop-suggestion`)).json()) as any).suggestion;
    expect(s).toMatchObject({ kind: "existing", shop_id: shop.id, key: `shop:${shop.id}` });
    const acc = (await (await call("POST", `/v1/receipts/${id}/shop-suggestion/accept`, { shop_id: shop.id })).json()) as any;
    expect(acc.linked_receipt_ids).toEqual([id]);
  });
});

describe("requantify", () => {
  it("restores quantities of unedited lines from the stored OCR, once", async () => {
    const w = await newWorld();
    const id = await rcpt(w, 95, basket("14-10-2026 11:30", 350, "COLA", "BROOD"));
    const before = (await get(w, id)).lines;
    const cola = before.find((l: any) => l.raw_text === "COLA"), brood = before.find((l: any) => l.raw_text === "BROOD");
    expect(cola.unit_price_cents).toBeGreaterThan(0);
    const n = await inDO(w, async (h) => {
      const { requantifyOnce } = await import("../src/receipts/service");
      h.db.run("UPDATE receipts SET parser_version = 0 WHERE id = ?", id);
      h.db.run("DELETE FROM settings WHERE key = 'requantify_parser_version'");
      h.db.run("UPDATE receipt_lines SET qty = 7, unit_price_cents = 1 WHERE id = ?", cola.id); // wrong, unedited
      h.db.run("UPDATE receipt_lines SET qty = 5, user_edited = 1 WHERE id = ?", brood.id); // edited: never touched
      return { first: requantifyOnce(h), second: requantifyOnce(h) };
    });
    expect(n).toEqual({ first: 1, second: 0 });
    const lines = (await get(w, id)).lines;
    expect(lines.find((l: any) => l.id === cola.id)).toMatchObject({ qty: cola.qty, unit_price_cents: cola.unit_price_cents });
    expect(lines.find((l: any) => l.id === brood.id).qty).toBe(5);
  });
});

describe("shop header detection", () => {
  it("reads chains and addresses", () => {
    const d = detect(["command", "Bakkerij De Korenaar", "Hoofdstraat 12", "1234 AB Utrecht", "Brood 2,50"]);
    expect(d).toMatchObject({ known: false, chain: "Bakkerij De Korenaar", branch: "Hoofdstraat 12, Utrecht" });
    expect(detect(["KIPFILET 1,00", "Hoofdstraat 12", "BROOD 2,00"])).toBeNull();
    expect(detect(["command", "option", "ctrl", "shift", "Jumbo", "Veilingstraat 5 Gouda"])).toMatchObject({ chain: "Jumbo", branch: "Veilingstraat 5, Gouda" });
    expect(detect(["istanbul", "SUPERMARKT", "Marktweg 37", "1234 Teststad", "01 31828", "13"])).toMatchObject({ known: false, chain: "Istanbul Supermarkt", branch: "Marktweg 37, Teststad" });
    expect(detect(["Albert Heijn", "Hoofdstraat 12Teststad", "010-5550142", "AANTAL OMSCHRIJVING PRIJS BEDRAG"])).toMatchObject({ chain: "Albert Heijn", branch: "Hoofdstraat 12, Teststad" });
    expect(detect(["Teststad", "Dorpsstraat 7", "Teststad", "1234AB", "Nederland", "0105550142", "KVK nummer: 12345678"])).toBeNull();
  });

  it("tolerates street typos in the same branch but not another chain or number", () => {
    const a = detect(["Dirk van den Broek", "Marktweg 68-70 Teststad"]);
    const b = detect(["Dirk", "Marktwag 68-70", "Teststad"]);
    const c = detect(["Albert Heijn", "Marktweg 68-70 Teststad"]);
    expect(a && b && sameBranch(a, b)).toBe(true);
    expect(a && c && sameBranch(a, c)).toBe(false);
  });
});
