import type { AuthInfo } from "@modelcontextprotocol/server";

/** Roles we ever store in `member.role`. */
export type MemberRole = "member" | "admin";

/** Authenticated identity available inside every MCP tool/resource/prompt handler. */
export interface McpIdentity {
  /** Verified token subject — the signed-in user's ID. */
  userId: string;
  /** Company (tenant) the user chose when connecting. From verified token; NOT a tool argument. */
  orgId: string;
  /** CURRENT role, re-read from the D1 `member` table on THIS request (not trusted from token). */
  role: MemberRole;
  /** OAuth scopes on the access token. */
  scopes: string[];
  /** OAuth client ID (Claude / ChatGPT / …). */
  clientId: string;
}

/** Claims Better Auth `requireMcpAuth` has verified (signature/issuer/audience/expiry). */
interface VerifiedClaims {
  sub?: string;
  azp?: string;
  client_id?: string;
  scope?: string;
  /** Expiry, seconds since epoch (verified by requireMcpAuth before we run). */
  exp?: number;
  [k: string]: unknown;
}

// Only ONE org claim is emitted by our AS (`org_id`, src/auth.ts) and it is
// inside the VERIFIED, signed token. We deliberately read no other key — no
// alias, no session field — to keep the company source unambiguous. org is
// NEVER taken from a tool argument or request body.
const ORG_CLAIM_KEY = "org_id";

/** `orgId` is read ONLY from the verified token; never from a tool argument. */
export function orgIdFromClaims(claims: VerifiedClaims): string | null {
  const v = claims[ORG_CLAIM_KEY];
  if (typeof v === "string" && v.trim()) return v.trim();
  return null;
}

export function scopesFromClaims(claims: VerifiedClaims): string[] {
  return typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
}

export function clientIdFromClaims(claims: VerifiedClaims): string {
  return (claims.azp ?? claims.client_id ?? claims.sub ?? "").toString();
}

/** Re-read CURRENT membership + role from the D1 `member` table. No caching. */
export async function lookupMembership(
  db: D1Database,
  orgId: string,
  userId: string,
): Promise<{ role: MemberRole } | null> {
  const row = await db
    .prepare('SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1')
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!row) return null;
  // Only the two roles we grant are honored; anything else is NOT a member.
  if (row.role !== "admin" && row.role !== "member") return null;
  return { role: row.role };
}

/** Build MCP `AuthInfo` (+ `extra.identity`) from verified claims + D1 membership. */
export function toAuthInfo(
  rawToken: string,
  claims: VerifiedClaims,
  orgId: string,
  membership: { role: MemberRole },
): AuthInfo {
  const userId = (claims.sub ?? "").toString();
  const identity: McpIdentity = {
    userId,
    orgId,
    role: membership.role,
    scopes: scopesFromClaims(claims),
    clientId: clientIdFromClaims(claims),
  };
  const exp = claims.exp;
  return {
    token: rawToken,
    clientId: identity.clientId,
    scopes: identity.scopes,
    // requireMcpAuth already verified `exp`; surface it for handlers.
    expiresAt: typeof exp === "number" ? exp : undefined,
    extra: { identity, userId, orgId, role: membership.role },
  };
}

/** Extract `McpIdentity` from `AuthInfo` inside a tool handler. */
export function identityFromAuthInfo(authInfo: AuthInfo | undefined): McpIdentity | null {
  if (!authInfo) return null;
  const extra = authInfo.extra ?? {};
  const fromExtra = extra["identity"] as McpIdentity | undefined;
  if (fromExtra && fromExtra.userId && fromExtra.orgId) return fromExtra;
  // Fallback if only flat fields were set.
  const userId = typeof extra["userId"] === "string" ? (extra["userId"] as string) : "";
  const orgId = typeof extra["orgId"] === "string" ? (extra["orgId"] as string) : "";
  const role: MemberRole = extra["role"] === "admin" ? "admin" : "member";
  if (userId && orgId) {
    return { userId, orgId, role, scopes: authInfo.scopes, clientId: authInfo.clientId };
  }
  return null;
}

export type { VerifiedClaims };
