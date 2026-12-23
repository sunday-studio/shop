import { afterEach, describe, expect, it, vi } from "vitest";
import { api, env, newWorld } from "./helpers";

const COLLECTOR = "https://collector.test";
type Sent = { url: string; body: any };

function collect() {
  const sent: Sent[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (!url.startsWith(COLLECTOR)) return real(input as RequestInfo, init);
    sent.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: 200 });
  });
  return sent;
}

const spans = (sent: Sent[]) => sent.filter((s) => s.url.endsWith("/v1/traces")).flatMap((s) => s.body.resourceSpans[0].scopeSpans[0].spans);

afterEach(() => {
  vi.restoreAllMocks();
  delete env.SHOP_TELEMETRY;
  delete env.OTEL_EXPORTER_OTLP_ENDPOINT;
});

describe("telemetry", () => {
  it("sends nothing unless switched on", async () => {
    const sent = collect();
    env.OTEL_EXPORTER_OTLP_ENDPOINT = COLLECTOR;
    await api(await newWorld())("GET", "/v1/receipts");
    expect(sent).toEqual([]);
  });

  it("joins the caller's trace across gateway and household, with route patterns only", async () => {
    const sent = collect();
    env.SHOP_TELEMETRY = "on";
    env.OTEL_EXPORTER_OTLP_ENDPOINT = COLLECTOR;
    const traceId = "0af7651916cd43dd8448eb211c80319c";
    const w = await newWorld();
    await api(w)("GET", "/v1/receipts/424242?q=secretword", undefined, { headers: { traceparent: `00-${traceId}-b7ad6b7169203331-01` } });
    await vi.waitFor(() => expect(spans(sent).length).toBe(2));
    const all = spans(sent);
    expect(new Set(all.map((s) => s.traceId))).toEqual(new Set([traceId]));
    const gateway = all.find((s) => s.parentSpanId === "b7ad6b7169203331");
    const household = all.find((s) => s.parentSpanId === gateway.spanId);
    expect(household.name).toBe("GET /v1/receipts/:id");
    expect(sent.some((s) => s.url.endsWith("/v1/metrics"))).toBe(true);
    expect(JSON.stringify(sent)).not.toMatch(/424242|secretword/);
    expect(JSON.stringify(sent)).not.toContain(w.householdId);
  });
});
