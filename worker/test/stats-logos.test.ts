import { afterEach, describe, expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { api, env, newWorld, type World } from "./helpers";
import { DomainError, guessDomain, normaliseDomain } from "../src/logos";
import type { Household } from "../src/household";

const stub = (w: World) => env.HOUSEHOLD.get(env.HOUSEHOLD.idFromName("h:" + w.householdId));
/** Configure logo.dev inside the household DO (the token is a secret in production). */
const configure = (w: World, token: string | undefined) =>
  runInDurableObject(stub(w), (h: Household) => { (h["env"] as unknown as Record<string, unknown>).LOGO_DEV_TOKEN = token; });

afterEach(() => vi.restoreAllMocks());

describe("domains", () => {
  it("normalises and guesses", () => {
    for (const [i, want] of Object.entries({ "ah.nl": "ah.nl", "AH.NL": "ah.nl", "https://www.ah.nl/": "ah.nl", "www.jumbo.com": "jumbo.com", "": "" }))
      expect(normaliseDomain(i)).toBe(want);
    for (const bad of ["localhost", "169.254.169.254", "ah", "a b.nl", "../etc/passwd"])
      expect(() => normaliseDomain(bad), bad).toThrow(DomainError);
    const cases: [string, string, string][] = [
      ["Albert Heijn Zuid", "", "ah.nl"], ["Lidl", "", "lidl.nl"], ["Buurtsuper", "Jumbo", "jumbo.com"],
      ["AH to go Centraal", "", "ah.nl"], ["Toko Dun Yong", "", ""], ["Plusminus", "", ""],
    ];
    for (const [name, chain, want] of cases) expect(guessDomain(name, chain), name).toBe(want);
  });
});

describe("shop logos", () => {
  it("guesses, cleans and clears domains and exposes logo_url", async () => {
    const call = api(await newWorld());
    const mk = async (body: unknown) => (await (await call("POST", "/v1/shops", body)).json()) as any;
    const ah = await mk({ name: "Albert Heijn Zuid" });
    expect([ah.domain, ah.logo_url]).toEqual(["ah.nl", `/v1/shops/${ah.id}/logo`]);
    const toko = await mk({ name: "Toko Dun Yong" });
    expect(toko.domain).toBeUndefined();
    expect(toko.logo_url).toBeUndefined();
    expect((await call("GET", `/v1/shops/${toko.id}/logo`)).status).toBe(404);
    const patch = async (b: unknown) => (await (await call("PATCH", `/v1/shops/${toko.id}`, b)).json()) as any;
    expect((await patch({ name: "Toko Dun Yong", domain: "https://www.dunyong.nl/" })).domain).toBe("dunyong.nl");
    expect((await patch({ name: "Dun Yong" })).domain).toBe("dunyong.nl"); // renaming keeps it
    const cleared = await patch({ name: "Dun Yong", domain: "" });
    expect([cleared.domain, cleared.logo_url]).toEqual([undefined, undefined]);
    expect((await call("POST", "/v1/shops", { name: "X", domain: "not a domain" })).status).toBe(400);
  });

  it("fetches from logo.dev once, caches in R2 and remembers misses", async () => {
    const w = await newWorld(), call = api(w);
    await configure(w, "pk_test");
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = new URL(typeof input === "string" ? input : (input as Request).url);
      urls.push(u.href);
      if (u.searchParams.get("token") !== "pk_test") return new Response("bad token", { status: 401 });
      if (u.pathname === "/nologo.nl") return new Response("nope", { status: 404 });
      return new Response("PNG:" + u.pathname.slice(1), { headers: { "content-type": "image/png" } });
    });
    const ah = (await (await call("POST", "/v1/shops", { name: "Albert Heijn Zuid" })).json()) as any;
    for (let i = 0; i < 2; i++) {
      const r = await call("GET", ah.logo_url);
      expect([r.status, r.headers.get("content-type"), r.headers.get("cache-control"), new TextDecoder().decode(await r.arrayBuffer())])
        .toEqual([200, "image/png", "private, max-age=604800", "PNG:ah.nl"]);
    }
    expect(urls.length).toBe(1);
    expect(await env.IMAGES.head(`h/${w.householdId}/logos/ah.nl`)).not.toBeNull();

    const none = (await (await call("POST", "/v1/shops", { name: "Y", domain: "nologo.nl" })).json()) as any;
    for (let i = 0; i < 2; i++) {
      const r = await call("GET", none.logo_url);
      expect(r.status).toBe(404);
      expect(((await r.json()) as { title: string }).title).toBe("no logo");
    }
    expect(urls.length).toBe(2); // the miss was remembered
    expect((await call("GET", "/v1/shops/999/logo")).status).toBe(404);
  });

  it("is disabled without a token and reports a failing logo.dev as 502", async () => {
    const w = await newWorld(), call = api(w);
    await configure(w, undefined); // the DO env is shared by every test in this file
    const ah = (await (await call("POST", "/v1/shops", { name: "Lidl" })).json()) as any;
    expect((await call("GET", ah.logo_url)).status).toBe(404); // no LOGO_DEV_TOKEN
    await configure(w, "pk_secret");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("connect failed for token=pk_secret"));
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await call("GET", ah.logo_url)).status).toBe(502);
    expect(String(log.mock.calls[0])).not.toContain("pk_secret");
  });
});
