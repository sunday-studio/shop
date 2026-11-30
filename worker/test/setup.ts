import { applyD1Migrations } from "cloudflare:test";
import { env } from "./helpers";

// The control-plane schema (worker/control) in the test D1.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS as never[]);
