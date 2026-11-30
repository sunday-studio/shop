// Port of api/internal/shopsuggest: suggests which shop a receipt belongs to from its printed header.
import type { Household } from "../household";
import type { Db } from "../db";
import { now } from "../db";
import { ApiError, notFound } from "../http";
import { fold, jaroWinkler } from "../match";
import { parse } from "../receipt";
import type { OcrResult } from "../receipt";
import { canonicalChain, detect, glueRe, sameBranch, streetRe, type Detected } from "./detect";
import { guessDomain, normaliseDomain, titleCaseWords } from "./text";
import { changes } from "./service";

export const DETECT_VERSION = 1;

export interface Suggestion {
  kind: "existing" | "new";
  shopId: number | null;
  name: string; chain: string; branch: string; domain: string;
  conf: number; evidence: string[]; waiting: number[];
  key: string; street: string; number: string; town: string;
}

export interface ShopRow {
  id: number; name: string; chain: string | null; branch: string | null; address: string | null; city: string | null;
  notes: string | null; domain: string | null; created_at: string; updated_at: string; deleted_at: string | null;
}

interface RecRow {
  id: number; shop_id: number | null; confirmed_at: string | null; raw_ocr_json: string | null;
  header_json: string | null; header_version: number | null;
}

// ---- stored header ----

function marshalHeader(d: Detected | null): [string, string, string] {
  if (!d) return ["null", "", ""];
  return [JSON.stringify({ chain: d.chain, known: d.known, branch: d.branch, key: d.key, street: d.street, number: d.number, town: d.town, evidence: d.evidence, conf: d.conf, postcode: d.hasPostcode }), fold(d.chain), d.number];
}

function unmarshalHeader(js: string | null): Detected | null {
  if (!js || js === "null") return null;
  try {
    const x = JSON.parse(js);
    return { chain: x.chain, known: !!x.known, branch: x.branch ?? "", key: x.key ?? "", street: x.street ?? "", number: x.number ?? "", evidence: x.evidence ?? [], conf: x.conf ?? 0, hasPostcode: !!x.postcode, town: x.town ?? "" };
  } catch { return null; }
}

/** Save the header detected from the receipt's OCR rows (call whenever the OCR text changes). */
export function storeHeader(db: Db, receiptId: number, rows: string[]): void {
  const [js, chain, number] = marshalHeader(detect(rows));
  db.run("UPDATE receipts SET header_json = ?, header_chain = ?, header_number = ?, header_version = ? WHERE id = ?", js, chain, number, DETECT_VERSION, receiptId);
}

function headerOf(h: Household, rec: RecRow): Detected | null {
  if (rec.header_version === DETECT_VERSION && rec.header_json !== null) return unmarshalHeader(rec.header_json);
  if (rec.raw_ocr_json === null) return null;
  let rows: string[];
  try { rows = parse(JSON.parse(rec.raw_ocr_json) as OcrResult).rows.map((r) => r.raw); } catch { return null; }
  storeHeader(h.db, rec.id, rows);
  return detect(rows);
}

const getRec = (h: Household, id: number) =>
  h.db.one<RecRow>("SELECT id, shop_id, confirmed_at, raw_ocr_json, header_json, header_version FROM receipts WHERE id = ?", id);

// ---- matching ----

function sameShopName(a: string, b: string): boolean {
  const fa = fold(a), fb = fold(b);
  if (fa === "" || fb === "") return false;
  if (fa === fb || fa.startsWith(fb + " ") || fb.startsWith(fa + " ")) return true;
  const ca = canonicalChain(a);
  if (ca) { const cb = canonicalChain(b); if (cb) return ca === cb; }
  return jaroWinkler(fa, fb) >= 0.94;
}

function sameAddress(sh: ShopRow, d: Detected): boolean {
  if (d.street === "") return false;
  for (const text of [sh.address ?? "", sh.branch ?? ""]) {
    const f = fold(text).replace(glueRe, "$1 $2");
    const m = streetRe.exec(f);
    if (m && m[2].trim().replace(/\s+/g, "") === d.number && jaroWinkler(m[1].trim(), d.street) >= 0.9) return true;
  }
  return false;
}

function findShop(shops: ShopRow[], d: Detected): ShopRow | null {
  const byChain = shops.filter((sh) => sameShopName(sh.name, d.chain) || (sh.chain !== null && sameShopName(sh.chain, d.chain)));
  if (byChain.length === 0) return null;
  if (byChain.length === 1) return byChain[0];
  for (const sh of byChain) if (sameAddress(sh, d)) return sh;
  for (const sh of byChain) if (sh.branch === null && sh.address === null) return sh;
  return null;
}

const candidates = (h: Household, d: Detected, id: number) =>
  h.db.all<{ id: number; shop_id: number | null; header_json: string | null }>(
    "SELECT id, shop_id, header_json FROM receipts WHERE confirmed_at IS NULL AND header_chain = ? AND header_number = ? AND id != ? ORDER BY id", fold(d.chain), d.number, id);

const notFoundE = () => notFound();
const invalid = (detail: string) => new ApiError(400, "invalid input", detail);

