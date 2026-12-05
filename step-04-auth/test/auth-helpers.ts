// Proper authenticated test setup: drive the REAL Better Auth OAuth 2.1
// authorization-code + PKCE flow against the worker under test (in-worker
// `exports.default.fetch`, real D1, real JWKS) to obtain a REAL signed access
// token, then call `/mcp`. No OAuth bypass, no hardcoded fake authorization.
import { exports } from "cloudflare:workers";

export const ORIGIN = "http://localhost:8787";
export const MCP_URL = `${ORIGIN}/mcp`;
export const RESOURCE = `${ORIGIN}/mcp`;
export const REDIRECT_URI = `${ORIGIN}/callback`;
export const SCOPE = "openid profile email offline_access";

// --- cookie jar (per call) -------------------------------------------------
type Jar = Map<string, string>;
function storeCookies(res: Response, jar: Jar): void {
  const setCookies = typeof (res.headers as { getSetCookie?: () => string[] }).getSetCookie === "function"
    ? (res.headers as { getSetCookie: () => string[] }).getSetCookie()
    : [];
  for (const sc of setCookies) {
    const pair = sc.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}
function cookieHeader(jar: Jar): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function authApi(path: string, opts: { method?: string; body?: unknown; jar: Jar; origin?: string }): Promise<{ res: Response; json: Record<string, unknown> | null; text: string }> {
  const res = await exports.default.fetch(`${ORIGIN}${path}`, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      origin: opts.origin ?? ORIGIN,
      ...(opts.jar.size ? { cookie: cookieHeader(opts.jar) } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    redirect: "manual",
  });
  storeCookies(res, opts.jar);
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = null; }
  return { res, json, text };
}

async function authForm(path: string, form: Record<string, string>, jar: Jar): Promise<{ res: Response; json: Record<string, unknown> | null; text: string }> {
  const res = await exports.default.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, ...(jar.size ? { cookie: cookieHeader(jar) } : {}) },
    body: new URLSearchParams(form).toString(),
  });
  storeCookies(res, jar);
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = null; }
  return { res, json, text };
}

// base64url without external deps.
function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface OAuthIdentity {
  accessToken: string;
  userId: string;
  orgId: string;
  orgName: string;
  clientId: string;
  scope: string;
  email: string;
  password: string;
  name: string;
  /** browser session cookie header value (for admin org mutations in tests) */
  sessionCookie: string;
}

/**
 * Create a REAL user (real sign-up => real personal company, `admin`), register
 * a REAL public OAuth client, run REAL authorization-code + PKCE S256 + RFC8707,
 * exchange for a REAL signed JWT access token bound to `/mcp`. Returns tokens +
 * verified-ish identifiers read back from Better Auth itself.
 */
export async function createRealOAuthToken(opts: { email?: string; password?: string; name?: string; scope?: string } = {}): Promise<OAuthIdentity> {
  const jar: Jar = new Map();
  const email = opts.email ?? `test-${crypto.randomUUID()}@example.com`;
  const password = opts.password ?? "correct-horse-battery-staple";
  const name = opts.name ?? "Test User";
  const scope = opts.scope ?? SCOPE;

  // 1. real sign-up (creates real user + personal company + admin membership)
  const signup = await authApi("/api/auth/sign-up/email", { method: "POST", body: { name, email, password }, jar });
  if (!signup.res.ok) throw new Error(`sign-up failed ${signup.res.status}: ${signup.text}`);

  // 2. real session + identity + membership from Better Auth itself
  const session = await authApi("/api/auth/get-session", { jar });
  const userId = String((session.json?.user as { id?: string } | undefined)?.id ?? "");
  if (!userId) throw new Error(`no user id from session: ${session.text}`);

  const orgs = await authApi("/api/auth/organization/list", { jar });
  const orgList = Array.isArray(orgs.json) ? (orgs.json as { id: string; name: string }[]) : [];
  const org = orgList[0];
  if (!org) throw new Error(`no company after sign-up: ${orgs.text}`);

  // 3. real Dynamic Client Registration (public client; PKCE; no secret)
  const dcr = await authApi("/api/auth/oauth2/register", {
    method: "POST",
    jar,
    body: {
      client_name: "vitest-oauth",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope,
    },
  });
  const clientId = String(dcr.json?.client_id ?? "");
  if (!clientId) throw new Error(`DCR failed ${dcr.res.status}: ${dcr.text}`);

  // 4. real authorization request (PKCE S256 + RFC8707 resource)
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = b64url(new Uint8Array(digest));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));

  const authzQuery = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });

  let consentQuery: string | null = null;
  let hop = await authApi(`/api/auth/oauth2/authorize?${authzQuery.toString()}`, { jar });
  for (let i = 0; i < 5 && !consentQuery; i++) {
    const loc = hop.res.headers.get("location") ?? (hop.json?.url as string | undefined) ?? null;
    if (!loc) break;
    const u = new URL(loc, ORIGIN);
    if (u.pathname === "/consent") { consentQuery = u.search.slice(1); break; }
    hop = await authApi(u.pathname + u.search, { jar });
  }
  if (!consentQuery) throw new Error(`authorize did not reach consent: ${hop.res.status} ${hop.text}`);

  // signed-query passthrough (Better Auth re-verifies `sig`); never trust it ourselves
  const keep = new Set(["sig", "ba_param", ...new URLSearchParams(consentQuery).getAll("ba_param")]);
  const oq = new URLSearchParams();
  for (const [k, v] of new URLSearchParams(consentQuery).entries()) if (keep.has(k)) oq.append(k, v);

  // 5. real consent accept
  const consent = await authApi("/api/auth/oauth2/consent", { method: "POST", jar, body: { oauth_query: oq.toString(), accept: true } });
  const redirectLoc = (consent.res.headers.get("location") ?? (consent.json?.url as string | undefined) ?? "");
  const code = new URL(redirectLoc, ORIGIN).searchParams.get("code");
  if (!code) throw new Error(`no authorization code: ${consent.res.status} ${consent.text}`);

  // 6. real token exchange
  const tok = await authForm("/api/auth/oauth2/token", {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
    resource: RESOURCE,
  }, jar);
  const accessToken = String(tok.json?.access_token ?? "");
  if (!accessToken) throw new Error(`token exchange failed ${tok.res.status}: ${tok.text}`);

  return {
    accessToken,
    userId,
    orgId: org.id,
    orgName: org.name,
    clientId,
    scope: String(tok.json?.scope ?? scope),
    email,
    password,
    name,
    sessionCookie: cookieHeader(jar),
  };
}

