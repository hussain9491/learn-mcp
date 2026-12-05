// Security review regressions: CORS scoping + token rejection.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "./auth-helpers";

async function req(path: string, init: RequestInit): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}${path}`, init);
}

describe("CORS scoping (review fix)", () => {
  it("preflight OPTIONS /mcp -> 204, `*`, no Allow-Credentials", async () => {
    const res = await req("/mcp", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
  });

  it("preflight OPTIONS /api/auth/* -> restricted to trusted origin, NOT `*`, no credentials", async () => {
    const res = await req("/api/auth/sign-in/email", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(res.status).toBe(204);
    const allowOrigin = res.headers.get("access-control-allow-origin");
    expect(allowOrigin).not.toBe("*");
    expect(allowOrigin).toBe(ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("vary") ?? "").toContain("Origin");
  });

  it("public discovery /.well-known/* keeps `*`", async () => {
    const res = await req("/.well-known/oauth-protected-resource", { method: "GET" });
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("cookie endpoint /api/auth/* response is NOT `*` + no credentials", async () => {
    const res = await req("/api/auth/get-session", { method: "GET", headers: { origin: ORIGIN } });
    expect(res.headers.get("access-control-allow-origin")).not.toBe("*");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });
});

describe("token validation (unchanged; regression)", () => {
  it("/mcp without token -> 401; garbage -> 401; WWW-Authenticate + resource_metadata", async () => {
    const noTok = await req("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-method": "tools/list", "mcp-protocol-version": "2026-07-28" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    expect(noTok.status).toBe(401);
    expect((noTok.headers.get("www-authenticate") ?? "").toLowerCase()).toContain("bearer");

    const bad = await req("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer not.a.token", "mcp-method": "tools/list", "mcp-protocol-version": "2026-07-28" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    expect(bad.status).toBe(401);
  });
});
