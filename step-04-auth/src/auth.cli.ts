import { createAuth } from "./auth";

/**
 * CLI-ONLY config for `npx auth generate`. Not used by the Worker.
 * No `AUTH_DB` off-Workers; pass a no-op D1 stub. Schema generation reads
 * plugins and introspects an EMPTY database; it doesn't need real data.
 */
function makeStubStatement() {
  const stmt = {
    bind: () => stmt,
    all: async () => ({ results: [], success: true, meta: {} }),
    first: async () => null,
    run: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }),
    raw: async () => [] as unknown[][],
  };
  return stmt;
}

const noopD1 = {
  prepare: () => makeStubStatement(),
  exec: async () => ({ count: 0, duration: 0 }),
  batch: async () => [] as unknown[],
  dump: async () => new ArrayBuffer(0),
  withSession: () => noopD1,
};

export const auth = createAuth({
  AUTH_DB: noopD1 as unknown as D1Database,
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "http://localhost:8787",
});
