import { createHash, randomUUID } from "node:crypto";
import { getOAuthProviderState } from "@better-auth/oauth-provider";
import prisma from "@ws-model-proxy/db";
import { env } from "@ws-model-proxy/env/server";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { decodeBasicCredentials } from "better-auth/oauth2";
import { isForceTwoFactorRequired } from "./force-two-factor-policy";
import { canonicalMcpResource } from "./mcp-config";
import { approvedScopes, consentAccepts, consentIssuedCode } from "./mcp-consent-level";
import { resolveConsentReference } from "./mcp-grant";
import {
  deviceLoginEnabled,
  invalidModelGrant,
  modelAccessSchema,
  recordModelConsent,
  requestModelGrantRevocation,
  requireLiveModelGrant,
  revokeModelGrant,
} from "./model-grant";
import { displayUserCode, MODEL_CLIENT_ID, MODEL_SCOPE, machineNameOf } from "./model-login-config";
import { ambiguousAuthorizeParameters, modelResourceError } from "./model-resource-policy";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function oauthPolicyError(error: string, description: string): APIError {
  return new APIError(
    "BAD_REQUEST",
    { error, error_description: description },
    { "cache-control": "no-store" },
  );
}

function parameters(value: unknown): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, entry] of Object.entries(record(value))) {
    if (typeof entry === "string") params.append(key, entry);
    else if (Array.isArray(entry))
      for (const item of entry) if (typeof item === "string") params.append(key, item);
  }
  return params;
}
/** Pinned provider 1.7.29: getStoredToken/defaultHasher are not exported.
 * Mirrors SHA-256/base64url without padding. No prefix or formatRefreshToken
 * is configured, so upstream decodeRefreshToken returns the raw token unchanged. */
export function oauthTokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}
function bindingOf(reference: string): string {
  return reference.startsWith("device:") ? reference : `consent:${reference}`;
}

