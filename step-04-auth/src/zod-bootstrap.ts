// Entry shim: force `zod` to fully evaluate BEFORE `@modelcontextprotocol/*`
// and `@better-auth/*`, fixing esbuild module-ordering `ZodLazy is not a
// constructor`. `import "zod"` alone is ignored (zod `sideEffects`); we
// reference a binding. Not a runtime/auth change.
import { z as __zodBootstrap } from "zod";
void __zodBootstrap;

import "./index";

// Re-export the real handler.
export { default } from "./index";
