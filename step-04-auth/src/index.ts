import { z as __zodBootstrap } from "zod";
void __zodBootstrap; // force `zod` fully evaluated first; fixes esbuild ordering `ZodLazy`. (`import "zod"` is ignored: zod `sideEffects`.)
import { env } from "cloudflare:workers";
import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { getMcp } from "./mcp";
import { registerTools } from "./tools";
import { registerResources } from "./resources";
import { registerPrompts } from "./prompts";
import type { AuthEnv } from "./auth";
import { signInPage, consentPage } from "./pages";
import {
  identityFromAuthInfo,
  orgIdFromClaims,
  lookupMembership,
  toAuthInfo,
  type McpIdentity,
  type VerifiedClaims,
} from "./identity";

const SERVER_NAME = "learn-mcp-step-04-auth";
const SERVER_VERSION = "0.1.0";

async function createServer(notesKv: KVNamespace, notify: ServerNotifier, identity: McpIdentity | null): Promise<McpServer> {
  const { McpServer } = await getMcp();
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // `identity` (userId, orgId, current role, scopes, clientId) is resolved per
  // request from the VERIFIED OAuth token + D1 membership re-check, and passed
  // to every tool/resource/prompt handler. Never from tool input.
  registerTools(server, notesKv, notify, identity, env.AUTH_DB);
  await registerResources(server, notesKv, identity);
  registerPrompts(server, identity);

  return server;
}

// MCP transport from `@modelcontextprotocol/server` (v2, stateless, 2026-07-28).
// `@modelcontextprotocol/server` is dynamically imported via `getMcp()` inside
// the request handler, NOT statically at startup, so `zod` `ZodLazy` is fully
// assigned before `@modelcontextprotocol/*` module code runs. NOT a security
// change. Fresh server per request; `ctx.authInfo` passed to `fetch`.
async function createMcpHandlerPerRequest() {
  const { createMcpHandler } = await getMcp();
  let mcpHandler: ReturnType<typeof createMcpHandler>;
  mcpHandler = createMcpHandler(
    async (ctx) => createServer(env.NOTES, mcpHandler.notify, identityFromAuthInfo(ctx.authInfo)),
    { legacy: "reject" },
  );
  return mcpHandler;
}

// CORS for OAuth discovery + Better Auth's browser endpoints + `/mcp`.
//
// SECURITY (review): do NOT blanket `*`. `/mcp` carries only a Bearer token
// (no cookies) and MCP hosts are non-browser servers, so `*` there is fine.
// RFC9728/8414 discovery under `/.well-known/*` is public + non-sensitive, `*`.
// Better Auth's `/api/auth/*` uses COOKIE sessions + CSRF (`trustedOrigins`);
// restrict `Access-Control-Allow-Origin` to the single trusted origin, `Vary:
// Origin`, and NEVER `Access-Control-Allow-Credentials` (cookies aren't read
// cross-origin; Better Auth separately rejects untrusted `Origin` on POST).
const CORS_BASE: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
  "Access-Control-Max-Age": "600",
};

const AUTH_PREFIXES = ["/api/auth", "/.well-known/"];

/** Single trusted origin for cookie endpoints = configured BETTER_AUTH_URL. */
function trustedOrigin(workerEnv: Env): string {
  const e = workerEnv as unknown as Partial<AuthEnv>;
  const u = e.BETTER_AUTH_URL?.trim() || "http://localhost:8787";
  return u.replace(/\/+$/, "");
}

function corsFor(pathname: string, workerEnv: Env): Record<string, string> {
  if (pathname.startsWith("/api/auth")) {
    // cookie endpoints: restricted origin, not `*`
    return { ...CORS_BASE, "Access-Control-Allow-Origin": trustedOrigin(workerEnv), "Vary": "Origin" };
  }
  // `/mcp` (Bearer, no cookies) + public discovery: `*`
  return { ...CORS_BASE, "Access-Control-Allow-Origin": "*" };
}

function withCors(res: Response, headers: Record<string, string>): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}

function jsonRpcError(status: number, message: string, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }), {
    status,
    headers: { "content-type": "application/json", ...(extraHeaders ?? {}) },
  });
}

function authEnvFrom(workerEnv: Env): AuthEnv {
  const e = workerEnv as unknown as Env & Partial<AuthEnv>;
  return {
    AUTH_DB: e.AUTH_DB,
    BETTER_AUTH_SECRET: e.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: e.BETTER_AUTH_URL,
  };
}

export default {
  async fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // CORS preflight.
    if (request.method === "OPTIONS" && (url.pathname === "/mcp" || AUTH_PREFIXES.some((p) => url.pathname.startsWith(p)))) {
      return new Response(null, { status: 204, headers: corsFor(url.pathname, workerEnv) });
    }

    // Minimal required login + consent pages (Better Auth `mcp()` points here).
    if (url.pathname === "/sign-in") return signInPage();
    if (url.pathname === "/consent") return consentPage();

    // Better Auth: /api/auth/* + RFC 8414 / RFC 9728 discovery at /.well-known/*.
    if (AUTH_PREFIXES.some((p) => url.pathname.startsWith(p))) {
      const { createAuth } = await import("./auth");
      const auth = createAuth(authEnvFrom(workerEnv));
      return withCors(await auth.handler(request), corsFor(url.pathname, workerEnv));
    }

    // === MCP endpoint: REQUIRE a valid OAuth access token ====================
    if (url.pathname === "/mcp") {
      const authEnv = authEnvFrom(workerEnv);
      const { createAuth, mcpResource } = await import("./auth");
      const { requireMcpAuth } = await import("@better-auth/mcp");

      const auth = createAuth(authEnv);
      const resource = mcpResource(authEnv);

      // `requireMcpAuth` verifies bearer JWT (signature + issuer + audience +
      // expiry + scope) against Better Auth JWKS. Missing/invalid => JSON-RPC
      // 401 + RFC 9728 `WWW-Authenticate`; insufficient scope => 403. It hands
      // us VERIFIED claims; we never trust unverified input.
      const protectedMcp = requireMcpAuth(
        auth,
        async (req, claims) => {
          const verified = claims as VerifiedClaims;
          const userId = (verified.sub ?? "").toString();

          // company chosen at connect time, from the VERIFIED token (never a tool arg)
          const orgId = orgIdFromClaims(verified);
          if (!orgId) {
            return jsonRpcError(403, "No company on token; reconnect and choose a company.");
          }

          // CURRENT role + membership re-checked against D1 `member` on EVERY request
          const membership = await lookupMembership(authEnv.AUTH_DB, orgId, userId);
          if (!membership) {
            return jsonRpcError(403, "Not a member of the chosen company.");
          }

          const rawToken = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
          const authInfo = toAuthInfo(rawToken, verified, orgId, membership);

          // 2026-07-28 stateless: every request independent; identity passed through
          const mcpHandler = await createMcpHandlerPerRequest();
          return mcpHandler.fetch(req, { authInfo });
        },
        { resource },
      );

      const res = await protectedMcp(request);
      return withCors(res, corsFor(url.pathname, workerEnv));
    }

    // Everything else 404 (not auth-protected).
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;


