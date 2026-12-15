import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(async () => {
  const migrationsPath = path.join(__dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: "./wrangler.toml",
        },
        miniflare: {
          compatibilityFlags: ["nodejs_compat"],
          bindings: {
            TEST_MIGRATIONS: migrations,
            SESSION_SECRET: "test-session-secret-0123456789abcdef",
            GITHUB_OAUTH_CLIENT_ID: "test-oauth-client-id",
            GITHUB_OAUTH_CLIENT_SECRET: "test-oauth-client-secret",
            GITHUB_APP_ID: "123456",
            GITHUB_WEBHOOK_SECRET: "test-webhook-secret-0123456789abcdef",
            MESHHQ_DEV_BYPASS_TOKEN: "test-dev-vp-token",
            DASHBOARD_ORIGIN: "http://localhost:5173",
            WORKER_ORIGIN: "http://localhost:8787",
            GITHUB_API_BASE: "https://api.github.com",
            GITHUB_OAUTH_BASE: "https://github.com",
            MESHHQ_SWARM_HALT: "false",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
