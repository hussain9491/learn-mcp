import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { sso } from "@better-auth/sso";
import { fetchClientMetadataResource } from "./cimd-workers-fetch";

/**
 * Minimal env this module needs. `AUTH_DB` is the Cloudflare D1 binding
 * (auth data only). `BETTER_AUTH_SECRET` / `BETTER_AUTH_URL` come from
 * `wrangler secret put` / `.dev.vars`, NOT from `wrangler.toml`, so they are
 * read defensively and are optional in the type.
 */
export interface AuthEnv {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
}

const MIN_SECRET_LENGTH = 32;

/** Canonical origin of this Worker, no trailing slash. */
function baseUrl(env: AuthEnv): string {
  return (env.BETTER_AUTH_URL?.trim() || "http://localhost:8787").replace(/\/+$/, "");
}

/** The MCP protected-resource identifier (RFC 8707 `resource`, RFC 9728 `resource`). */
export function mcpResource(env: AuthEnv): string {
  return `${baseUrl(env)}/mcp`;
}

/** Roles we ever honor in `member.role`. */
const MEMBER_ROLES_SQL = `role IN ('member','admin')`;

/**
 * Resolve which company a token is for, at issuance, server-side against D1.
 * NEVER from client input. Order: the session's `activeOrganizationId`
 * (the user's selected company) when the user is a member, else the user's
 * first membership. `null` when the user has no membership (=> no claim,
 * `/mcp` then answers 403).
 */
async function resolveOrgForToken(db: D1Database, userId: string | null, sessionId: string | null): Promise<string | null> {
  if (!userId) return null;
  try {
    if (sessionId) {
      const sess = await db
        .prepare(`SELECT "activeOrganizationId" AS org FROM "session" WHERE "id" = ? LIMIT 1`)
        .bind(sessionId)
        .first<{ org: string | null }>();
      const active = sess?.org ?? null;
      if (active) {
        const member = await db
          .prepare(`SELECT 1 AS ok FROM "member" WHERE "organizationId" = ? AND "userId" = ? AND ${MEMBER_ROLES_SQL} LIMIT 1`)
          .bind(active, userId)
          .first<{ ok: number }>();
        if (member) return active;
      }
    }
    const first = await db
      .prepare(`SELECT "organizationId" AS org FROM "member" WHERE "userId" = ? AND ${MEMBER_ROLES_SQL} ORDER BY "createdAt" ASC LIMIT 1`)
      .bind(userId)
      .first<{ org: string }>();
    return first?.org ?? null;
  } catch (err) {
    console.error("[better-auth] failed to resolve org for token", err);
    return null;
  }
}

/**
 * Build a Better Auth instance for one request.
 *
 * On Cloudflare Workers there is no long-lived global to hold this, and no
 * cross-request memory is allowed (book 17.4); `env` (with the D1 binding)
 * only exists per request, so construct per request. Cheap: no I/O until a
 * method is called. `auth` is referenced inside `databaseHooks`, which runs
 * after construction, so `let` + assignment is safe.
 */
