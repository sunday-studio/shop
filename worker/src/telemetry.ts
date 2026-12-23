// OpenTelemetry for the Worker: traces, metrics and logs sent as OTLP/HTTP JSON.
//
// Same switches and rules as the Go server (docs/operations.md, "Telemetry"): off unless SHOP_TELEMETRY=on
// and an endpoint is set. Only the attribute keys below exist, and nothing from a request body, URL, header or
// error message is ever attached: routes are the registered patterns, log messages are fixed strings.
//
// Note: Workers only advance the clock on I/O, so durations measure waiting, not CPU time.
import { AsyncLocalStorage } from "node:async_hooks";

export interface TelemetryEnv {
  SHOP_TELEMETRY?: string;
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  /** `key=value,key=value`, values percent-encoded. A secret: `wrangler secret put`. */
  OTEL_EXPORTER_OTLP_HEADERS?: string;
  /** Share of new traces recorded (default 0.1). An incoming traceparent decides for itself. */
  SHOP_TELEMETRY_SAMPLE?: string;
  SHOP_TELEMETRY_LOGS?: string;
}

export type Attrs = Partial<Record<
  | "http.request.method" | "http.route" | "http.response.status_code"
  | "shop.peer" | "shop.outcome" | "shop.job.kind" | "shop.job.attempt" | "error.type",
  string | number
>>;

export interface Span {
  attrs: Attrs;
  name: string;
  failed: boolean;
}

interface Recorded extends Span {
  id: string;
  parentId?: string;
  kind: number;
  start: number;
  end: number;
}

interface Trace {
  env: TelemetryEnv;
  traceId: string;
  sampled: boolean;
  spans: Recorded[];
  logs: { time: number; severity: number; body: string; spanId: string }[];
}

const current = new AsyncLocalStorage<{ trace: Trace; spanId: string }>();

export const KIND = { internal: 1, server: 2, client: 3 } as const;

export const enabled = (env: TelemetryEnv) => env.SHOP_TELEMETRY?.trim().toLowerCase() === "on" && !!env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();

const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

function parseParent(header: string | null | undefined) {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(header ?? "");
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return null;
  return { traceId: m[1]!, spanId: m[2]!, sampled: (parseInt(m[3]!, 16) & 1) === 1 };
}

/** The header that continues the current trace in another service, or null outside a trace. */
export function traceparent(): string | null {
  const c = current.getStore();
  return c ? `00-${c.trace.traceId}-${c.spanId}-${c.trace.sampled ? "01" : "00"}` : null;
}

async function record<T>(trace: Trace, parentId: string | undefined, kind: number, name: string, attrs: Attrs, fn: (s: Span) => Promise<T>): Promise<T> {
  const span: Recorded = { id: hex(8), parentId, kind, name, attrs, failed: false, start: Date.now(), end: 0 };
  try {
    return await current.run({ trace, spanId: span.id }, () => fn(span));
  } catch (e) {
    span.failed = true;
    span.attrs["error.type"] = e instanceof Error ? e.name : "unknown";
    throw e;
  } finally {
    span.end = Date.now();
    trace.spans.push(span);
  }
}

/** A child span of the current one. Runs `fn` untouched when there is no trace. */
export function span<T>(name: string, attrs: Attrs, fn: (s: Span) => Promise<T>, kind: number = KIND.internal): Promise<T> {
  const c = current.getStore();
  if (!c) return fn({ name, attrs, failed: false });
  return record(c.trace, c.spanId, kind, name, attrs, fn);
}

/** An error log tied to the current span. `body` must be a fixed string. */
export function logError(body: string): void {
  const c = current.getStore();
  if (c) c.trace.logs.push({ time: Date.now(), severity: 17, body, spanId: c.spanId });
}

