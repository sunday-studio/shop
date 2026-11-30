import { describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { api, newWorld } from "./helpers";

describe("shops through the gateway and household DO", () => {
  it("rejects a missing or bad token", async () => {
    const w = await newWorld();
    const bad = await api({ ...w, token: "st_nope" })("GET", "/v1/shops");
    expect(bad.status).toBe(401);
    const none = await exports_fetch("/v1/shops");
    expect(none.status).toBe(401);
  });

  it("creates, lists, updates and deletes a shop", async () => {
    const call = api(await newWorld());
    expect(await (await call("GET", "/v1/shops")).json()).toEqual([]);
    const created = await call("POST", "/v1/shops", { name: "AH Teststad", city: "Amsterdam" });
    expect(created.status).toBe(201);
    const shop = (await created.json()) as { id: number; name: string; city: string };
    expect(shop.city).toBe("Amsterdam");
    const patched = await call("PATCH", `/v1/shops/${shop.id}`, { name: "AH Zuid" });
    expect(((await patched.json()) as { name: string }).name).toBe("AH Zuid");
    expect((await call("DELETE", `/v1/shops/${shop.id}`)).status).toBe(204);
    expect((await call("GET", `/v1/shops/${shop.id}`)).status).toBe(404);
  });

  it("keeps households apart", async () => {
    const a = api(await newWorld("a")), b = api(await newWorld("b"));
    await a("POST", "/v1/shops", { name: "Only A" });
    expect(await (await b("GET", "/v1/shops")).json()).toEqual([]);
  });
});

const exports_fetch = (p: string) => exports.default.fetch(new Request("https://shop.test" + p));
