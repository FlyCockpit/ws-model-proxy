import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { type OAuthClaimExtensionInput } from "@better-auth/oauth-provider";
import { env } from "@ws-model-proxy/env/server";
import { jwt } from "better-auth/plugins";
import {
  canonicalMcpResource,
  MCP_ACCESS_TOKEN_LIFETIME_SECONDS,
  MCP_CIMD_REGISTRATION_POLICY,
  MCP_CLIENT_REGISTRATION_ALLOWED_EXTRA_SCOPES,
  MCP_CLIENT_REGISTRATION_DEFAULT_SCOPES,
  MCP_CONSENT_PAGE_PATH_DEFAULT,
  MCP_LOGIN_PAGE_PATH_DEFAULT,
  MCP_REFRESH_INACTIVITY_LIFETIME_SECONDS,
  MCP_REFRESH_RETRY_WINDOW_SECONDS,
  MCP_SCOPES,
} from "./mcp-config";
import { mcpConsentLevel } from "./mcp-consent-level";
import { createMcpPostLoginOptions, issueMcpGrantClaims } from "./mcp-grant";
import { mcpScopePolicy } from "./mcp-scope-policy";
import { modelDeviceAuthorization } from "./model-device";
import { issueModelGrantClaims } from "./model-grant";
import {
  canonicalModelResource,
  MODEL_CLIENT_ID,
  MODEL_REFRESH_TTL_SECONDS,
  MODEL_SCOPES,
} from "./model-login-config";
import { modelOAuthPolicy } from "./model-oauth-policy";

/**
 * `WMP_MCP_ENABLED` kill switch for the Better Auth 1.7 MCP plugin set.
 * The flag defaults to on. While disabled this returns an empty array so the
 * auth instance's plugin list is exactly (admin, twoFactor) —
 * no OAuth routes, no JWKS endpoint, and no OAuth/JWKS tables expected by the
 * 1.7.3 runtime prisma-adapter schema check.
 *
 * Phase 2 pins the full option set against the installed 1.7.3 typings
 * (`McpOptions extends OAuthOptions` from @better-auth/mcp/dist/index.d.mts):
 * `mcp()` IS the OAuth provider (never compose a separate `oauthProvider()`),
 * so every OAuth Provider option is passed flat here.
 */