/** A root span (one request or one job); everything is exported after it through `waitUntil`. */
export async function withTrace<T>(
  env: TelemetryEnv,
  opts: { name: string; attrs?: Attrs; parent?: string | null; kind?: number; waitUntil: (p: Promise<unknown>) => void },
  fn: (s: Span) => Promise<T>,
): Promise<T> {
  const attrs = { ...opts.attrs };
  if (!enabled(env)) return fn({ name: opts.name, attrs, failed: false });
  const parent = parseParent(opts.parent);
  const ratio = Number(env.SHOP_TELEMETRY_SAMPLE?.trim() || 0.1);
  const trace: Trace = { env, traceId: parent?.traceId ?? hex(16), sampled: parent ? parent.sampled : Math.random() < ratio, spans: [], logs: [] };
  let root: Span | undefined;
  try {
    return await record(trace, parent?.spanId, opts.kind ?? KIND.server, opts.name, attrs, (s) => fn((root = s)));
  } finally {
    opts.waitUntil(flush(trace, root!));
  }
}

const value = (v: string | number) => (typeof v === "number" ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : { stringValue: v });
const keyValues = (a: Attrs) => Object.entries(a).map(([key, v]) => ({ key, value: value(v as string | number) }));
const nanos = (ms: number) => String(BigInt(ms) * 1_000_000n);

const resource = { attributes: [{ key: "service.name", value: { stringValue: "shop-worker" } }] };
const scope = { name: "shop.worker" };
const BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

async function post(env: TelemetryEnv, signal: "traces" | "metrics" | "logs", body: unknown): Promise<void> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const pair of (env.OTEL_EXPORTER_OTLP_HEADERS ?? "").split(",")) {
    const i = pair.indexOf("=");
    if (i > 0) headers[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
  }
  const resp = await fetch(`${env.OTEL_EXPORTER_OTLP_ENDPOINT!.trim().replace(/\/+$/, "")}/v1/${signal}`, {
    method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  await resp.body?.cancel();
  if (!resp.ok) console.warn("telemetry export refused", signal, resp.status);
}

/** Traces only when sampled; the duration metric and logs always, as in the Go server. */
async function flush(trace: Trace, root: Span): Promise<void> {
  const { env } = trace;
  const top = root as Recorded;
  const sends: Promise<void>[] = [];
  if (trace.sampled) {
    sends.push(post(env, "traces", {
      resourceSpans: [{ resource, scopeSpans: [{ scope, spans: trace.spans.map((s) => ({
        traceId: trace.traceId, spanId: s.id, parentSpanId: s.parentId, name: s.name, kind: s.kind,
        startTimeUnixNano: nanos(s.start), endTimeUnixNano: nanos(s.end), attributes: keyValues(s.attrs),
        status: s.failed ? { code: 2 } : {},
      })) }] }],
    }));
  }
  const seconds = (top.end - top.start) / 1000;
  const bucket = BOUNDS.findIndex((b) => seconds <= b);
  const counts = new Array(BOUNDS.length + 1).fill("0");
  counts[bucket < 0 ? BOUNDS.length : bucket] = "1";
  sends.push(post(env, "metrics", {
    resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: [{
      name: top.kind === KIND.server ? "http.server.request.duration" : "shop.job.duration", unit: "s",
      histogram: { aggregationTemporality: 1, dataPoints: [{
        startTimeUnixNano: nanos(top.start), timeUnixNano: nanos(top.end), count: "1", sum: seconds,
        explicitBounds: BOUNDS, bucketCounts: counts, attributes: keyValues(top.attrs),
      }] },
    }] }] }],
  }));
  if (env.SHOP_TELEMETRY_LOGS?.trim().toLowerCase() === "on" && trace.logs.length) {
    sends.push(post(env, "logs", {
      resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: trace.logs.map((l) => ({
        timeUnixNano: nanos(l.time), severityNumber: l.severity, severityText: "ERROR", body: { stringValue: l.body },
        traceId: trace.traceId, spanId: l.spanId,
      })) }] }],
    }));
  }
  // Telemetry must never break or slow a request.
  for (const r of await Promise.allSettled(sends)) if (r.status === "rejected") console.warn("telemetry export failed");
}
