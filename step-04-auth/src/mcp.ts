// Single memoized loader for `@modelcontextprotocol/server`.
//
// Loading it lazily (dynamic `import()`, first call inside a request handler)
// keeps `@modelcontextprotocol/server` + `@modelcontextprotocol/core` OUT of
// the startup initialization path, so `zod`'s `ZodLazy` is fully assigned
// before any `z.lazy(...)` / `z.json(...)` runs (esbuild ordering fix). NOT a
// security or validation change; type-only imports stay static.
let cached: Promise<typeof import("@modelcontextprotocol/server")> | undefined;

export const getMcp = () => (cached ??= import("@modelcontextprotocol/server"));
