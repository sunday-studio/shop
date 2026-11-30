import { runInDurableObject } from "cloudflare:test";
import { env } from "./helpers";
import type { World } from "./helpers";
import type { Household } from "../src/household";
import { normalise } from "../src/match";
import { offHooks } from "../src/products/off";
import { runOne } from "../src/jobs";

/** Run code inside the household's Durable Object (direct SQL, the way Go tests use e.conn). */
export function inHousehold<T>(w: World, fn: (h: Household) => T | Promise<T>): Promise<T> {
  const stub = env.HOUSEHOLD.get(env.HOUSEHOLD.idFromName("h:" + w.householdId));
  return runInDurableObject(stub, (inst) => fn(inst as unknown as Household));
}

export interface SeedLine { text: string; cents: number; kind?: string }
let sha = 0;

/** A read receipt with item lines, as the receipts pipeline would leave it. */
export async function seedReceipt(
  w: World, shopId: number | null, lines: SeedLine[],
  o: { status?: string; confirmed?: boolean; at?: string } = {},
): Promise<{ id: number; lineIds: number[] }> {
  return inHousehold(w, (h) => {
    const at = o.at ?? "2026-10-01T10:00:00Z";
    const id = h.db.insert(
      `INSERT INTO receipts (shop_id, purchased_at, status, image_path, image_sha256, confirmed_at, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, ?, ?, ?)`,
      shopId, at, o.status ?? "ok", "sha" + ++sha, o.confirmed ? at : null, at, at);
    const lineIds = lines.map((l, i) => h.db.insert(
      `INSERT INTO receipt_lines (receipt_id, line_no, raw_text, norm_text, kind, qty, unit, line_total_cents, user_edited) VALUES (?, ?, ?, ?, ?, 1, 'pc', ?, 0)`,
      id, i + 1, l.text, normalise(l.text), l.kind ?? (/^(totaal|subtotaal)/i.test(l.text) ? "other" : "item"), l.cents));
    return { id, lineIds };
  });
}

export const count = (w: World, sql: string) => inHousehold(w, (h) => h.db.one<{ n: number }>(sql)!.n);

/** Run the queued jobs now (what the household alarm does); `force` also runs jobs waiting on a retry delay. */
export function drain(w: World, { force = false }: { force?: boolean } = {}) {
  return inHousehold(w, async (h) => {
    for (let round = 0; round < 50; round++) {
      if (force) h.db.run("UPDATE jobs SET run_after = ? WHERE status = 'queued'", "2000-01-01T00:00:00Z");
      while (await runOne(h)) { /* until none is ready */ }
      // the household alarm may be running a job at the same moment: wait for it
      const t = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      const pending = h.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running' OR (status = 'queued' AND run_after <= ?)", t)!.n;
      if (pending === 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
  });
}

// Smallest valid PNG (1x1), plus a tail that makes each seed a different picture.
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
export function pngBytes(seed = 0): Uint8Array {
  const out = new Uint8Array(PNG.length + 1);
  out.set(PNG);
  out[PNG.length] = seed;
  return out;
}
export function imageForm(seed: number): FormData {
  const f = new FormData();
  f.set("image", new File([pngBytes(seed)], "p.png", { type: "image/png" }));
  return f;
}

/** A fake Open Food Facts: knows 8710400000017 (semi-skimmed milk) and 8710400000024; 8710400000099 is "down". */
export function fakeOff() {
  const real = offHooks.fetch;
  const calls: string[] = [];
  offHooks.fetch = async (url: string) => {
    calls.push(url);
    const u = new URL(url);
    if (u.hostname === "images.openfoodfacts.org") return new Response(pngBytes(7), { headers: { "content-type": "image/png" } });
    const code = u.pathname.split("/").pop()!.replace(".json", "");
    if (code === "8710400000099") throw new Error("network down");
    if (code === "8710400000017") {
      return Response.json({
        status: 1,
        product: {
          product_name: "Halfvolle melk", brands: "AH, Albert Heijn", product_quantity: "1500", product_quantity_unit: "ml",
          categories_tags: ["en:dairies", "en:milks"], image_front_url: "https://images.openfoodfacts.org/x.jpg",
          nutriments: { "energy-kcal_100g": 46, proteins_100g: 3.5 },
        },
      });
    }
    return Response.json({ status: 0 });
  };
  return { calls, restore: () => { offHooks.fetch = real; } };
}

export async function json<T = Record<string, any>>(r: Response): Promise<T> { return (await r.json()) as T; }