export function modelOAuthPolicy({ baseUrl }: { baseUrl: string }) {
  return {
    id: "wsmp-model-oauth-policy",
    onRequest: async (request) => {
      const url = new URL(request.url);
      if (
        [
          "/api/auth/oauth2/token",
          "/api/auth/oauth2/revoke",
          "/api/auth/oauth2/introspect",
          "/api/auth/device/code",
        ].includes(url.pathname)
      ) {
        // Run before endpoint parsing: better-call keeps the last form value,
        // while provider client authentication ignores empty duplicates.
        const contentType = request.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim()
          .toLowerCase();
        let body: Record<string, unknown>;
        if (contentType === "application/x-www-form-urlencoded") {
          const params = new URLSearchParams(await request.clone().text());
          if (url.pathname === "/api/auth/device/code" && params.getAll("machine_name").length > 1)
            return {
              response: Response.json(
                {
                  error: "invalid_request",
                  error_description: "machine_name must be a single value.",
                },
                { status: 400, headers: { "cache-control": "no-store" } },
              ),
            };
          for (const key of [
            "client_id",
            "grant_type",
            "scope",
            "resource",
            "redirect_uri",
            "code_verifier",
            "token_type_hint",
            "token",
            "refresh_token",
            "code",
            "device_code",
            "client_secret",
            "client_assertion",
            "client_assertion_type",
          ]) {
            const values = params.getAll(key);
            if (values.length > 1 || values.some((value) => value !== value.trim()))
              return {
                response: Response.json(
                  {
                    error: "invalid_request",
                    error_description: "OAuth parameters must be single, unpadded values.",
                  },
                  { status: 400, headers: { "cache-control": "no-store" } },
                ),
              };
          }
          body = Object.fromEntries(params);
        } else if (contentType === "application/json") {
          try {
            body = record(await request.clone().json());
          } catch {
            return { response: Response.json({ error: "invalid_request" }, { status: 400 }) };
          }
          for (const key of [
            "client_id",
            "grant_type",
            "scope",
            "resource",
            "redirect_uri",
            "code_verifier",
            "token_type_hint",
            "token",
            "refresh_token",
            "code",
            "device_code",
          ]) {
            const value = body[key];
            if (value !== undefined && (typeof value !== "string" || value !== value.trim()))
              return { response: Response.json({ error: "invalid_request" }, { status: 400 }) };
          }
        } else return { response: Response.json({ error: "invalid_request" }, { status: 400 }) };
        // This built-in public client has exactly one authentication method:
        // client_id in the body. Never let Basic select it behind the hook.
        const authorization = request.headers.get("authorization");
        if (authorization && /^Basic +/i.test(authorization)) {
          let clientId: string;
          try {
            clientId = decodeURIComponent(
              Buffer.from(authorization.replace(/^Basic +/i, ""), "base64")
                .toString()
                .split(":")[0]!
                .replace(/\+/g, " "),
            );
          } catch {
            clientId = "";
          }
          if (clientId.trim() === MODEL_CLIENT_ID || body.client_id === MODEL_CLIENT_ID)
            return {
              response: Response.json(
                {
                  error: "invalid_request",
                  error_description: "Cockpit Code requires body client_id authentication.",
                },
                { status: 400 },
              ),
            };
        }
        return;
      }
      if (url.pathname !== "/api/auth/oauth2/authorize") return;
      let params: URLSearchParams;
      if (request.method === "GET") params = url.searchParams;
      else if (
        request.method === "POST" &&
        request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
          "application/x-www-form-urlencoded"
      ) {
        try {
          const form = await request.clone().formData();
          params = new URLSearchParams();
          for (const [key, value] of form) params.append(key, value.toString());
        } catch {
          return {
            response: Response.json(
              { error: "invalid_request" },
              { status: 400, headers: { "cache-control": "no-store" } },
            ),
          };
        }
      } else return;
      if (ambiguousAuthorizeParameters(params))
        return {
          response: Response.json(
            {
              error: "invalid_request",
              error_description:
                "Authorize parameters must be single values; client_id must be unpadded.",
            },
            { status: 400, headers: { "cache-control": "no-store" } },
          ),
        };
      if (params.getAll("resource").length > 1)
        return {
          response: Response.json(
            {
              error: "invalid_target",
              error_description: "Exactly one known resource is required.",
            },
            { status: 400, headers: { "cache-control": "no-store" } },
          ),
        };
      // Never sign a client-selected login identity, including for other clients.
      params.delete("wsmp_login_id");
      if (params.get("client_id") === MODEL_CLIENT_ID) {
        // Server-created, signed alongside the request. A new login always asks for consent.
        const prompt = params.get("prompt");
        params.delete("prompt");
        params.set("wsmp_login_id", randomUUID());
        params.set(
          "prompt",
          [...new Set([...(prompt ?? "").split(" ").filter(Boolean), "consent"])].join(" "),
        );
      }
      if (request.method === "GET") return { request: new Request(url, request) };
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      return { request: new Request(request, { headers, body: params.toString() }) };
    },
    hooks: {
      before: [
        {
          matcher: (ctx) =>
            [
              "/oauth2/authorize",
              "/oauth2/consent",
              "/oauth2/continue",
              "/oauth2/token",
              "/oauth2/revoke",
              "/device/code",
            ].includes(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            const body = record(ctx.body);
            const signed = (await getOAuthProviderState())?.query;
            if (ctx.path === "/device/code") {
              if (!(await deviceLoginEnabled()) || body.client_id !== MODEL_CLIENT_ID)
                throw oauthPolicyError(
                  "unauthorized_client",
                  "Device login is unavailable for this client.",
                );
              if (body.user_id !== undefined)
                throw oauthPolicyError("invalid_request", "user_id must not be supplied.");
              const parsed = parameters(body);
              if (
                ctx.request?.headers
                  .get("content-type")
                  ?.includes("application/x-www-form-urlencoded")
              ) {
                const raw = new URLSearchParams(await ctx.request.clone().text());
                // No duplicate resources, even identical ones.
                if (raw.getAll("resource").length !== 1)
                  throw oauthPolicyError(
                    "invalid_target",
                    "Exactly one model resource is required.",
                  );
              }
              const error = modelResourceError(parsed, baseUrl);
              if (error) throw oauthPolicyError(error, "Invalid model authorization request.");
            }
            if (signed || ctx.path === "/oauth2/authorize") {
              // Upstream getAuthorizationRequestParameters uses the body only for
              // a direct POST; continuations dispatch authorize using ctx.query.
              // A signed oauth_query must not mask different direct parameters.
              const settings = record(ctx).authorizeSettings;
              const directPost =
                ctx.method === "POST" &&
                (settings == null || record(settings).isAuthorize === true);
              const actual =
                ctx.path === "/oauth2/authorize"
                  ? parameters(directPost ? ctx.body : ctx.query)
                  : null;
              const params = signed ? new URLSearchParams(signed) : actual!;
              for (const candidate of [actual, signed ? params : null]) {
                if (!candidate) continue;
                if (ambiguousAuthorizeParameters(candidate))
                  throw oauthPolicyError("invalid_request", "Ambiguous authorize parameters.");
                const error = modelResourceError(candidate, baseUrl);
                if (error)
                  throw oauthPolicyError(
                    error,
                    "Exactly one known resource and its allowed scopes are required.",
                  );
              }
              if (ctx.path === "/oauth2/consent" && consentAccepts(body)) {
                const session = await getSessionFromCtx(ctx);
                if (
                  session &&
                  session.user.twoFactorEnabled !== true &&
                  (await isForceTwoFactorRequired())
                ) {
                  throw new APIError(
                    "FORBIDDEN",
                    {
                      error: "two_factor_required",
                      error_description: "Two-factor authentication setup is required.",
                    },
                    { "cache-control": "no-store" },
                  );
                }
              }
              if (
                params.get("client_id") === MODEL_CLIENT_ID &&
                ctx.path === "/oauth2/consent" &&
                consentAccepts(body)
              ) {
                if (!modelAccessSchema.safeParse(body.modelAccess).success)
                  throw oauthPolicyError("invalid_request", "Invalid modelAccess.");
                const scopes = approvedScopes(body, signed ?? null);
                if (
                  !scopes.includes(MODEL_SCOPE) ||
                  !scopes.includes("offline_access") ||
                  scopes.some((scope) => scope !== MODEL_SCOPE && scope !== "offline_access")
                )
                  throw oauthPolicyError(
                    "invalid_scope",
                    "Model grants require models:invoke and offline_access.",
                  );
              }
            }
            if (
              ctx.path === "/oauth2/token" &&
              body.grant_type === "authorization_code" &&
              typeof body.code === "string"
            ) {
              // The provider's consumed-code cleanup deletes tokens by code digest.
              // Tombstone their grant before losing the durable reference, so JWTs
              // and live realtime sessions stop too, even if replay names another client.
              const codeId = oauthTokenDigest(body.code);
              const adapter = ctx.context.adapter;
              ctx.context.adapter = {
                ...adapter,
                deleteMany: async (input) => {
                  if (
                    (input.model === "oauthAccessToken" || input.model === "oauthRefreshToken") &&
                    input.where?.some(
                      (condition) =>
                        condition.field === "authorizationCodeId" && condition.value === codeId,
                    )
                  ) {
                    if (input.model === "oauthRefreshToken") {
                      // A failed tombstone must retain the code → grant binding.
                      // Retry transient failures before allowing provider deletion.
                      for (let attempt = 0; ; attempt++) {
                        try {
                          const tokens = await prisma.oauthRefreshToken.findMany({
                            where: { clientId: MODEL_CLIENT_ID, authorizationCodeId: codeId },
                            select: { userId: true, referenceId: true },
                          });
                          const revoked = new Set<string>();
                          for (const token of tokens) {
                            if (!token.referenceId) continue;
                            const grant = await prisma.apiKey.findUnique({
                              where: { oauthBinding: bindingOf(token.referenceId) },
                              select: {
                                id: true,
                                userId: true,
                                oauthBinding: true,
                                expiresAt: true,
                              },
                            });
                            if (grant && grant.userId === token.userId && !revoked.has(grant.id)) {
                              // Persist intent before attempting the tombstone. A failed
                              // transaction must remain recoverable while tokens are live.
                              await requestModelGrantRevocation(grant);
                              await revokeModelGrant(grant.id, grant.userId);
                              revoked.add(grant.id);
                            }
                          }
                          break;
                        } catch {
                          if (attempt < 2) continue;
                          ctx.context.logger.error(
                            "Model authorization code replay revocation failed",
                          );
                          throw new Error("Model authorization code replay revocation failed");
                        }
                      }
                    }
                  }
                  return adapter.deleteMany(input);
                },
              };
            }
            if (
              ctx.path === "/oauth2/revoke" &&
              body.token_type_hint !== "access_token" &&
              typeof body.token === "string"
            ) {
              let clientId = body.client_id;
              // Assertion authentication can derive its client from the JWT's
              // sub/iss. Require an explicit id here so ownership is never skipped;
              // upstream verifies that it matches the authenticated assertion.
              if (body.client_assertion !== undefined && !clientId)
                throw oauthPolicyError(
                  "invalid_request",
                  "Refresh token revocation with client_assertion requires body client_id.",
                );
              const authorization = ctx.request?.headers.get("authorization");
              if (authorization && /^Basic +/i.test(authorization)) {
                try {
                  clientId = decodeBasicCredentials(authorization).clientId;
                } catch {
                  return; // Let upstream reject malformed client credentials.
                }
              }
              // Defense in depth: provider 1.7.29 now checks clientId before
              // invalidating a revoked token's family (1.7.18 did not). Keep
              // hiding foreign rows on this request's adapter so upstream still
              // authenticates first and treats them like unknowns even if an
              // upstream regression ever reintroduces cross-client invalidation.
              const adapter = ctx.context.adapter;
              ctx.context.adapter = {
                ...adapter,
                findOne: async <T>(input: Parameters<typeof adapter.findOne>[0]) => {
                  const row = await adapter.findOne<T>(input);
                  if (input.model === "oauthRefreshToken" && record(row).clientId !== clientId)
                    return null;
                  return row;
                },
              };
            }
            if (body.client_id !== MODEL_CLIENT_ID) {
              if (ctx.path === "/oauth2/token" && body.grant_type === "refresh_token") {
                const resource = canonicalMcpResource(baseUrl);
                const targets = parameters(body).getAll("resource");
                if (
                  body.resource !== undefined &&
                  (targets.length !== 1 || targets[0] !== resource)
                )
                  throw oauthPolicyError("invalid_target", "Exactly the MCP resource is required.");
                if (typeof body.refresh_token === "string") {
                  const refresh = await ctx.context.adapter.findOne<{ resources: string[] }>({
                    model: "oauthRefreshToken",
                    where: [{ field: "token", value: oauthTokenDigest(body.refresh_token) }],
                  });
                  if (refresh?.resources.length !== 1 || refresh.resources[0] !== resource)
                    throw oauthPolicyError("invalid_grant", "Invalid MCP refresh resources.");
                }
              }
              return;
            }
            if (
              ctx.path === "/oauth2/token" &&
              body.grant_type === "refresh_token" &&
              body.scope !== undefined
            ) {
              const scopes =
                typeof body.scope === "string" ? body.scope.split(" ").filter(Boolean) : [];
              if (
                !scopes.includes(MODEL_SCOPE) ||
                !scopes.includes("offline_access") ||
                scopes.some((scope) => scope !== MODEL_SCOPE && scope !== "offline_access")
              )
                throw oauthPolicyError(
                  "invalid_scope",
                  "Model grants require models:invoke and offline_access.",
                );
            }
            if (
              (ctx.path === "/oauth2/token" && body.grant_type === "refresh_token") ||
              ctx.path === "/oauth2/revoke"
            ) {
              const token = ctx.path === "/oauth2/token" ? body.refresh_token : body.token;
              if (typeof token !== "string") return;
              const refresh = await prisma.oauthRefreshToken.findUnique({
                where: { token: oauthTokenDigest(token) },
              });
              if (!refresh || refresh.clientId !== MODEL_CLIENT_ID || !refresh.referenceId) {
                if (ctx.path === "/oauth2/revoke") return ctx.json({});
                throw invalidModelGrant();
              }
              const binding = bindingOf(refresh.referenceId);
              const grant = await prisma.apiKey.findUnique({
                where: { oauthBinding: binding },
                select: { id: true, userId: true },
              });
              if (ctx.path === "/oauth2/revoke") {
                if (grant && grant.userId === refresh.userId)
                  await revokeModelGrant(grant.id, grant.userId);
                return ctx.json({});
              }
              if (
                refresh.revoked &&
                (!refresh.rotatedAt ||
                  !refresh.rotationReplayExpiresAt ||
                  refresh.rotationReplayExpiresAt.getTime() < Date.now())
              ) {
                if (grant && grant.userId === refresh.userId)
                  await revokeModelGrant(grant.id, grant.userId);
                throw invalidModelGrant();
              }
              if (refresh.expiresAt.getTime() <= Date.now()) {
                if (grant && grant.userId === refresh.userId)
                  await revokeModelGrant(grant.id, grant.userId);
                throw invalidModelGrant();
              }
              await requireLiveModelGrant(refresh.userId, binding); // also gates cached retry replies
              // Upstream's reuse fallback deletes by (client, user). Keep its
              // request-local adapter inside this login, including a race where
              // rotation occurs after the checks above.
              const adapter = ctx.context.adapter;
              ctx.context.adapter = {
                ...adapter,
                findMany: (input) =>
                  adapter.findMany(
                    input.model === "oauthRefreshToken"
                      ? {
                          ...input,
                          where: [
                            ...(input.where ?? []),
                            { field: "referenceId", value: refresh.referenceId! },
                          ],
                        }
                      : input,
                  ),
                deleteMany: async (input) => {
                  if (input.model === "oauthRefreshToken") {
                    if (grant && grant.userId === refresh.userId)
                      await revokeModelGrant(grant.id, grant.userId);
                    return adapter.deleteMany({
                      ...input,
                      where: [
                        ...(input.where ?? []),
                        { field: "referenceId", value: refresh.referenceId! },
                      ],
                    });
                  }
                  if (input.model === "oauthAccessToken") {
                    // Better Auth 1.7.29 invalidateRefreshFamily deletes oauthAccessToken
                    // rows directly by (clientId, userId, refreshId != null); scope to this
                    // login's referenceId so sibling cockpit-code logins stay isolated.
                    return adapter.deleteMany({
                      ...input,
                      where: [
                        ...(input.where ?? []),
                        { field: "referenceId", value: refresh.referenceId! },
                      ],
                    });
                  }
                  return adapter.deleteMany(input);
                },
              };
            }
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === "/oauth2/revoke",
          handler: createAuthMiddleware(async (ctx) => {
            const result = ctx.context.returned;
            if (!isAPIError(result) || result.statusCode !== 400) return;
            // Provider 1.7.29 still checks error.name === "BAD_REQUEST", but Better
            // Call names these "APIError". Restore its intended RFC 7009 no-op
            // only for token lookup failures, after client authentication.
            if (
              result.body?.error === "invalid_request" &&
              (result.body.error_description === "token not found" ||
                result.body.error_description === "refresh token revoked")
            )
              return new Response(null, {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            // Upstream uses 400 for body client authentication failures and 401
            // for Basic. Keep every invalid_client refusal at 401 on revoke.
            if (result.body?.error === "invalid_client")
              return Response.json(result.body, { status: 401, headers: result.headers });
          }),
        },
        {
          matcher: (ctx) => ctx.path === "/device/code" || ctx.path === "/oauth2/consent",
          handler: createAuthMiddleware(async (ctx) => {
            const result = record(ctx.context.returned);
            if (ctx.path === "/device/code") {
              if (typeof result.user_code !== "string" || result.error) return;
              const { verification_uri_complete: _complete, ...safe } = result;
              return ctx.json({ ...safe, user_code: displayUserCode(result.user_code) });
            }
            const query = (await getOAuthProviderState())?.query;
            const params = new URLSearchParams(query ?? "");
            if (
              params.get("client_id") !== MODEL_CLIENT_ID ||
              !consentAccepts(ctx.body) ||
              !consentIssuedCode(result)
            )
              return;
            const session = await getSessionFromCtx(ctx);
            if (!session) throw invalidModelGrant();
            const reference = await resolveConsentReference({
              context: session,
              secret: env.BETTER_AUTH_SECRET,
            });
            if (!reference) throw invalidModelGrant();
            try {
              await recordModelConsent({
                userId: session.user.id,
                sessionId: session.session.id,
                binding: `consent:${reference}`,
                machineName: machineNameOf(params.get("machine_name")),
                access: modelAccessSchema.parse(record(ctx.body).modelAccess),
                scopes: approvedScopes(ctx.body, query ?? null),
              });
            } catch (error) {
              // Withhold the code and forget the approval if its restrictions could not commit.
              await ctx.context.adapter.deleteMany({
                model: "oauthConsent",
                where: [
                  { field: "clientId", value: MODEL_CLIENT_ID },
                  { field: "userId", value: session.user.id },
                  { field: "referenceId", value: reference },
                ],
              });
              const badAccess = error instanceof APIError && error.status === "BAD_REQUEST";
              const twoFactorDenied = error instanceof APIError && error.status === "FORBIDDEN";
              const duplicate =
                error !== null &&
                typeof error === "object" &&
                "code" in error &&
                error.code === "P2002";
              if (!badAccess && !twoFactorDenied && !duplicate)
                console.error(
                  "[model-consent] grant write failed",
                  error instanceof Error ? error.name : typeof error,
                );
              // Better Auth after-hook errors otherwise inherit the endpoint's 200 status.
              return Response.json(
                {
                  error: twoFactorDenied
                    ? "two_factor_required"
                    : badAccess
                      ? "invalid_request"
                      : duplicate
                        ? "invalid_grant"
                        : "server_error",
                  error_description: twoFactorDenied
                    ? "Two-factor authentication setup is required."
                    : "Model authorization could not be recorded.",
                },
                {
                  status: twoFactorDenied ? 403 : badAccess || duplicate ? 400 : 500,
                  headers: { "cache-control": "no-store" },
                },
              );
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
