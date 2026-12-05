/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, inject } from "vitest";

interface D1Migration {
  name: string;
  queries: string[];
}

// Fresh schema per test on the REAL D1 binding (miniflare). Auth data is never
// seeded with fake tokens; tests obtain REAL OAuth tokens from the worker.
beforeEach(async () => {
  const migrations = inject("d1Migrations" as never) as D1Migration[];
  await applyD1Migrations(env.AUTH_DB, migrations);
});