/** The suggestion for one receipt; null when there is nothing safe to say. */
export function suggest(h: Household, receiptId: number): Suggestion | null {
  const rec = getRec(h, receiptId);
  if (!rec) throw notFoundE();
  const d = headerOf(h, rec);
  if (!d || d.key === "") return null;
  if (h.db.one("SELECT 1 AS x FROM shop_suggestion_rejections WHERE branch_key = ?", d.key)) return null;
  const shops = h.db.all<ShopRow>("SELECT * FROM shops WHERE deleted_at IS NULL ORDER BY name");
  const sh = findShop(shops, d);
  if (sh && rec.shop_id !== null && sh.id === rec.shop_id) return null;
  const cluster: { id: number; d: Detected }[] = [{ id: rec.id, d }];
  const waiting: number[] = [];
  for (const o of candidates(h, d, rec.id)) {
    if (sh && o.shop_id === sh.id) continue;
    const od = unmarshalHeader(o.header_json);
    if (sameBranch(d, od)) { waiting.push(o.id); cluster.push({ id: o.id, d: od! }); }
  }
  const sug: Suggestion = { kind: "new", shopId: null, name: "", chain: "", branch: "", domain: "", conf: d.conf, evidence: d.evidence, waiting, key: "", street: "", number: "", town: "" };
  if (sh) {
    Object.assign(sug, { kind: "existing", shopId: sh.id, name: sh.name, domain: sh.domain ?? "", chain: sh.chain ?? "", branch: sh.branch ?? "", key: `shop:${sh.id}` });
    return sug;
  }
  const canon = cluster.reduce((a, m) => (m.id < a.id ? m : a));
  const cd = canon.d;
  Object.assign(sug, { kind: "new", name: cd.chain, chain: cd.chain, branch: cd.branch, street: cd.street, number: cd.number, town: cd.town, domain: guessDomain(cd.chain, cd.chain), key: "new:" + cd.key });
  return sug;
}

/** Moves the receipt (and, with applyWaiting, the other unconfirmed receipts of the branch) onto a shop. */
export function accept(h: Household, receiptId: number, shopId: number | null, nameIn: string, branchOverride: string, domainOverride: string, applyWaiting: boolean): { shop: ShopRow; moved: number[] } {
  return h.db.tx(() => {
    const rec = getRec(h, receiptId);
    if (!rec) throw notFoundE();
    if (rec.confirmed_at !== null) throw new ApiError(409, "receipt confirmed", "receipt is confirmed");
    const d = headerOf(h, rec);
    let shop: ShopRow;
    if (shopId !== null) {
      const s = h.db.one<ShopRow>("SELECT * FROM shops WHERE id = ? AND deleted_at IS NULL", shopId);
      if (!s) throw invalid(`shop ${shopId} does not exist`);
      shop = s;
    } else {
      const sug = suggest(h, receiptId);
      let name = nameIn.trim();
      if (name === "" && sug) name = sug.name;
      if (name === "") throw invalid("no suggestion for this receipt; pass shop_id or name");
      let chain: string | null = null, branch: string | null = null, address: string | null = null, city: string | null = null;
      if (d && d.known) chain = d.chain || null;
      if (sug && sug.kind === "new" && sug.branch !== "") {
        branch = sug.branch;
        address = `${titleCaseWords(sug.street)} ${sug.number}`.trim() || null;
        if (sug.town !== "") city = titleCaseWords(sug.town);
      } else if (d && d.branch !== "") {
        branch = d.branch;
        address = `${titleCaseWords(d.street)} ${d.number}`.trim() || null;
        const i = d.branch.lastIndexOf(", ");
        if (i >= 0) city = d.branch.slice(i + 2) || null;
      }
      if (branchOverride.trim() !== "") branch = branchOverride.trim();
      let domain = guessDomain(name, chain ?? "");
      if (domainOverride.trim() !== "") {
        const n = normaliseDomain(domainOverride.trim());
        if (n === null) throw invalid("domain must look like ah.nl");
        domain = n;
      }
      const t = now();
      const id = h.db.insert(
        "INSERT INTO shops (name, chain, branch, address, city, notes, domain, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        name, chain, branch, address, city, null, domain || null, t, t);
      shop = h.db.one<ShopRow>("SELECT * FROM shops WHERE id = ?", id)!;
    }
    const ids = [rec.id];
    if (applyWaiting && d) {
      for (const o of candidates(h, d, rec.id)) {
        if ((o.shop_id === null || o.shop_id !== shop.id) && sameBranch(d, unmarshalHeader(o.header_json))) ids.push(o.id);
      }
    }
    const t = now();
    const moved: number[] = [];
    for (const id of ids) {
      h.db.run("UPDATE receipts SET shop_id = ?, updated_at = ? WHERE id = ? AND confirmed_at IS NULL", shop.id, t, id);
      if (changes(h) > 0) moved.push(id);
    }
    return { shop, moved };
  });
}

/** Remembers the receipt's branch so it is not suggested again. */
export function reject(h: Household, receiptId: number): void {
  const rec = getRec(h, receiptId);
  if (!rec) throw notFoundE();
  const d = headerOf(h, rec);
  if (d && d.key !== "") h.db.run("INSERT INTO shop_suggestion_rejections (branch_key, created_at) VALUES (?, ?) ON CONFLICT (branch_key) DO NOTHING", d.key, now());
}
