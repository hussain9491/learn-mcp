/**
 * Reimplements `@better-auth/oauth-provider/client`'s `buildSignedOAuthQuery`
 * so a bare-Worker page can resume the authorization request without bundling
 * the browser client. Better Auth redirects to `loginPage`/`consentPage` with
 * a *signed* query (`sig`, `ba_param`, `ba_iat`, …); we hand `oauth_query`
 * back on sign-in/consent. We never trust it — Better Auth re-verifies `sig`.
 */
export function buildSignedOAuthQuery(search: string): string {
  const params = new URLSearchParams(search);
  if (!params.has("sig")) return "";
  const signedNames = params.getAll("ba_param");
  if (signedNames.length === 0) return "";
  const keep = new Set(["sig", "ba_param", ...signedNames]);
  const out = new URLSearchParams();
  for (const [k, v] of params.entries()) {
    if (keep.has(k)) out.append(k, v);
  }
  return out.toString();
}
