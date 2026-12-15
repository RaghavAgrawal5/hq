/// <reference types="@cloudflare/workers-types" />
/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />

import type { D1Migration } from "cloudflare:test";
import type { Env as AppEnv } from "../src/types";

declare module "cloudflare:workers" {
  interface ProvidedEnv extends AppEnv {
    TEST_MIGRATIONS: D1Migration[];
  }
  interface Exports {
    default: Fetcher;
  }
}

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
    interface Exports {
      default: Fetcher;
    }
  }
}