export function resolveMcpPlugins({ enabled, baseUrl }: { enabled: boolean; baseUrl: string }) {
  if (!enabled) return [];

  // RFC 8707 resource identifier for this MCP server: the canonical public
  // origin plus /mcp (mcp-config, invariant 1). `mcp()` validates it
  // (HTTPS, no query/fragment; HTTP is accepted only on loopback hosts, which
  // covers local dev origins), folds it into the provider `resources` list,
  // audience-binds issued tokens to it, and links it into newly registered
  // clients. DPoP is NOT required globally on this resource: capability is
  // advertised and proofs validated only when a CIMD client opts in via
  // `dpop_bound_access_tokens: true`.
  const resource = canonicalMcpResource(baseUrl);

  // Application-owned grant generation integration (see mcp-grant.ts). The
  // postLogin callbacks read the validated signed oauth_query and stamp the
  // private mcp_grant_id claim through the access-token claims extension.
  const postLogin = createMcpPostLoginOptions({
    secret: env.BETTER_AUTH_SECRET,
    loginPage: MCP_LOGIN_PAGE_PATH_DEFAULT,
  });

  return [
    // jwt(): self-contained access JWTs for the MCP resource. Session payloads
    // must not be signed into headers when an OAuth provider plugin (mcp) is
    // active — the option exists precisely for this composition.
    jwt({
      disableSettingJwtHeader: true,
    }),
    mcp({
      resource,

      // Locale-prefixed MCP login/consent paths derived in mcp-config from
      // DEFAULT_LOCALE; the routes themselves are built in Phase 6. The same
      // login route is the postLogin page (reauthorization branch).
      loginPage: MCP_LOGIN_PAGE_PATH_DEFAULT,
      consentPage: MCP_CONSENT_PAGE_PATH_DEFAULT,
      postLogin,

      // Phase 6: allow POST /oauth2/public-client-prelogin to run BEFORE
      // authentication so the MCP login page can show display-safe client
      // data. The endpoint still requires a VALID signed `oauth_query`
      // (publicSessionMiddleware: 400 when the flag is off, 401
      // invalid_signature when the query fails verification) — the flag only
      // admits the endpoint, it never validates the caller.
      allowPublicClientPrelogin: true,

      // Scopes this server can mint; registration ceilings below cap what a
      // CIMD or dynamically registered client can register as capabilities
      // (defaults + allowed extras).
      // Registration ceilings do NOT replace authorization-request scope
      // validation — Better Auth validates every requested scope at authorize
      // time, and the server-side authorize scope boundary (apps/server)
      // rejects missing/blank scopes locally.
      scopes: [...MCP_SCOPES, "models:invoke"],
      resources: [
        {
          identifier: resource,
          name: "MCP",
          accessTokenTtl: 600,
          refreshTokenTtl: MCP_REFRESH_INACTIVITY_LIFETIME_SECONDS,
          allowedScopes: [...MCP_SCOPES],
        },
        {
          identifier: canonicalModelResource(baseUrl),
          name: "Model API",
          accessTokenTtl: 600,
          refreshTokenTtl: MODEL_REFRESH_TTL_SECONDS,
          allowedScopes: [...MODEL_SCOPES],
        },
      ],
      resourceSeedMode: "merge",
      clientRegistrationDefaultResources: [resource],
      // Upstream shares this list with MCP protected-resource metadata. Keep it
      // MCP-only; the wsmp model-login discovery document advertises models:invoke.
      advertisedMetadata: { scopes_supported: [...MCP_SCOPES] },
      clientRegistrationDefaultScopes: [...MCP_CLIENT_REGISTRATION_DEFAULT_SCOPES],
      clientRegistrationAllowedScopes: [...MCP_CLIENT_REGISTRATION_ALLOWED_EXTRA_SCOPES],
      // Public clients always require PKCE; this pins the same policy for
      // dynamically registered confidential clients (server-owned policy —
      // registration requests cannot relax it).
      clientRegistrationRequirePKCE: true,

      // RFC 7591 DCR is advertised. rmcp/Grok registers without an initial
      // client credential, so unauthenticated registration is enabled too.
      // Registration ceilings and forced PKCE above still apply.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,

      // User-bound tools only: authorization code + rotating refresh. Never
      // client_credentials.
      grantTypes: ["authorization_code", "refresh_token"],

      // Token lifetimes (mcp-config named constants): 10-minute access JWTs,
      // 72-hour rolling refresh inactivity, 30-second rotated-refresh retry
      // window (mcp() itself defaults the reuse interval to 30s; pinned so a
      // future default change cannot silently widen it).
      storeTokens: "hashed",
      accessTokenExpiresIn: MCP_ACCESS_TOKEN_LIFETIME_SECONDS,
      refreshTokenExpiresIn: MODEL_REFRESH_TTL_SECONDS,
      refreshTokenReuseInterval: MCP_REFRESH_RETRY_WINDOW_SECONDS,

      // Per-client resource enforcement (RFC 8707 §3): a client must be linked
      // to the MCP resource to request tokens for it. Defaults to true; pinned
      // explicitly so the security posture is config-visible.
      enforcePerClientResources: true,

      // Deny user-facing OAuth client/resource CRUD: CIMD-owned clients are
      // discovered, never managed through the user-facing endpoints, and
      // resources are operator-owned. Returning false (not undefined) denies
      // every action unconditionally.
      clientPrivileges: () => false,
      resourcePrivileges: () => false,

      // Application-owned grant generation: create-when-absent /
      // reuse-when-active / reject-tombstone on authorization-code exchange;
      // exact-active-grant required on refresh; read-only exact-reference on
      // introspection; stamps the immutable grant ID as the private
      // mcp_grant_id JWT claim. Fails closed (throws) so no token is minted
      // without a live grant decision. The hook input's `referenceId` IS the
      // consent HMAC returned by postLogin.consentReferenceId (persisted on
      // the consent/verification record and forwarded at code exchange,
      // refresh, and introspection) — it is forwarded as the AUTHORITATIVE
      // durable grant key; sessionId reaches the grant function only for the
      // authorization_code mint-time derivation fallback.
      extensions: [
        {
          claims: {
            accessToken: (input: OAuthClaimExtensionInput) =>
              input.client.clientId === MODEL_CLIENT_ID
                ? issueModelGrantClaims({
                    userId: input.user?.id,
                    referenceId: input.referenceId,
                    grantType: input.grantType,
                    scopes: input.scopes,
                  })
                : input.scopes.includes("models:invoke")
                  ? Promise.reject(new Error("Model scope is reserved for Cockpit Code"))
                  : issueMcpGrantClaims({
                      grantType: input.grantType,
                      userId: input.user?.id,
                      clientId: input.client.clientId,
                      referenceId: input.referenceId,
                      sessionId: input.sessionId,
                      secret: env.BETTER_AUTH_SECRET,
                    }),
          },
        },
      ],
    }),
    modelDeviceAuthorization(new URL("/device", baseUrl).toString()),
    // Verify signed OAuth queries in the provider first, then reject removed scopes
    // before consent/continuation can persist approvals or issue authorization codes.
    mcpScopePolicy(),
    modelOAuthPolicy({ baseUrl }),
    // The consent page's scopes and node restrictions, recorded on the grant the approval's code
    // exchanges into (mcp-consent-level.ts). After mcp(): the provider's before hook verifies
    // the signed oauth_query first.
    mcpConsentLevel({ secret: env.BETTER_AUTH_SECRET }),
    cimd({
      // Upstream hardened Node transport: resolve-once DNS validation,
      // public-routable address checks, connection pinning, TLS hostname
      // validation, byte/time limits, and redirect refusal
      // (@better-auth/cimd/node at 1.7.3).
      fetchClientMetadataResource,
      metadataProfile: MCP_CIMD_REGISTRATION_POLICY.metadataProfile,
    }),
  ];
}
