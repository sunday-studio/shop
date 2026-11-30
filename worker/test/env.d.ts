/// <reference types="@cloudflare/vitest-pool-workers/types" />
import type { Env } from "../src/env";

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("../src/index");
      durableNamespaces: "Household";
    }
    interface Env extends import("../src/env").Env {
      TEST_MIGRATIONS: unknown[];
    }
  }
}

