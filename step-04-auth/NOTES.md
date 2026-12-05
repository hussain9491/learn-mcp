# Step-04 notes — SSO + Enterprise-Managed Authorization / ID-JAG

## What was added (optional step 4.9)

- **`@better-auth/sso@1.7.29`** added; `sso()` plugin in `src/auth.ts`; new `ssoProvider` table via `migrations/0002_sso.sql`; "Sign in with your company" added to `/sign-in`.
- **No change to authorization.** SSO changes *authentication* only (how a user signs in). Our own rules are unchanged and re-applied on every request: `org_id` is emitted **only** for a verified `member|admin`; **`member.role` is re-read in D1 `member` on EVERY `/mcp` request** (no cache); admin-only `list_company_members` still requires `role==='admin'`; unknown role / missing membership → **403**; `org`/user come from the verified token, never tool args. SSO **never** makes anyone `admin`.
- `@better-auth/sso` default `organizationProvisioning.defaultRole` is `"member"` (not admin) for org-linked providers.

### How a company registers its own IdP (OIDC or SAML 2.0)
Server endpoints (Better Auth `mcp()` + `sso()`, same worker):
- `POST /api/auth/sso/register` (signed-in; `providerId`, `issuer`, `domain`, `oidcConfig` **or** `samlConfig`, optional `organizationId`). OIDC discovery is used unless `skipDiscovery` + explicit endpoints. Returns `redirectURI` to register at the IdP. **Org-linked** providers (`organizationId`) require membership; org admins manage linked providers.
- `POST /api/auth/sign-in/sso` (`email` or `domain` or `providerId` or `organizationSlug`; `callbackURL`; `oauth_query`). Staff sign in with company accounts; `/sign-in` offers it.
- Secrets in `oidcConfig.clientSecret` / SAML SP keys live in **D1 `ssoProvider`**, encrypted; restrict D1 access; never commit. `BETTER_AUTH_SECRET` separate.

