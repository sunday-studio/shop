import type { Hono } from "hono";
import type { Env } from "../env";

/** Routes that need no household: auth, server info, invites. Filled in by the auth port. */
export function registerPublic(app: Hono<{ Bindings: Env }>) {
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.get("/version", (c) => c.json({ version: "worker-dev" }));
}
