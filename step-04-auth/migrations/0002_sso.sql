-- Better Auth `@better-auth/sso`: per-company identity provider registry.
-- One row per registered OIDC/SAML connection. `organizationId` links it to a
-- company; `providerId` unique. Stores IdP config (may contain IdP client
-- secrets / SAML certs in `oidcConfig`/`samlConfig`) -> restrict D1 access;
-- never commit data. SSO affects AUTHENTICATION only, not authorization.
create table "ssoProvider" (
  "id" text not null primary key,
  "issuer" text not null,
  "oidcConfig" text,
  "samlConfig" text,
  "userId" text references "user" ("id") on delete cascade,
  "providerId" text not null unique,
  "organizationId" text,
  "domain" text not null,
  "domainVerified" integer not null default 0
);

create index "ssoProvider_providerId_idx" on "ssoProvider" ("providerId");
create index "ssoProvider_organizationId_idx" on "ssoProvider" ("organizationId");
create index "ssoProvider_domain_idx" on "ssoProvider" ("domain");
