/** Open Food Facts lookups by barcode (port of api/internal/openfoodfacts). */

export class OffNotFound extends Error {
  constructor() { super("not on open food facts"); }
}

export interface OffNutrition {
  per: string;
  energy_kcal?: number; fat?: number; saturated_fat?: number; carbs?: number;
  sugars?: number; fibre?: number; protein?: number; salt?: number;
}

export interface OffProduct {
  code: string;
  name: string;
  name_en?: string;
  brand?: string;
  net_quantity?: number;
  net_unit?: string;
  image_url?: string;
  nutrition?: OffNutrition;
  category_hint?: string[];
}

/** Test seam: the fetch used for every OFF call and the API base. */
export const offHooks = {
  fetch: (input: string, init?: RequestInit): Promise<Response> => fetch(input, init),
  base: "https://world.openfoodfacts.org",
  userAgent: "Shop/1.0 (https://github.com/sunday-studio/shop)",
};

const eanRe = /^(\d{8}|\d{12,14})$/;
export const validBarcode = (s: string) => eanRe.test(s);

const NEGATIVE_TTL_MS = 24 * 3600 * 1000;
const negative = new Map<string, number>();

const FIELDS = "code,categories_tags,product_name,product_name_nl,product_name_en,brands,product_quantity,product_quantity_unit,quantity,nutriments,nutrition_data_per,image_front_url";

/** The default Go client waits 10 s; on a Worker a scan must answer fast, so callers pass their own timeout. */
export async function lookup(barcode: string, timeoutMs = 5000): Promise<OffProduct> {
  if (!validBarcode(barcode)) throw new Error(`invalid barcode "${barcode}"`);
  const t = negative.get(barcode);
  if (t !== undefined && Date.now() - t < NEGATIVE_TTL_MS) throw new OffNotFound();

  const url = `${offHooks.base}/api/v2/product/${encodeURIComponent(barcode)}.json?fields=${FIELDS}`;
  const resp = await offHooks.fetch(url, { headers: { "user-agent": offHooks.userAgent }, signal: AbortSignal.timeout(timeoutMs) });
  if (resp.status === 404) { negative.set(barcode, Date.now()); throw new OffNotFound(); }
  if (resp.status !== 200) throw new Error(`open food facts: ${resp.status}`);
  let raw: { status?: number; product?: Raw };
  try { raw = (await resp.json()) as typeof raw; } catch (e) { throw new Error(`open food facts: ${e}`); }
  if (raw.status !== 1 || !raw.product) { negative.set(barcode, Date.now()); throw new OffNotFound(); }
  const p = toProduct(raw.product, barcode);
  if (!p.name) { negative.set(barcode, Date.now()); throw new OffNotFound(); }
  return p;
}

/** Only https Open Food Facts hosts: guards image downloads against reaching arbitrary servers. */
export function allowedImageURL(u: string): boolean {
  let p: URL;
  try { p = new URL(u); } catch { return false; }
  if (p.protocol !== "https:") return false;
  return p.hostname === "openfoodfacts.org" || p.hostname.endsWith(".openfoodfacts.org");
}

export const MAX_OFF_IMAGE = 10 << 20;

export async function fetchImage(u: string, timeoutMs = 8000): Promise<Uint8Array> {
  if (!allowedImageURL(u)) throw new Error(`image url not allowed: ${u}`);
  const resp = await offHooks.fetch(u, { headers: { "user-agent": offHooks.userAgent }, signal: AbortSignal.timeout(timeoutMs) });
  if (resp.status !== 200) throw new Error(`image: ${resp.status}`);
  const buf = new Uint8Array(await resp.arrayBuffer());
  return buf.length > MAX_OFF_IMAGE ? buf.slice(0, MAX_OFF_IMAGE) : buf;
}

type Flex = number | string | null | undefined;
interface Raw {
  product_name?: string; product_name_nl?: string; product_name_en?: string; brands?: string;
  product_quantity?: Flex; product_quantity_unit?: string; quantity?: string;
  nutriments?: Record<string, Flex>; nutrition_data_per?: string; image_front_url?: string;
  categories_tags?: string[];
}

/** Numbers and numeric strings (OFF uses both); junk is ignored rather than failing the product. */
function flex(v: Flex): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : undefined;
}

export function toProduct(r: Raw, barcode: string): OffProduct {
  const p: OffProduct = { code: barcode, name: "" };
  if (r.image_front_url) p.image_url = r.image_front_url;
  if (r.categories_tags?.length) p.category_hint = r.categories_tags;
  for (const n of [r.product_name_nl, r.product_name, r.product_name_en]) {
    const t = (n ?? "").trim();
    if (t) { p.name = t; break; }
  }
  const en = (r.product_name_en ?? "").trim();
  if (en && en !== p.name) p.name_en = en;
  const b = (r.brands ?? "").split(",")[0].trim();
  if (b) p.brand = b;

  let unit = (r.product_quantity_unit ?? "").toLowerCase();
  let q = flex(r.product_quantity);
  if (q !== undefined && q > 0) {
    const text = (r.quantity ?? "").toLowerCase();
    switch (unit) {
      case "g": case "":
        unit = "g";
        if (text.includes("ml") || text.includes(" l")) unit = "ml";
        break;
      case "ml": break;
      case "kg": q *= 1000; unit = "g"; break;
      case "l": q *= 1000; unit = "ml"; break;
      case "cl": q *= 10; unit = "ml"; break;
      default: unit = "";
    }
    if (unit) { p.net_quantity = q; p.net_unit = unit; }
  }

  const get = (k: string) => flex(r.nutriments?.[k + "_100g"]);
  const n: OffNutrition = { per: p.net_unit === "ml" ? "100ml" : "100g" };
  const set = (key: keyof OffNutrition, v: number | undefined) => { if (v !== undefined) (n as unknown as Record<string, unknown>)[key] = v; };
  set("energy_kcal", get("energy-kcal")); set("fat", get("fat")); set("saturated_fat", get("saturated-fat"));
  set("carbs", get("carbohydrates")); set("sugars", get("sugars")); set("fibre", get("fiber"));
  set("protein", get("proteins")); set("salt", get("salt"));
  if (n.energy_kcal !== undefined || n.fat !== undefined || n.carbs !== undefined || n.protein !== undefined) p.nutrition = n;
  return p;
}
