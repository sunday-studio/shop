import type { Hono } from "hono";
import type { Household, HEnv } from "../household";

/** TODO(port): see docs/CLOUDFLARE.md. Go reference: api/internal/httpapi. */
export function registerServerInfo(_app: Hono<HEnv>, _h: Household) {}
