import { DurableObject } from "cloudflare:workers";
import { Hono } from "hono";
import { Db, now } from "./db";
import type { Caller, Env } from "./env";
import { ApiError, problem } from "./http";
import { migrations } from "./generated/migrations";
import { registerAll } from "./routes";
import { installHooks } from "./integration";
import { routeTrace } from "./telemetry-http";
import { logError } from "./telemetry";

export type HEnv = { Variables: { caller: Caller } };

/** The household's Durable Object: its SQLite database plus every household-scoped route. */
export class Household extends DurableObject<Env> {
  readonly db: Db;
  private app: Hono<HEnv>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new Db(ctx.storage.sql, ctx.storage);
    ctx.blockConcurrencyWhile(async () => this.migrate());
    this.app = new Hono<HEnv>();
    this.app.onError((err) => {
      if (err instanceof ApiError) return problem(err);
      console.error("household error", err);
      logError("household error");
      return problem(new ApiError(500, "internal error"));
    });
    this.app.notFound(() => problem(new ApiError(404, "not found")));
    this.app.use("*", routeTrace);
    this.app.use("*", async (c, next) => {
      c.set("caller", callerFrom(c.req.raw));
      await next();
    });
    installHooks();
    registerAll(this.app, this);
  }

  /** Apply pending schema migrations (the Go goose files, see scripts/sync-migrations.mjs). */
  private migrate() {
    this.db.run(
      "CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    const done = new Set(this.db.all<{ version: number }>("SELECT version FROM _migrations").map((r) => r.version));
    for (const m of migrations) {
      if (done.has(m.version)) continue;
      this.db.tx(() => {
        if (/\S/.test(m.sql.replace(/^\s*--.*$/gm, ""))) { try { this.ctx.storage.sql.exec(m.sql); } catch (e) { throw new Error(`migration ${m.name}: ${e}`); } }
        this.db.run("INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)", m.version, m.name, now());
      });
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/__internal/wipe") return this.wipe(request.headers.get("x-shop-household") ?? "");
    return this.app.fetch(request, this.env, this.ctx as unknown as ExecutionContext);
  }

  /** Erase this household: every R2 object under its prefix, then the SQLite database. Called only by the gateway. */
  private async wipe(householdId: string): Promise<Response> {
    if (!householdId) return new Response(null, { status: 400 });
    const prefix = `h/${householdId}/`;
    let cursor: string | undefined;
    do {
      const page = await this.env.IMAGES.list({ prefix, cursor, limit: 1000 });
      if (page.objects.length) await this.env.IMAGES.delete(page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    return new Response(null, { status: 204 });
  }

  async alarm() {
    // Background jobs (receipt processing) are drained here; see routes/jobs.ts.
    const { runJobs } = await import("./jobs");
    await runJobs(this);
  }
}

/** Internal headers set by the gateway. The gateway strips any client-supplied copies first. */
export const CALLER_HEADERS = ["x-shop-household", "x-shop-account", "x-shop-device", "x-shop-device-name", "x-shop-device-kind"];

export function callerFrom(req: Request): Caller {
  const h = req.headers;
  return {
    householdId: h.get("x-shop-household") ?? "",
    accountId: h.get("x-shop-account") ?? "",
    deviceId: Number(h.get("x-shop-device") ?? 0),
    deviceName: h.get("x-shop-device-name") ?? "",
    deviceKind: h.get("x-shop-device-kind") ?? "device",
  };
}
