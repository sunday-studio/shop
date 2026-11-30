import { applyD1Migrations, env } from "cloudflare:test";

// The control-plane schema (worker/control) in the test D1.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS as never[]);
