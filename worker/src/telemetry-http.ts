// The Hono middleware that traces one request, in the gateway and again inside the household object.
import type { Context, Next } from "hono";
import type { TelemetryEnv } from "./telemetry";
import { withTrace } from "./telemetry";

export { traceparent } from "./telemetry";

export async function routeTrace(c: Context<any>, next: Next): Promise<void> {
  const method = c.req.method;
  await withTrace(
    c.env as TelemetryEnv,
    {
      name: method,
      attrs: { "http.request.method": method },
      parent: c.req.header("traceparent"),
      waitUntil: (p) => c.executionCtx.waitUntil(p),
    },
    async (s) => {
      await next();
      // The registered pattern (/v1/receipts/:id), never the path that was asked for.
      const route = c.req.matchedRoutes.filter((r) => r.path !== "/*").at(-1)?.path ?? "unmatched";
      s.name = `${method} ${route}`;
      s.attrs["http.route"] = route;
      s.attrs["http.response.status_code"] = c.res.status;
      if (c.res.status >= 500) s.failed = true;
    },
  );
}