/**
 * Issue ANOTHER real token for an EXISTING session + registered client,
 * without re-creating a user. Used to verify selected-company binding.
 * `sessionCookie` is a cookie header value (e.g. OAuthIdentity.sessionCookie).
 */
export async function issueTokenForSession(sessionCookie: string, clientId: string, scope: string = SCOPE): Promise<string> {
  const jar: Jar = new Map();
  const cookiePairs = sessionCookie.split("; ");
  for (const pair of cookiePairs) { const eq = pair.indexOf("="); if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1)); }

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = b64url(new Uint8Array(digest));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const authzQuery = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT_URI, scope, state, code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE });

  let consentQuery: string | null = null;
  let code: string | null = null;
  let hop = await authApi(`/api/auth/oauth2/authorize?${authzQuery.toString()}`, { jar });
  for (let i = 0; i < 5 && !consentQuery && !code; i++) {
    const loc = hop.res.headers.get("location") ?? (hop.json?.url as string | undefined) ?? null;
    if (!loc) break;
    const u = new URL(loc, ORIGIN);
    if (u.pathname === "/consent") { consentQuery = u.search.slice(1); break; }
    if (u.origin === new URL(REDIRECT_URI).origin && u.pathname === new URL(REDIRECT_URI).pathname) { code = u.searchParams.get("code"); break; }
    hop = await authApi(u.pathname + u.search, { jar });
  }

  if (!code) {
    const keep = new Set(["sig", "ba_param", ...new URLSearchParams(consentQuery ?? "").getAll("ba_param")]);
    const oq = new URLSearchParams();
    for (const [k, v] of new URLSearchParams(consentQuery ?? "").entries()) if (keep.has(k)) oq.append(k, v);
    const consent = await authApi("/api/auth/oauth2/consent", { method: "POST", jar, body: { oauth_query: oq.toString(), accept: true } });
    const redirectLoc = (consent.res.headers.get("location") ?? (consent.json?.url as string | undefined) ?? "");
    code = new URL(redirectLoc, ORIGIN).searchParams.get("code");
  }
  if (!code) throw new Error("no authorization code for session");

  const tok = await authForm("/api/auth/oauth2/token", { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE }, jar);
  const accessToken = String(tok.json?.access_token ?? "");
  if (!accessToken) throw new Error(`token exchange failed ${tok.res.status}: ${tok.text}`);
  return accessToken;
}

// --- MCP calls -------------------------------------------------------------
export interface McpResult {
  status: number;
  headers: Headers;
  text: string;
  json: { jsonrpc?: string; id?: number | string | null; result?: Record<string, unknown>; error?: { code: number; message: string } } | null;
}

let mcpId = 0;
export async function callMcp(method: string, params: Record<string, unknown>, token: string | null, opts: { rawHeaders?: Record<string, string>; noAuth?: boolean } = {}): Promise<McpResult> {
  const paramsObj = params ?? {};
  const res = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-method": method,
      "mcp-protocol-version": "2026-07-28",
      ...(typeof paramsObj.name === "string" ? { "mcp-name": paramsObj.name } : {}),
      ...(typeof paramsObj.uri === "string" ? { "mcp-name": paramsObj.uri } : {}),
      ...(!opts.noAuth && token ? { authorization: `Bearer ${token}` } : {}),
      ...(opts.rawHeaders ?? {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++mcpId,
      method,
      params: {
        ...paramsObj,
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
      },
    }),
  });
  const text = await res.text();
  let json: McpResult["json"] = null;
  const trimmed = text.trim();
  try {
    if (trimmed.startsWith("{")) json = JSON.parse(trimmed);
    else {
      const dataLine = trimmed.split("\n").find((l) => l.startsWith("data:"));
      if (dataLine) json = JSON.parse(dataLine.slice(5).trim());
    }
  } catch { json = null; }
  return { status: res.status, headers: res.headers, text, json };
}

export async function callTool(name: string, args: Record<string, unknown>, token: string | null): Promise<McpResult> {
  return callMcp("tools/call", { name, arguments: args }, token);
}
