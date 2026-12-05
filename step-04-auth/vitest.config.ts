import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read D1 migration SQL in Node; apply it inside the worker in test/setup.ts.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      provide: { d1Migrations: migrations },
      testTimeout: 20000,
      // Single shared D1 binding + per-test isolated storage: serialize files.
      fileParallelism: false,
    },
  };
});
