// End-to-end smoke test against a running `wrangler dev` (local D1/DO/R2).
// Usage: node scripts/e2e.mjs <base-url> <receipt.jpg> <ocr.json> [expected-total-cents]
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const [base, imgPath, ocrPath, expected] = process.argv.slice(2);
const sh = (sql) => execFileSync("npx", ["wrangler", "d1", "execute", "shop-control", "--local", "--command", sql], { stdio: "pipe" });
const token = "st_" + randomBytes(16).toString("hex").slice(0, 32);
const id = randomBytes(4).toString("hex"), t = "2026-10-01T00:00:00Z";
sh(
  `INSERT INTO accounts (id, apple_sub, app_account_token, support_code, created_at) VALUES ('a${id}','s${id}','t${id}','c${id}','${t}');` +
    `INSERT INTO households (id, owner_account_id, created_at) VALUES ('h${id}','a${id}','${t}');` +
    `INSERT INTO memberships (household_id, account_id, role, joined_at) VALUES ('h${id}','a${id}','owner','${t}');` +
    `INSERT INTO devices (account_id, token_hash, name, created_at) VALUES ('a${id}','${createHash("sha256").update(token).digest("hex")}','e2e','${t}');`,
);
const call = async (method, path, body, form) => {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: "Bearer " + token, ...(body ? { "content-type": "application/json" } : {}) },
    body: form ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
};
let failed = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`); if (!ok) failed++; };

check("healthz", (await fetch(base + "/healthz")).status === 200);
check("no token => 401", (await fetch(base + "/v1/shops")).status === 401);
const shop = await call("POST", "/v1/shops", { name: "Dirk", city: "Schiedam" });
check("create shop", shop.status === 201, JSON.stringify(shop.json));

const form = new FormData();
form.set("shop_id", String(shop.json.id));
form.set("ocr", readFileSync(ocrPath, "utf8"));
form.set("image", new Blob([readFileSync(imgPath)], { type: "image/jpeg" }), "r.jpg");
const up = await call("POST", "/v1/receipts", null, form);
check("upload receipt (device OCR)", up.status === 202, JSON.stringify(up.json));
let rec;
for (let i = 0; i < 40; i++) {
  rec = (await call("GET", `/v1/receipts/${up.json.id}`)).json;
  if (rec.status && !["pending", "processing"].includes(rec.status)) break;
  await new Promise((r) => setTimeout(r, 500));
}
check("receipt processed", rec?.status === "ok" || rec?.status === "needs_review", JSON.stringify(rec).slice(0, 300));
console.log(`     status=${rec.status} total=${rec.total_cents} lines=${rec.lines?.length} reasons=${JSON.stringify(rec.review_reasons)}`);
if (expected) check("total matches", String(rec.total_cents) === expected, `got ${rec.total_cents}`);
const dup = await call("POST", "/v1/receipts", null, (() => { const f = new FormData(); f.set("image", new Blob([readFileSync(imgPath)], { type: "image/jpeg" }), "r.jpg"); return f; })());
check("duplicate upload => 409", dup.status === 409, String(dup.status));
const image = await fetch(base + `/v1/receipts/${up.json.id}/image`, { headers: { authorization: "Bearer " + token } });
check("image served from R2", image.status === 200 && (await image.arrayBuffer()).byteLength > 1000);
const conf = await call("POST", `/v1/receipts/${up.json.id}/confirm`);
check("confirm", conf.status === 200, JSON.stringify(conf.json).slice(0, 200));
const prods = await call("GET", "/v1/products");
check("auto products created", Array.isArray(prods.json) && prods.json.length > 0, `n=${prods.json?.length}`);
const item = await call("POST", "/v1/list", { text: "melk" });
check("add list item", item.status === 201, JSON.stringify(item.json));
check("list", (await call("GET", "/v1/list")).status === 200);
check("stats spend", (await call("GET", "/v1/stats/spend")).status === 200);
const q = rec.lines?.[0]?.raw_text?.split(" ")[0] ?? "a";
check("search", (await call("GET", "/v1/search?q=" + encodeURIComponent(q))).status === 200);
check("categories", (await call("GET", "/v1/categories")).json?.length > 0);
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
