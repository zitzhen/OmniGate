import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    exclude: ["node_modules/**", "dist/**", "test/node-runtime.test.ts"],
    poolOptions: {
      workers: {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            ADMIN_KEY: "test-admin-secret",
            SECRET: "test-encryption-secret-32bytes!!",
            LOG_CONVERSATIONS: "true",
            LOG_RETENTION_ENABLED: "true",
            LOG_RETENTION_DAYS: "30",
          },
        },
      },
    },
  },
});
