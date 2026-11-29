import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Migrations are read in the Node context and handed to the workers pool as a
// binding, since the test worker itself cannot touch the filesystem.
const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          SECRET: "test-secret-value-with-enough-entropy",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