export function createAuth(env: AuthEnv) {
  const secret = env.BETTER_AUTH_SECRET?.trim();
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `BETTER_AUTH_SECRET must be set to at least ${MIN_SECRET_LENGTH} random chars ` +
        `(wrangler secret put BETTER_AUTH_SECRET / .dev.vars). Generate: openssl rand -base64 32`,
    );
  }

  const resource = mcpResource(env);
  const origin = baseUrl(env);

  // `databaseHooks.user.create.after` needs `auth`, which isn't built yet.
  // Route through a holder so `auth` keeps full inferred typing.
  const hooks: {
    onUserCreated?: (user: { id: string; email: string; name?: string | null }) => Promise<void>;
  } = {};

  const auth = betterAuth({
    appName: "learn-mcp-step-04",

    // Disable Better Auth's session `/token`; OAuth access tokens are issued
    // ONLY by the OAuth provider at `/oauth2/token`. (`jwt()`'s `/jwks` stays.)
    disabledPaths: ["/token"],

    // Cloudflare D1 (SQLite) as Better Auth's database. Native D1 support
    // auto-detects the binding; D1 has no interactive transactions, Better
    // Auth uses D1 `batch()`. D1 stores AUTH data only (repo rule).
    database: env.AUTH_DB,

    // >=32 random chars; encrypts/signs sessions, OAuth state, JWKS private
    // keys. Secret; never committed. Set via `wrangler secret put`.
    secret,

    // Canonical origin; must match the `resource` origin and the redirect
    // targets registered with Claude/ChatGPT. `BETTER_AUTH_URL`.
    baseURL: origin,

    // Better Auth's own routes live under /api/auth/* (default basePath).
    basePath: "/api/auth",

    // Browser sessions (for our own sign-in page) are separate from the OAuth
    // access/refresh tokens Claude & ChatGPT receive.
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // refresh once per day
    },

    // How END USERS sign in to us. Claude/ChatGPT do not create users; they
    // are OAuth clients. Email+password baseline; add social/SSO later.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false, // no email sender wired in this step
      minPasswordLength: 8,
      autoSignIn: true,
    },

    // Origins allowed for browser cookie/CSRF checks on our own pages.
    trustedOrigins: [origin],

    plugins: [
      // Required for OAuth token signing: stable key, `/api/auth/jwks`, RFC 9068
      // JWT access tokens. `disableSettingJwtHeader` so a session JWT is never
      // confusable with an OAuth access token; `/token` disabled because
      // tokens are issued only by the OAuth provider at `/oauth2/token`.
      jwt({
        disableSettingJwtHeader: true,
      }),

      // === MCP OAuth-protected resource + authorization server =================
      // `mcp()` IS the OAuth 2.1 / OIDC provider; do NOT also add `oauthProvider`.
      // It binds issued tokens to `resource`, publishes RFC 9728
      // `/.well-known/oauth-protected-resource`, serves RFC 8414 AS metadata,
      // requires PKCE S256, and (prompt 5) is paired with `requireMcpAuth`.
      mcp({
        // `loginPage`/`consentPage` are REQUIRED; we serve minimal pages here.
        loginPage: "/sign-in",
        consentPage: "/consent",

        // RFC 8707 resource indicator = this MCP server's `/mcp` URL; issued
        // tokens carry `aud = resource`. HTTPS, no query/fragment/credentials.
        resource,

        // Scopes clients may request. `openid` => OIDC server; `profile`,
        // `email`; `offline_access` => refresh tokens. (+ app scopes later.)
        scopes: ["openid", "profile", "email", "offline_access"],

        // User-consent grants only; no pure machine `client_credentials`.
        // (Claude/ChatGPT require user consent; repo rule.)
        grantTypes: ["authorization_code", "refresh_token"],

        // Bind the issued access token to the SELECTED company (tenant).
        // Runs server-side against D1 `session` + `member` at issuance;
        // emits `org_id`. The provider signs it; it cannot come from tool
        // input. Role is NOT taken from the token — `/mcp` re-checks CURRENT
        // membership + role in D1 `member` on EVERY request (src/identity.ts).
        // If the user has no membership, no `org_id` is emitted and `/mcp`
        // answers 403.
        extensions: [
          {
            claims: {
              accessToken: async ({ user, sessionId }) => {
                const orgId = await resolveOrgForToken(env.AUTH_DB, user?.id ?? null, sessionId ?? null);
                return orgId ? { org_id: orgId } : {};
              },
            },
          },
        ],

        // Slight replay tolerance for MCP clients retrying a refresh once.
        refreshTokenReuseInterval: 30,

        // ---- Client registration -------------------------------------------
        // CIMD is added by `cimd()` below (preferred). DCR (RFC 7591) is kept
        // ONLY as the spec-allowed fallback; it's opt-in, never implicit.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true, // MCP hosts self-register
        clientRegistrationDefaultApplicationType: "infer", // web + native
        clientRegistrationDefaultScopes: ["openid", "profile", "email", "offline_access"],
        // exact-match redirect URIs are enforced by the provider; no loosening
      }),

      // Client ID Metadata Documents (CIMD, draft-00 for MCP 2026-07-28):
      // a client's `client_id` is an HTTPS URL to its own metadata document;
      // no registration record is created up front. Requires an
      // application-owned `fetchClientMetadataResource` transport on Workers
      // (resolve-once, reject RFC 6890 special-use, pin, refuse redirects) —
      // see `src/cimd-workers-fetch.ts`. Better Auth DOES support CIMD.
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),

      // === Companies (tenants) =============================================
      // Every user belongs to an organization (a "company"/tenant) with a
      // role. Roles here: `member` or `admin`. (Better Auth also ships an
      // `owner` role internally; we don't grant it.) `orgId` must later come
      // from the verified token, never a tool argument, with membership/role
      // re-checked in D1 per request (prompt 5); `clientReference` can bind
      // OAuth clients to an org.
      organization({
        // First user of a company is `admin`, not `owner`.
        creatorRole: "admin",
        allowUserToCreateOrganization: true,
        // No `roles`/`ac` override => Better Auth default role set; we only
        // ever store `member` / `admin`. No dynamic access control.
        // Invited members default to `member`.
      }),

      // === SSO (Optional, step 4.9): per-company identity provider ==========
      // `@better-auth/sso`. A company registers its OWN OIDC or SAML 2.0 IdP
      // (`POST /api/auth/sso/register`, `organizationId` links it to that
      // company); its staff then sign in with company accounts via
      // `POST /api/auth/sign-in/sso` (email/domain/providerId). SSO changes
      // ONLY how a user authenticates; it grants NO authorization here:
      // membership + CURRENT role in `member` are still re-checked in D1 on
      // EVERY request (src/identity.ts), `org_id` is only emitted for a real
      // member, and admin-only tools still require `role==='admin'`. SSO never
      // makes anyone admin. `sso()` + a `ssoProvider` table (migration 0002).
      sso(),
    ],

    // First sign-in => create a personal company and make the user `admin`.
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await hooks.onUserCreated?.({
              id: user.id,
              email: user.email,
              name: user.name ?? null,
            });
          },
        },
      },
    },
  });

  hooks.onUserCreated = async (user) => {
    try {
      const name = (user.name?.trim() || user.email.split("@")[0] || "My").slice(0, 80);
      await auth.api.createOrganization({
        body: {
          name: `${name}'s Company`,
          // unique, stable, url-safe slug; user id can't collide
          slug: `personal-${user.id}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 60),
          userId: user.id,
          keepCurrentActiveOrganization: true,
        },
      });
    } catch (err) {
      // Never block account creation; surface for logs. A personal company
      // can be created lazily on first use.
      console.error("[better-auth] failed to create personal company", err);
    }
  };

  return auth;
}
