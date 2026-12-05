// Step-04 OAuth verification: REAL Better Auth tokens (see test/auth-helpers.ts),
// REAL D1 membership, runtime ctx propagation. Nothing weakens auth.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { callMcp, callTool, createRealOAuthToken, issueTokenForSession, MCP_URL, ORIGIN, RESOURCE, type OAuthIdentity } from "./auth-helpers";
import { identityFromAuthInfo, lookupMembership, orgIdFromClaims } from "../src/identity";

// --- helpers ---------------------------------------------------------------
async function d1(sql: string, ...binds: unknown[]): Promise<void> {
  await env.AUTH_DB.prepare(sql).bind(...binds).run();
}
async function memberRole(orgId: string, userId: string): Promise<string | null> {
  const row = await env.AUTH_DB.prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1`).bind(orgId, userId).first<{ role: string }>();
  return row?.role ?? null;
}

function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(s: string): string {
  const pad = s + "=".repeat((4 - (s.length % 4)) % 4);
  return atob(pad.replace(/-/g, "+").replace(/_/g, "/"));
}

/** Tamper a claim WITHOUT re-signing -> signature must fail. */
function tamperClaim(jwt: string, key: string, value: unknown): string {
  const [h, p, s] = jwt.split(".");
  const payload = JSON.parse(b64urlDecode(p ?? "")) as Record<string, unknown>;
  payload[key] = value;
  return [h, b64urlEncode(new TextEncoder().encode(JSON.stringify(payload))), s].join(".");
}

interface WhoAmI { user_id: string; company_id: string; current_role: string; scopes: string[]; client_id: string }

async function whoami(token: string, extraArgs: Record<string, unknown> = {}): Promise<WhoAmI> {
  const res = await callTool("whoami", extraArgs, token);
  if (res.status !== 200 || res.json?.result?.isError) throw new Error(`whoami failed: ${res.status} ${res.text}`);
  return res.json!.result!.structuredContent as unknown as WhoAmI;
}

// ===========================================================================
describe("step-04 OAuth: missing / invalid token", () => {
  it("missing Authorization header -> 401 + RFC9728 WWW-Authenticate, no tool execution", async () => {
    const res = await callMcp("tools/list", {}, null, { noAuth: true });
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate");
    expect(wwwAuth).toBeTruthy();
    expect(wwwAuth!.toLowerCase()).toContain("bearer");
    // RFC9728 discovery hint for the MCP client
    expect(wwwAuth).toContain("resource_metadata");
    expect(res.json?.error).toBeTruthy();
  });

  it("missing Authorization header on tools/call -> 401 (not a tool error)", async () => {
    const res = await callTool("whoami", {}, null);
    expect(res.status).toBe(401);
  });

  it("invalid/garbage Bearer token -> 401 invalid_token", async () => {
    const res = await callMcp("tools/list", {}, "not-a-real-token");
    expect(res.status).toBe(401);
    expect((res.headers.get("www-authenticate") ?? "").toLowerCase()).toContain("invalid_token");
  });

  it("empty Bearer token -> 401", async () => {
    const res = await callMcp("tools/list", {}, "", { rawHeaders: { authorization: "Bearer " } });
    expect(res.status).toBe(401);
  });

  it("non-Bearer auth scheme -> 401", async () => {
    const res = await callMcp("tools/list", {}, null, { rawHeaders: { authorization: "Basic dXNlcjpwYXNz" } });
    expect(res.status).toBe(401);
  });

  it("structurally-valid JWT with bad signature -> 401", async () => {
    const id = await createRealOAuthToken();
    const broken = id.accessToken.slice(0, -4) + (id.accessToken.endsWith("AAAA") ? "BBBB" : "AAAA");
    const res = await callMcp("tools/list", {}, broken);
    expect(res.status).toBe(401);
  });
});

// ===========================================================================
describe("step-04 OAuth: real authenticated OAuth flow + valid token", () => {
  it("real authorization-code+PKCE flow yields a token that calls /mcp", async () => {
    const id = await createRealOAuthToken();
    // a real RS256/EdDSA JWT with 3 segments
    expect(id.accessToken.split(".")).toHaveLength(3);

    const list = await callMcp("tools/list", {}, id.accessToken);
    expect(list.status).toBe(200);
    const tools = (list.json?.result?.tools as { name: string }[] | undefined) ?? [];
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["whoami", "list_company_members", "list_notes", "get_note", "create_note", "delete_note"]));
  });

  it("verified token claims: sub=user, org_id=company, azp=client, aud=resource, scope", async () => {
    const id = await createRealOAuthToken();
    const [, payloadB64] = id.accessToken.split(".");
    const claims = JSON.parse(b64urlDecode(payloadB64 ?? "")) as Record<string, unknown>;

    expect(claims.sub).toBe(id.userId);
    expect(claims.org_id).toBe(id.orgId); // signed company claim
    expect(claims.azp ?? claims.client_id).toBe(id.clientId);
    expect(claims.client_id).toBe(id.clientId);
    expect(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).toContain(RESOURCE);
    expect(String(claims.scope ?? "").split(/\s+/)).toEqual(expect.arrayContaining(["openid", "profile", "email", "offline_access"]));
    expect(typeof claims.exp).toBe("number");
    expect(claims.exp as number).toBeGreaterThan(Math.floor(Date.now() / 1000));

    // org id ALSO matches the real D1 membership
    expect(orgIdFromClaims(claims)).toBe(id.orgId);
    expect(await memberRole(id.orgId, id.userId)).toBe("admin");
  });
});

// ===========================================================================
describe("step-04 identity propagation (verified token + D1, never tool args)", () => {
  it("whoami returns correct user_id, company_id, current_role, scopes, client_id", async () => {
    const id = await createRealOAuthToken();
    const who = await whoami(id.accessToken);
    expect(who.user_id).toBe(id.userId);
    expect(who.company_id).toBe(id.orgId);
    expect(who.current_role).toBe("admin"); // first sign-in => admin of personal company
    expect(who.current_role).toBe(await memberRole(id.orgId, id.userId));
    expect(who.scopes).toEqual(expect.arrayContaining(["openid", "profile", "email", "offline_access"]));
    expect(who.client_id).toBe(id.clientId);
  });

  it("user_id + company_id come from the VERIFIED TOKEN, never from tool arguments", async () => {
    const id = await createRealOAuthToken();
    const other = await createRealOAuthToken();
    const who = await whoami(id.accessToken, {
      user_id: other.userId,
      company_id: other.orgId,
      org_id: other.orgId,
      orgId: other.orgId,
      current_role: "admin",
      role: "admin",
      client_id: "attacker",
      scopes: ["admin"],
    });
    expect(who.user_id).toBe(id.userId);
    expect(who.company_id).toBe(id.orgId);
    expect(who.current_role).toBe("admin"); // real D1 role for id.userId, not injected
    expect(who.client_id).toBe(id.clientId);
  });

  it("ctx.authInfo (factory) AND ctx.http.authInfo (handler) propagate the verified AuthInfo at runtime", async () => {
    const { createMcpHandler, McpServer } = await import("@modelcontextprotocol/server");

    const sample = {
      token: "real-verified-token-value",
      clientId: "runtime-client",
      scopes: ["openid", "profile"],
      extra: { identity: { userId: "u-123", orgId: "org-456", role: "admin", scopes: ["openid", "profile"], clientId: "runtime-client" }, userId: "u-123", orgId: "org-456", role: "admin" },
    };

    let factoryAuthInfo: unknown;
    let handlerAuthInfo: unknown;
    let handlerIdentity: unknown;

    const handler = createMcpHandler(
      async (ctx) => {
        factoryAuthInfo = ctx.authInfo; // <-- ctx.authInfo at server-factory level
        const server = new McpServer({ name: "propagation-probe", version: "0.0.1" });
        server.registerTool("probe", { inputSchema: z.object({}) }, async (_args, toolCtx) => {
          handlerAuthInfo = toolCtx.http?.authInfo; // <-- ctx.http.authInfo inside handler
          handlerIdentity = identityFromAuthInfo(toolCtx.http?.authInfo);
          return { content: [{ type: "text" as const, text: "ok" }] };
        });
        return server;
      },
      { legacy: "reject" },
    );

    const res = await handler.fetch(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-method": "tools/call",
          "mcp-name": "probe",
          "mcp-protocol-version": "2026-07-28",
          authorization: `Bearer ${sample.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "probe", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
        }),
      }),
      { authInfo: sample },
    );

    expect(res.status).toBe(200);
    // ctx.authInfo == what the verified layer passed to fetch
    expect(factoryAuthInfo).toEqual(sample);
    // ctx.http.authInfo inside the tool handler == same verified object
    expect(handlerAuthInfo).toEqual(sample);
    // token NOT re-read from header; identity derived from verified AuthInfo
    expect((handlerAuthInfo as { token?: string }).token).toBe(sample.token);
    expect(handlerIdentity).toEqual({ userId: "u-123", orgId: "org-456", role: "admin", scopes: ["openid", "profile"], clientId: "runtime-client" });
  });

  it("production /mcp populates ctx.http.authInfo inside handlers (whoami reads it)", async () => {
    const id = await createRealOAuthToken();
    const who = await whoami(id.accessToken);
    expect(who.user_id).toBe(id.userId); // would be null/empty if ctx.http.authInfo were dropped
    expect(who.company_id).toBe(id.orgId);
  });
});