### Production hardening (recommended; not all enabled here)
- Restrict who registers providers: `sso({ providersLimit: (user)=> /* org admin ? 10 : 0 */ })`. (Default: any signed-in user, up to 10.)
- Enable **domain verification** (DNS) so a provider can't sign anyone in until its domain is proven; `defaultSSO` + `domainVerification` for vetted domains.
- **`guardProviderMutation`** to block identity-boundary changes — **cannot be used on Cloudflare D1**: it needs a database adapter with native transactions + async-context; D1 has no interactive transactions. Use app-level checks instead.
- **`trustedOrigins`**: static `[origin]` here. OIDC discovery needs the company IdP origin added to `trustedOrigins` (list only vetted IdPs; it's app-wide). `auth.api.signInSSO` does **not** check `callbackURL`/`errorCallbackURL`/`newUserCallbackURL` against `trustedOrigins` — call it via `auth.handler`, or validate first (open-redirect). We don't call `auth.api.signInSSO`.
- `providerType`, `loginHint`, `requestSignUp`, `disableImplicitSignUp` as policy; `additionalParams` can't override `state`/`client_id`/`redirect_uri`.
- Deleting a provider deletes linked `account`s; revoke sessions; doesn't remove org membership.

## How SSO + the connector's OAuth sign-in fit together
They handle **different parts** of the same flow; SSO does not replace `mcp()`:

1. AI app (Claude/ChatGPT) connects to `/mcp`, gets **401 + RFC9728 discovery**; starts MCP connector **OAuth 2.1 + PKCE S256** (CIMD/DCR); `resource`=`/mcp`.
2. Redirected to our `/sign-in`. **With SSO**, staff pick *Sign in with your company* → `POST /api/auth/sign-in/sso` → **their company IdP** (OIDC/SAML, MFA there) → back, signed in. (Email/password still available.)
3. SSO only proves identity + links/provisions a `member`. **`mcp()` `postLogin`/consent + organization** then pick/verify the company; we set active org; membership re-checked. We **emit `org_id`** + sign; **user/role still re-checked in D1 `/mcp`.**
4. `/consent` → `mcp()` issues **our own OAuth access token** bound to `/mcp` (`aud`,`iss`,`exp`,`azp`,`scope`,`org_id`, our JWKS). The connector checks every token as before (signature/iss/aud/exp + membership + role + scope per tool).

SSO proves *who*; `mcp()` issues *our token for the connector*; **our `member` table decides *what*** — unchanged.

---

## Enterprise-Managed Authorization (EMA) vs SSO

Source: MCP `io.modelcontextprotocol/enterprise-managed-authorization` extension (spec `ext-auth` SEP-990); book ch.20.

| | **SSO (`@better-auth/sso`)** | **Enterprise-Managed Authorization (EMA)** |
|---|---|---|
| What | Sign-in *mechanism*: staff use corporate IdP to authenticate (OIDC/SAML). | Authorization *model*: org IdP is **authoritative policy decision-maker** for MCP access. |
| Who authorizes the connector | Employee (consent) + **our** `member`/role checks. | **Org IdP** (groups/roles/conditional access); employee policy enforced centrally. |
| Consent | Per-user per-connector consent (we still require `/consent`). | Org admin pre-approves the connector; **no per-employee consent**. |
| Revocation | Remove `member`/revoke session; SSO removes login. | **Central revocation at IdP**; affects all clients immediately. |
| Identity proof to our AS | OIDC/SAML login → we issue our own token. | **ID-JAG** (Identity Assertion JWT Authorization Grant). |
| Client/server needs | `@better-auth/sso`. | Client capability `io.modelcontextprotocol/enterprise-managed-authorization`, Token Exchange (RFC 8693), `jwt-bearer`; server metadata declares extension; AS validates ID-JAG. |

**SSO ≠ EMA.** SSO = authentication (+membership provisioning); we keep our own authorization. EMA = enterprise IdP centrally decides *whether* an employee may reach this connector and with what scope, no per-service consent. We'd still check our own `member`/role per request. Chapter 20 shows EMA; client support varies (opt-in; see MCP client matrix). **`mcp()` reads "your server still checks every token" + repo keeps own rules.**

---

## ID-JAG — what our authorization server would need to accept it

**What ID-JAG is.** An Identity Assertion JWT Authorization Grant: a **JWT issued by the enterprise IdP**, `requested_token_type=urn:ietf:params:oauth:token-type:id-jag`, obtained by the MCP client via **Token Exchange (RFC 8693)** from the IdP (`audience`=our AS issuer; optional `resource`=our `/mcp`, else `invalid_target`), then exchanged at **our** token endpoint with grant **`urn:ietf:params:oauth:grant-type:jwt-bearer`**. Client declares EMA capability. **No redirect to our `/oauth2/authorize`.**

**To accept an ID-JAG our authorization server must (NOT currently implemented):**
1. **Declare** EMA in authorization metadata; advertise our resource descriptor.
2. **Validate ID-JAG as a JWT:** `alg` allowlist; **signature against the IdP's published keys (JWKS `/jwks` / `jwks_uri` / SAML cert), fetched safely (SSRF-hardened, our `fetchClientMetadataResource`-style: HTTPS, no redirect, special-use reject, pinned, size cap), `kid` resolution + rotation**; check `iss` == registered IdP issuer for that company; `aud` == **our AS issuer** (and `resource`==our `/mcp` if present); **`exp` (+`iat`/`nbf`, not expired, within tolerance)**; reject replay (`jti`, single-use); typ=`id-jag`.
3. **Link identity:** `sub` = **primary stable identifier**; match our `user` (and `account`) by `sub`; **fall back to `email`** to match **pre-existing** accounts; provision on first use if policy allows; **block unknown users** if policy says.
4. **Map to a company + policy:** resolve **org/company** (provider `organizationId`, claims, domain); apply IdP policy result; **map IdP claims → our permissions**; still enforce **our own rules: `member` + `role` re-checked in D1 per request, admin-only tools, scope**; org **never** from a tool arg.
5. **Issue OUR token:** after validation, issue **our own** OAuth access token (`iss`=us, `aud`=`/mcp`, `sub`=user, `org_id`, `azp`, `scope`, `exp`, our JWKS) — ID-JAG itself is **not** reused on `/mcp`. `invalid_grant` if linking/membership fails.
6. **Central revocation** semantics: trust current IdP + re-check `member` per request.

---

## Does Better Auth support ID-JAG / EMA yet? **No (this version).**
- `@better-auth/sso@1.7.29` = per-company **SSO (OIDC/SAML)** only; **no ID-JAG**, no `jwt-bearer`, no EMA.
- `@better-auth/mcp@1.7.29` + `@better-auth/oauth-provider@1.7.29` `mcp()` = OAuth 2.1/OIDC **AS** + `requireMcpAuth`; `customAccessTokenClaims`/`extensions[].claims.accessToken` add **our** claims (e.g. `org_id`; can't override reserved RFC9068). `extendOAuthProvider` supports **custom grant types** (`grants`, keyed by absolute URI) + `OAuthExtensionGrantHandler`, `DEVICE_CODE_GRANT_TYPE`; **but no built-in `urn:ietf:params:oauth:grant-type:jwt-bearer`/ID-JAG handling.** `@modelcontextprotocol/core` ships `IdJagTokenExchangeResponseSchema`, but that's the client-side response type.
- The MCP ecosystem has EMA implementers (e.g. Cloudflare `workers-oauth-provider` experimental `enterpriseManagedAuthorization`, FastMCP; Okta/Auth0/etc.) — **but not `@better-auth/mcp`**. Repo pins `@better-auth/mcp`; don't swap stacks without a maintainer.

**Per the instruction "build it only if it does": EMA / ID-JAG is NOT built.** The SSO plugin is added; ID-JAG analysis is documentation. A future path would be `extendOAuthProvider` `grants['urn:ietf:params:oauth:grant-type:jwt-bearer']` implementing §"what our AS would need" — only after Better Auth documents ID-JAG support, and verified end-to-end with a real EMA IdP.

---

## Verification status (honest)
- `@better-auth/sso` installs; `sso()` wires; `ssoProvider` table created + applied to local D1 (`0002_sso.sql`); `POST /api/auth/sign-in/sso` registered (404 "No provider found for the issuer" without a provider); `POST /api/auth/sso/register` registered (**401 unauthenticated**); `/sign-in` SSO form renders. `npm run typecheck` **PASS**; `npm test` **49/49 PASS**; real OAuth `wrangler dev` runtime **22/22 PASS** (unaffected).
- **NOT verified end-to-end:** real company IdP (Okta/Entra/Keycloak…) OIDC/SAML sign-in, discovery, org provisioning, domain verification, MFA, real Claude/ChatGPT SSO connect. No external IdP/account used; no deploy. **No claim of real SSO login.** 
