import { describe, expect, it } from "vitest";
import { api, newWorld, type World } from "./helpers";

// Regression: cross-area hooks (auto-products on confirm) are module-global, so they must work for every household
// that wakes up in the same isolate, not just the first one.
const ocr = JSON.stringify({
  engine: "test", ms: 1, width: 400, height: 300,
  lines: [
    { text: "AH MELK", conf: 0.99, box: [10, 40, 200, 65] }, { text: "1,29", conf: 0.99, box: [300, 40, 360, 65] },
    { text: "AH BROOD", conf: 0.99, box: [10, 80, 200, 105] }, { text: "2,10", conf: 0.99, box: [300, 80, 360, 105] },
    { text: "TOTAAL", conf: 0.99, box: [10, 120, 200, 145] }, { text: "3,39", conf: 0.99, box: [300, 120, 360, 145] },
  ],
});

async function confirmOne(w: World, seed: number) {
  const call = api(w);
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 4, 0, 0, 0, 4, 8, 0, 0, 0, 0, seed, 0, 0, 0, 0]);
  const form = new FormData();
  form.set("ocr", ocr);
  form.set("image", new Blob([png], { type: "image/png" }), "r.png");
  const up = await call("POST", "/v1/receipts", form);
  expect(up.status).toBe(202);
  const id = ((await up.json()) as { id: number }).id;
  for (let i = 0; i < 50; i++) {
    const r = (await (await call("GET", `/v1/receipts/${id}`)).json()) as { status: string };
    if (!["pending", "processing"].includes(r.status)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  expect((await call("POST", `/v1/receipts/${id}/confirm`)).status).toBe(200);
  return (await (await call("GET", "/v1/products")).json()) as unknown[];
}

describe("cross-area wiring", () => {
  it("auto-products run on confirm for every household in the isolate", async () => {
    for (const [i, label] of ["one", "two", "three"].entries()) {
      const products = await confirmOne(await newWorld("int-" + label), i + 1);
      expect(products.length, `household ${label}`).toBeGreaterThan(0);
    }
  });
});