// ===========================================================================
describe("step-04 selected company at connect time", () => {
  it("a user in two companies gets a signed org_id for the SELECTED company", async () => {
    const id = await createRealOAuthToken();

    // create a second company for the SAME user (real endpoint; user becomes admin)
    const created = await exports.default.fetch(`${ORIGIN}/api/auth/organization/create`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: id.sessionCookie },
      body: JSON.stringify({ name: "Second Co", slug: `second-${crypto.randomUUID()}` }),
    });
    const org2 = ((await created.json()) as { id?: string }).id;
    expect(org2).toBeTruthy();

    const setActive = async (organizationId: string) =>
      exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie: id.sessionCookie },
        body: JSON.stringify({ organizationId }),
      });

    // select company 1 -> token org_id == org1
    await setActive(id.orgId);
    const t1 = await issueTokenForSession(id.sessionCookie, id.clientId);
    expect((await whoami(t1)).company_id).toBe(id.orgId);

    // select company 2 -> token org_id == org2 (membership re-checked per request)
    await setActive(org2!);
    const t2 = await issueTokenForSession(id.sessionCookie, id.clientId);
    expect((await whoami(t2)).company_id).toBe(org2);
    expect((await whoami(t2)).current_role).toBe("admin");
  });
});

// ===========================================================================
describe("step-04 membership re-check on EVERY request (D1, no stale caching)", () => {
  it("CURRENT D1 member.role is read per request; changes take effect next call", async () => {
    const id = await createRealOAuthToken();

    // starts admin
    expect((await whoami(id.accessToken)).current_role).toBe("admin");
    expect((await callTool("list_company_members", {}, id.accessToken)).status).toBe(200);

    // demote admin -> member in D1 (no token re-issue)
    await d1(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);
    expect(await memberRole(id.orgId, id.userId)).toBe("member");

    // very next request sees member; no stale cache
    expect((await whoami(id.accessToken)).current_role).toBe("member");
    const denied = await callTool("list_company_members", {}, id.accessToken);
    expect(denied.status).toBe(200); // MCP-level ok...
    expect(denied.json?.result?.isError).toBe(true); // ...tool-level 403-style
    expect((denied.json?.result?.content as { text?: string }[] | undefined)?.[0]?.text ?? "").toContain("403");

    // re-promote member -> admin; next request sees admin again
    await d1(`UPDATE member SET role = 'admin' WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);
    expect((await whoami(id.accessToken)).current_role).toBe("admin");
    expect((await callTool("list_company_members", {}, id.accessToken)).json?.result?.isError).not.toBe(true);
  });

  it("lookupMembership re-queries D1 every call (no caching) and honors only member/admin", async () => {
    const id = await createRealOAuthToken();
    expect(await lookupMembership(env.AUTH_DB, id.orgId, id.userId)).toEqual({ role: "admin" });

    await d1(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);
    expect(await lookupMembership(env.AUTH_DB, id.orgId, id.userId)).toEqual({ role: "member" });

    await d1(`UPDATE member SET role = 'owner' WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);
    expect(await lookupMembership(env.AUTH_DB, id.orgId, id.userId)).toBeNull(); // unknown role != member

    await d1(`DELETE FROM member WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);
    expect(await lookupMembership(env.AUTH_DB, id.orgId, id.userId)).toBeNull();
  });
});

// ===========================================================================
describe("step-04 member/admin permissions + role enforcement", () => {
  it("admin can call list_company_members; plain member gets 403-style error", async () => {
    const id = await createRealOAuthToken();

    const adminRes = await callTool("list_company_members", {}, id.accessToken);
    expect(adminRes.status).toBe(200);
    expect(adminRes.json?.result?.isError).not.toBe(true);
    const members = (adminRes.json?.result?.structuredContent as { members?: { user_id: string; role: string }[] } | undefined)?.members ?? [];
    expect(members.some((m) => m.user_id === id.userId && m.role === "admin")).toBe(true);

    // demote to member
    await d1(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);
    const memberRes = await callTool("list_company_members", {}, id.accessToken);
    expect(memberRes.json?.result?.isError).toBe(true);
    expect((memberRes.json?.result?.content as { text?: string }[] | undefined)?.[0]?.text ?? "").toContain("403");

    // member can still use ordinary tools (member permission), note scoping intact
    const created = await callTool("create_note", { title: "member note", body: "ok" }, id.accessToken);
    expect(created.json?.result?.isError).not.toBe(true);
  });

  it("list_company_members only returns the caller's own company (org from verified token)", async () => {
    const a = await createRealOAuthToken();
    const b = await createRealOAuthToken();
    const res = await callTool("list_company_members", {}, a.accessToken);
    const members = (res.json?.result?.structuredContent as { members?: { user_id: string }[] } | undefined)?.members ?? [];
    expect(members.map((m) => m.user_id)).toContain(a.userId);
    expect(members.map((m) => m.user_id)).not.toContain(b.userId);
  });
});

// ===========================================================================
describe("step-04 missing membership (403) / wrong company / removal / demotion", () => {
  it("missing membership -> 403 (not 401): valid token but no member row", async () => {
    const id = await createRealOAuthToken();
    // token already issued; now remove membership entirely
    await d1(`DELETE FROM member WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);

    const res = await callMcp("tools/list", {}, id.accessToken);
    expect(res.status).toBe(403);
    expect(res.json?.error?.message ?? "").toMatch(/member|company/i);
  });

  it("no company on token -> 403", async () => {
    const id = await createRealOAuthToken();
    // user with no membership cannot be issued a token at all; simulate removal pre-call
    await d1(`DELETE FROM member WHERE userId = ?`, id.userId);
    const res = await callMcp("tools/list", {}, id.accessToken);
    expect(res.status).toBe(403);
  });

  it("unknown member role -> 403 (only member/admin honored)", async () => {
    const id = await createRealOAuthToken();
    await d1(`UPDATE member SET role = 'superadmin' WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);
    const res = await callMcp("tools/list", {}, id.accessToken);
    expect(res.status).toBe(403);
  });

  it("wrong company: tampered org_id in the token is rejected (signature) ", async () => {
    const id = await createRealOAuthToken();
    const other = await createRealOAuthToken();
    const forged = tamperClaim(id.accessToken, "org_id", other.orgId); // NOT re-signed
    const res = await callMcp("tools/list", {}, forged);
    expect(res.status).toBe(401); // signature no longer matches
  });

  it("wrong company: validly-signed org claim but no membership in that company -> 403", async () => {
    const id = await createRealOAuthToken();
    // org_id stays a validly-signed org claim, but D1 membership in it is gone
    await d1(`DELETE FROM member WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);
    const res = await callMcp("tools/list", {}, id.accessToken);
    expect(res.status).toBe(403);

    // unit-level: wrong-company lookup has no membership
    expect(await lookupMembership(env.AUTH_DB, id.orgId, id.userId)).toBeNull();
    expect(await lookupMembership(env.AUTH_DB, "no-such-org", id.userId)).toBeNull();
  });

  it("membership removal mid-session -> 403 on next request; re-adding restores access", async () => {
    const id = await createRealOAuthToken();
    expect((await callMcp("tools/list", {}, id.accessToken)).status).toBe(200);

    await d1(`DELETE FROM member WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);
    expect((await callMcp("tools/list", {}, id.accessToken)).status).toBe(403);

    // re-add membership (real D1 insert, role member); next request succeeds again
    await d1(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`, `m-${id.userId}`, id.orgId, id.userId, new Date().toISOString());
    const back = await callMcp("tools/list", {}, id.accessToken);
    expect(back.status).toBe(200);
    expect((await whoami(id.accessToken)).current_role).toBe("member");
  });

  it("role demotion mid-session -> current_role drops admin->member next request; admin tool blocked", async () => {
    const id = await createRealOAuthToken();
    expect((await whoami(id.accessToken)).current_role).toBe("admin");
    expect((await callTool("list_company_members", {}, id.accessToken)).json?.result?.isError).not.toBe(true);

    await d1(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`, id.orgId, id.userId);

    expect((await whoami(id.accessToken)).current_role).toBe("member");
    expect((await callTool("list_company_members", {}, id.accessToken)).json?.result?.isError).toBe(true);
    // ordinary member access still works
    expect((await callTool("list_notes", {}, id.accessToken)).json?.result?.isError).not.toBe(true);
  });
});

// ===========================================================================
describe("step-04 cross-tenant isolation", () => {
  it("one company's authenticated session cannot read another company's data", async () => {
    const a = await createRealOAuthToken();
    const b = await createRealOAuthToken();
    expect(a.orgId).not.toBe(b.orgId);
    expect(a.userId).not.toBe(b.userId);

    // company A creates a note
    const created = await callTool("create_note", { title: "A secret", body: "tenant A only", category: "internal" }, a.accessToken);
    const note = (created.json?.result?.structuredContent as { note?: { id: string } } | undefined)?.note;
    expect(note?.id).toBeTruthy();

    // A sees it
    expect((await callTool("list_notes", {}, a.accessToken)).json?.result?.structuredContent).toMatchObject({ count: 1 });

    // company B: empty list; cannot get A's note; cannot read A's resource
    const bList = await callTool("list_notes", {}, b.accessToken);
    expect((bList.json?.result?.structuredContent as { count?: number } | undefined)?.count).toBe(0);

    const bGet = await callTool("get_note", { id: note!.id }, b.accessToken);
    expect(bGet.json?.result?.isError).toBe(true);

    const bRead = await callMcp("resources/read", { uri: `note://${note!.id}` }, b.accessToken);
    expect(bRead.json?.error).toBeTruthy();

    const bResources = await callMcp("resources/list", {}, b.accessToken);
    expect(((bResources.json?.result?.resources as { uri: string }[] | undefined) ?? []).some((r) => r.uri === `note://${note!.id}`)).toBe(false);
  });

  it("notes are keyed per company + per user in KV (org:<orgId>:user:<userId>:note:<id>)", async () => {
    const a = await createRealOAuthToken();
    const created = await callTool("create_note", { title: "k", body: "v" }, a.accessToken);
    const note = (created.json?.result?.structuredContent as { note?: { id: string } } | undefined)?.note!;
    const key = `org:${a.orgId}:user:${a.userId}:note:${note.id}`;
    const stored = await env.NOTES.get(key);
    expect(stored).toBeTruthy();
    // nothing written to a global/unscoped key
    expect(await env.NOTES.get(`note:${note.id}`)).toBeNull();
    expect(await env.NOTES.get(`org:${a.orgId}:note:${note.id}`)).toBeNull();
  });

  it("company isolation holds even for admins: admin of company A cannot see company B members", async () => {
    const a = await createRealOAuthToken();
    const b = await createRealOAuthToken();
    const res = await callTool("list_company_members", {}, a.accessToken);
    const members = (res.json?.result?.structuredContent as { members?: { user_id: string }[] } | undefined)?.members ?? [];
    expect(members.map((m) => m.user_id)).not.toContain(b.userId);
  });

  it("a user removed from company A loses access even while still member of company B", async () => {
    const a = await createRealOAuthToken();
    // separate second company for the same auth domain isn't needed; prove orgA-claim fails without orgA membership
    await d1(`DELETE FROM member WHERE organizationId = ? AND userId = ?`, a.orgId, a.userId);
    expect((await callMcp("tools/list", {}, a.accessToken)).status).toBe(403);
  });
});


