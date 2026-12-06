import { createHash } from "node:crypto";
import { mcp } from "@better-auth/mcp";
import { type BetterAuthPlugin, betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { decodeBasicCredentials } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
  BASE,
  fixture,
  MODEL_CLIENT_ID,
  REDIRECT,
  state,
  VERIFIER,
} from "./model-login.test-helper";

const { onMcpGrantRevoked } = await import("./mcp-grant");
const { modelOAuthPolicy, oauthTokenDigest } = await import("./model-oauth-policy");

const MCP_RESOURCE = `${BASE}/mcp`;
const MCP_SCOPE = "mcp:read offline_access";
const SECRET = "cross-client-revoke-regression-secret-at-least-32-chars";

function addMcpClient(
  memory: Record<string, Record<string, unknown>[]>,
  clientId: string,
  options: { secret?: string; authMethod?: "client_secret_basic" | "client_secret_post" } = {},
) {
  memory.oauthClient!.push({
    id: `${clientId}-row`,
    clientId,
    name: clientId,
    redirectUris: [REDIRECT],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    scopes: ["mcp:read", "offline_access"],
    tokenEndpointAuthMethod: options.secret
      ? (options.authMethod ?? "client_secret_basic")
      : "none",
    clientSecret: options.secret
      ? createHash("sha256").update(options.secret).digest("base64url")
      : null,
    applicationType: "native",
    requirePKCE: true,
    skipConsent: true,
    disabled: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  memory.oauthClientResource!.push({
    id: `${clientId}-resource`,
    clientId,
    resourceId: MCP_RESOURCE,
    createdAt: new Date(),
  });
}

function emptyMemory(): Record<string, Record<string, unknown>[]> {
  return Object.fromEntries(
    [
      "user",
      "session",
      "account",
      "verification",
      "oauthClient",
      "oauthClientAssertion",
      "oauthResource",
      "oauthClientResource",
      "oauthAccessToken",
      "oauthRefreshToken",
      "oauthConsent",
      "deviceCode",
      "jwks",
    ].map((model) => [model, []]),
  );
}

/**
 * Reproduces Better Auth 1.7.18's `revokeRefreshToken` flaw in isolation:
 * when a presented refresh token is already revoked, it invalidates the
 * caller's refresh family (`(callerClientId, token.userId)`) BEFORE checking
 * whether the token belongs to `callerClientId`.
 *
 * Mounting wsmp's `modelOAuthPolicy` alongside this plugin proves wsmp's
 * cross-client revoke guard protects foreign refresh families on its own,
 * independent of the upstream 1.7.29 fix.
 */
function legacy1718RevokePlugin(): BetterAuthPlugin {
  return {
    id: "legacy-1718-revoke-stub",
    schema: {
      oauthRefreshToken: {
        fields: {
          token: { type: "string", required: true, unique: true },
          clientId: { type: "string", required: true },
          userId: { type: "string", required: true },
          revoked: { type: "date", required: false },
          expiresAt: { type: "date", required: true },
          scopes: { type: "string[]", required: true },
        },
      },
    },
    endpoints: {
      legacyRevoke: createAuthEndpoint(
        "/oauth2/revoke",
        {
          method: "POST",
          body: z.object({
            token: z.string(),
            token_type_hint: z.string().optional(),
            client_id: z.string().optional(),
          }),
          metadata: {
            allowedMediaTypes: ["application/x-www-form-urlencoded", "application/json"],
          },
        },
        async (ctx) => {
          const authHeader = ctx.request?.headers.get("authorization");
          let clientId = ctx.body.client_id;
          if (authHeader && /^Basic +/i.test(authHeader)) {
            clientId = decodeBasicCredentials(authHeader).clientId;
          }
          if (!clientId) {
            throw new APIError("UNAUTHORIZED", {
              error: "invalid_client",
              error_description: "missing required credentials",
            });
          }
          const refreshToken = await ctx.context.adapter.findOne<{
            id: string;
            token: string;
            clientId: string;
            userId: string;
            revoked: Date | null;
          }>({
            model: "oauthRefreshToken",
            where: [{ field: "token", value: oauthTokenDigest(ctx.body.token) }],
          });
          if (!refreshToken) {
            throw new APIError("BAD_REQUEST", {
              error: "invalid_request",
              error_description: "token not found",
            });
          }
          // Exact 1.7.18 bug: unconditionally invalidates caller's family before ownership check.
          if (refreshToken.revoked) {
            await ctx.context.adapter.deleteMany({
              model: "oauthRefreshToken",
              where: [
                { field: "clientId", value: clientId },
                { field: "userId", value: refreshToken.userId },
              ],
            });
            throw new APIError("BAD_REQUEST", {
              error: "invalid_request",
              error_description: "refresh token revoked",
            });
          }
          if (refreshToken.clientId !== clientId) {
            throw new APIError("BAD_REQUEST", {
              error: "invalid_request",
              error_description: "token not found",
            });
          }
          await ctx.context.adapter.update({
            model: "oauthRefreshToken",
            where: [{ field: "id", value: refreshToken.id }],
            update: { revoked: new Date() },
          });
          return null;
        },
      ),
    },
  };
}

describe("cross-client refresh-token revoke leaves other clients' refresh families intact", () => {
  it.each([
    { authentication: "body" as const, hint: "refresh_token" as const },
    { authentication: "body" as const, hint: undefined },
    { authentication: "Basic" as const, hint: "refresh_token" as const },
    { authentication: "Basic" as const, hint: undefined },
  ])(
    "with both upstream 1.7.29 and wsmp guard ($authentication, hint=$hint): MCP-to-MCP and model-to-MCP revokes preserve every other family",
    async ({ authentication, hint }) => {
      const f = await fixture();
      const secretB = "mcp-b-secret";
      addMcpClient(state.memory, "mcp-client-a");
      addMcpClient(state.memory, "mcp-client-b", {
        secret: authentication === "Basic" ? secretB : undefined,
      });

      const authHeader =
        authentication === "Basic"
          ? `Basic ${Buffer.from(`mcp-client-b:${secretB}`).toString("base64")}`
          : undefined;

      const tokensA = await f.login({
        client_id: "mcp-client-a",
        resource: MCP_RESOURCE,
        scope: MCP_SCOPE,
        prompt: "consent",
      });
      let tokensB: Record<string, string>;
      if (authentication === "Basic") {
        const initB = await f.authorize({
          client_id: "mcp-client-b",
          resource: MCP_RESOURCE,
          scope: MCP_SCOPE,
          prompt: "consent",
        });
        expect(initB.status).toBe(302);
        const consentB = await f.auth.handler(
          new Request(`${BASE}/api/auth/oauth2/consent`, {
            method: "POST",
            headers: { "content-type": "application/json", cookie: f.cookie, origin: BASE },
            body: JSON.stringify({
              accept: true,
              oauth_query: new URL(initB.headers.get("location")!, BASE).searchParams.toString(),
            }),
          }),
        );
        expect(consentB.status).toBe(200);
        const codeB = new URL(((await consentB.json()) as { url: string }).url).searchParams.get(
          "code",
        )!;
        const exchangeB = await f.raw(
          "oauth2/token",
          new URLSearchParams({
            grant_type: "authorization_code",
            redirect_uri: REDIRECT,
            code_verifier: VERIFIER,
            code: codeB,
            resource: MCP_RESOURCE,
          }).toString(),
          undefined,
          authHeader,
        );
        tokensB = (await exchangeB.json()) as Record<string, string>;
        expect(exchangeB.status, JSON.stringify(tokensB)).toBe(200);
      } else {
        tokensB = await f.login({
          client_id: "mcp-client-b",
          resource: MCP_RESOURCE,
          scope: MCP_SCOPE,
          prompt: "consent",
        });
      }

      // Rotate client A so tokensA.refresh_token is marked revoked in storage.
      const rotA = await f.form("oauth2/token", {
        client_id: "mcp-client-a",
        grant_type: "refresh_token",
        refresh_token: tokensA.refresh_token!,
      });
      expect(rotA.status).toBe(200);
      const activeA = ((await rotA.json()) as { refresh_token: string }).refresh_token;

      // Also log in cockpit-code and rotate it so model-to-MCP and MCP-to-model
      // cross-client revokes are covered in the full stack.
      const modelTokens = await f.login();
      const rotModel = await f.form("oauth2/token", {
        client_id: MODEL_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: modelTokens.refresh_token!,
      });
      expect(rotModel.status).toBe(200);
      const activeModel = ((await rotModel.json()) as { refresh_token: string }).refresh_token;

      // Client B tries to revoke client A's and cockpit-code's revoked and active tokens.
      for (const presented of [
        tokensA.refresh_token!,
        activeA,
        modelTokens.refresh_token!,
        activeModel,
      ]) {
        const res = await f.raw(
          "oauth2/revoke",
          new URLSearchParams({
            token: presented,
            ...(hint ? { token_type_hint: hint } : {}),
            ...(authentication === "body" ? { client_id: "mcp-client-b" } : {}),
          }).toString(),
          undefined,
          authHeader,
        );
        expect(res.status).toBe(200);
      }

      // cockpit-code tries to revoke client A's revoked and active tokens.
      for (const presented of [tokensA.refresh_token!, activeA]) {
        const res = await f.form("oauth2/revoke", {
          token: presented,
          client_id: MODEL_CLIENT_ID,
          ...(hint ? { token_type_hint: hint } : {}),
        });
        expect(res.status).toBe(200);
      }

      // All three clients' refresh families and cockpit-code's grant remain intact.
      const refreshB = await f.raw(
        "oauth2/token",
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokensB.refresh_token!,
          ...(authentication === "body" ? { client_id: "mcp-client-b" } : {}),
        }).toString(),
        undefined,
        authHeader,
      );
      expect(refreshB.status).toBe(200);

      const refreshA = await f.form("oauth2/token", {
        client_id: "mcp-client-a",
        grant_type: "refresh_token",
        refresh_token: activeA,
      });
      expect(refreshA.status).toBe(200);

      const refreshModel = await f.form("oauth2/token", {
        client_id: MODEL_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: activeModel,
      });
      expect(refreshModel.status).toBe(200);
      expect(state.grants.every((grant) => grant.revokedAt === null)).toBe(true);
    },
  );

  it("with both upstream 1.7.29 and wsmp guard: covers client_secret_post, URL-encoded Basic, unknown/access_token hints, and client_assertion without client_id", async () => {
    const f = await fixture();
    const postSecret = "mcp-post-secret";
    const encodedClientId = "mcp client+b";
    const encodedSecret = "secret+with space";
    addMcpClient(state.memory, "mcp-victim");
    addMcpClient(state.memory, "mcp-post-caller", {
      secret: postSecret,
      authMethod: "client_secret_post",
    });
    addMcpClient(state.memory, encodedClientId, {
      secret: encodedSecret,
      authMethod: "client_secret_basic",
    });

    const victim = await f.login({
      client_id: "mcp-victim",
      resource: MCP_RESOURCE,
      scope: MCP_SCOPE,
      prompt: "consent",
    });
    const rotVictim = await f.form("oauth2/token", {
      client_id: "mcp-victim",
      grant_type: "refresh_token",
      refresh_token: victim.refresh_token!,
    });
    expect(rotVictim.status).toBe(200);
    const activeVictim = ((await rotVictim.json()) as { refresh_token: string }).refresh_token;

    const exchangeWith = async (
      clientId: string,
      extraForm: Record<string, string>,
      authorization?: string,
    ) => {
      const init = await f.authorize({
        client_id: clientId,
        resource: MCP_RESOURCE,
        scope: MCP_SCOPE,
        prompt: "consent",
      });
      expect(init.status).toBe(302);
      const consent = await f.auth.handler(
        new Request(`${BASE}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: f.cookie, origin: BASE },
          body: JSON.stringify({
            accept: true,
            oauth_query: new URL(init.headers.get("location")!, BASE).searchParams.toString(),
          }),
        }),
      );
      expect(consent.status).toBe(200);
      const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get(
        "code",
      )!;
      const res = await f.raw(
        "oauth2/token",
        new URLSearchParams({
          grant_type: "authorization_code",
          redirect_uri: REDIRECT,
          code_verifier: VERIFIER,
          code,
          resource: MCP_RESOURCE,
          ...extraForm,
        }).toString(),
        undefined,
        authorization,
      );
      const tokens = (await res.json()) as Record<string, string>;
      expect(res.status, JSON.stringify(tokens)).toBe(200);
      return tokens;
    };

    const postTokens = await exchangeWith("mcp-post-caller", {
      client_id: "mcp-post-caller",
      client_secret: postSecret,
    });
    const encodedBasic = `Basic ${Buffer.from(
      `${encodeURIComponent(encodedClientId).replace(/%20/g, "+")}:${encodeURIComponent(encodedSecret).replace(/%20/g, "+")}`,
    ).toString("base64")}`;
    const basicTokens = await exchangeWith(encodedClientId, {}, encodedBasic);

    // client_secret_post with an unknown hint falls through to the guarded refresh path (200).
    const unknownHintRes = await f.form("oauth2/revoke", {
      token: victim.refresh_token!,
      token_type_hint: "custom_unknown_hint",
      client_id: "mcp-post-caller",
      client_secret: postSecret,
    });
    expect(unknownHintRes.status).toBe(200);

    // Negative control: token_type_hint=access_token checks only access tokens (400 Invalid access
    // token under Better Auth 1.7.29) and never touches refresh tokens.
    const accessHintRes = await f.form("oauth2/revoke", {
      token: victim.refresh_token!,
      token_type_hint: "access_token",
      client_id: "mcp-post-caller",
      client_secret: postSecret,
    });
    expect(accessHintRes.status).toBe(400);
    expect(await accessHintRes.json()).toMatchObject({
      error: "invalid_request",
      error_description: "Invalid access token",
    });

    // URL-encoded Basic client credentials presenting victim's revoked token.
    const encodedRes = await f.raw(
      "oauth2/revoke",
      new URLSearchParams({
        token: victim.refresh_token!,
        token_type_hint: "refresh_token",
      }).toString(),
      undefined,
      encodedBasic,
    );
    expect(encodedRes.status).toBe(200);

    // client_assertion without explicit body client_id is rejected before upstream revoke.
    const assertionNoClientId = await f.form("oauth2/revoke", {
      token: victim.refresh_token!,
      client_assertion: "eyJhbGciOiJFUzI1NiJ9.e30.sig",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    });
    expect(assertionNoClientId.status).toBe(400);
    expect(await assertionNoClientId.json()).toMatchObject({ error: "invalid_request" });

    // Every client's active refresh family remains usable.
    expect(
      (
        await f.form("oauth2/token", {
          client_id: "mcp-victim",
          grant_type: "refresh_token",
          refresh_token: activeVictim,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.form("oauth2/token", {
          client_id: "mcp-post-caller",
          client_secret: postSecret,
          grant_type: "refresh_token",
          refresh_token: postTokens.refresh_token!,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.raw(
          "oauth2/token",
          new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: basicTokens.refresh_token!,
          }).toString(),
          undefined,
          encodedBasic,
        )
      ).status,
    ).toBe(200);
  });

  it.each([
    { authentication: "body" as const, hint: "refresh_token" as const },
    { authentication: "body" as const, hint: undefined },
    { authentication: "Basic" as const, hint: "refresh_token" as const },
    { authentication: "Basic" as const, hint: undefined },
  ])(
    "with upstream 1.7.29 alone (no wsmp modelOAuthPolicy guard, $authentication, hint=$hint): foreign revoked token leaves target client family intact",
    async ({ authentication, hint }) => {
      const memory = emptyMemory();
      const auth = betterAuth({
        baseURL: BASE,
        secret: SECRET,
        database: memoryAdapter(memory),
        emailAndPassword: { enabled: true },
        plugins: [
          jwt({ disableSettingJwtHeader: true }),
          mcp({
            resource: MCP_RESOURCE,
            loginPage: "/en-US/mcp-login",
            consentPage: "/en-US/mcp-consent",
            scopes: ["mcp:read", "offline_access"],
            grantTypes: ["authorization_code", "refresh_token"],
            storeTokens: "hashed",
            enforcePerClientResources: true,
          }),
        ],
        logger: { disabled: true },
      });
      await auth.$context;

      const secretB = "upstream-only-b-secret";
      addMcpClient(memory, "upstream-client-a");
      addMcpClient(memory, "upstream-client-b", {
        secret: authentication === "Basic" ? secretB : undefined,
      });

      const signup = await auth.api.signUpEmail({
        body: {
          name: "Upstream Only",
          email: "upstream-only@example.test",
          password: "password-1234",
        },
        asResponse: true,
      });
      expect(signup.status).toBe(200);
      const cookie = signup.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");

      const postForm = (path: string, body: Record<string, string>, authorization?: string) =>
        auth.handler(
          new Request(`${BASE}/api/auth/${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              ...(authorization ? { authorization } : {}),
            },
            body: new URLSearchParams(body).toString(),
          }),
        );

      const loginClient = async (clientId: string, authorization?: string) => {
        const authorizeRes = await auth.handler(
          new Request(
            `${BASE}/api/auth/oauth2/authorize?${new URLSearchParams({
              response_type: "code",
              client_id: clientId,
              redirect_uri: REDIRECT,
              scope: MCP_SCOPE,
              resource: MCP_RESOURCE,
              code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
              code_challenge_method: "S256",
              state: `st-${clientId}`,
            })}`,
            { headers: { cookie } },
          ),
        );
        expect(authorizeRes.status).toBe(302);
        const code = new URL(authorizeRes.headers.get("location")!).searchParams.get("code")!;
        const tokenRes = await postForm(
          "oauth2/token",
          {
            grant_type: "authorization_code",
            ...(authorization ? {} : { client_id: clientId }),
            redirect_uri: REDIRECT,
            code_verifier: VERIFIER,
            code,
            resource: MCP_RESOURCE,
          },
          authorization,
        );
        const body = (await tokenRes.json()) as { refresh_token: string };
        expect(tokenRes.status, JSON.stringify(body)).toBe(200);
        return body.refresh_token;
      };

      const authHeaderB =
        authentication === "Basic"
          ? `Basic ${Buffer.from(`upstream-client-b:${secretB}`).toString("base64")}`
          : undefined;

      const refreshA1 = await loginClient("upstream-client-a");
      const refreshB1 = await loginClient("upstream-client-b", authHeaderB);

      // Rotate client A so refreshA1 is revoked.
      const rotA = await postForm("oauth2/token", {
        client_id: "upstream-client-a",
        grant_type: "refresh_token",
        refresh_token: refreshA1,
      });
      expect(rotA.status).toBe(200);
      const refreshA2 = ((await rotA.json()) as { refresh_token: string }).refresh_token;

      // Cross-client revoke: client B submits client A's revoked and active tokens.
      for (const presented of [refreshA1, refreshA2]) {
        await postForm(
          "oauth2/revoke",
          {
            token: presented,
            ...(hint ? { token_type_hint: hint } : {}),
            ...(authentication === "body" ? { client_id: "upstream-client-b" } : {}),
          },
          authHeaderB,
        );
      }

      // Neither client's refresh family was invalidated.
      const rotB = await postForm(
        "oauth2/token",
        {
          grant_type: "refresh_token",
          refresh_token: refreshB1,
          ...(authentication === "body" ? { client_id: "upstream-client-b" } : {}),
        },
        authHeaderB,
      );
      expect(rotB.status).toBe(200);
      const refreshB2 = ((await rotB.json()) as { refresh_token: string }).refresh_token;

      const rotA2 = await postForm("oauth2/token", {
        client_id: "upstream-client-a",
        grant_type: "refresh_token",
        refresh_token: refreshA2,
      });
      expect(rotA2.status).toBe(200);

      // Control: same-client revoke of client B's own revoked token DOES wipe client B's family
      // while still leaving client A intact.
      await postForm(
        "oauth2/revoke",
        {
          token: refreshB1,
          token_type_hint: "refresh_token",
          ...(authentication === "body" ? { client_id: "upstream-client-b" } : {}),
        },
        authHeaderB,
      );
      const afterSelfWipe = await postForm(
        "oauth2/token",
        {
          grant_type: "refresh_token",
          refresh_token: refreshB2,
          ...(authentication === "body" ? { client_id: "upstream-client-b" } : {}),
        },
        authHeaderB,
      );
      expect(afterSelfWipe.status).toBe(400);
      expect(memory.oauthRefreshToken!.some((row) => row.clientId === "upstream-client-a")).toBe(
        true,
      );
    },
  );

  it.each([
    { authentication: "body" as const, hint: "refresh_token" as const },
    { authentication: "body" as const, hint: undefined },
    { authentication: "Basic" as const, hint: "refresh_token" as const },
    { authentication: "Basic" as const, hint: undefined },
  ])(
    "with wsmp guard alone (simulated 1.7.18 upstream revoke, $authentication, hint=$hint): foreign revoked token leaves target client family intact",
    async ({ authentication, hint }) => {
      const memory = emptyMemory();
      const auth = betterAuth({
        baseURL: BASE,
        secret: SECRET,
        database: memoryAdapter(memory),
        plugins: [legacy1718RevokePlugin(), modelOAuthPolicy({ baseUrl: BASE })],
        logger: { disabled: true },
      });
      await auth.$context;

      const userId = "user-guard-alone";
      const future = new Date(Date.now() + 3_600_000);
      memory.oauthRefreshToken!.push(
        {
          id: "row-a-revoked",
          token: oauthTokenDigest("token-a-revoked"),
          clientId: MODEL_CLIENT_ID,
          userId,
          revoked: new Date(Date.now() - 60_000),
          expiresAt: future,
          scopes: ["models:invoke", "offline_access"],
        },
        {
          id: "row-a-active",
          token: oauthTokenDigest("token-a-active"),
          clientId: MODEL_CLIENT_ID,
          userId,
          revoked: null,
          expiresAt: future,
          scopes: ["models:invoke", "offline_access"],
        },
        {
          id: "row-b-revoked",
          token: oauthTokenDigest("token-b-revoked"),
          clientId: "mcp-target-client",
          userId,
          revoked: new Date(Date.now() - 60_000),
          expiresAt: future,
          scopes: ["mcp:read", "offline_access"],
        },
        {
          id: "row-b-active",
          token: oauthTokenDigest("token-b-active"),
          clientId: "mcp-target-client",
          userId,
          revoked: null,
          expiresAt: future,
          scopes: ["mcp:read", "offline_access"],
        },
      );

      const authHeader =
        authentication === "Basic"
          ? `Basic ${Buffer.from("mcp-target-client:some-secret").toString("base64")}`
          : undefined;

      for (const presented of ["token-a-revoked", "token-a-active"]) {
        const res = await auth.handler(
          new Request(`${BASE}/api/auth/oauth2/revoke`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              ...(authHeader ? { authorization: authHeader } : {}),
            },
            body: new URLSearchParams({
              token: presented,
              ...(hint ? { token_type_hint: hint } : {}),
              ...(authentication === "body" ? { client_id: "mcp-target-client" } : {}),
            }).toString(),
          }),
        );
        expect(res.status).toBe(200);
      }

      // Guard hid foreign rows from the 1.7.18 handler: both active families remain untouched.
      expect(
        memory.oauthRefreshToken!.find((row) => row.id === "row-b-active")?.revoked,
      ).toBeNull();
      expect(
        memory.oauthRefreshToken!.find((row) => row.id === "row-a-active")?.revoked,
      ).toBeNull();

      // Control: presenting client B's own revoked token still reaches the handler and wipes
      // client B's family without touching client A.
      const selfRevoke = await auth.handler(
        new Request(`${BASE}/api/auth/oauth2/revoke`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            ...(authHeader ? { authorization: authHeader } : {}),
          },
          body: new URLSearchParams({
            token: "token-b-revoked",
            ...(hint ? { token_type_hint: hint } : {}),
            ...(authentication === "body" ? { client_id: "mcp-target-client" } : {}),
          }).toString(),
        }),
      );
      expect(selfRevoke.status).toBe(200);
      expect(memory.oauthRefreshToken!.some((row) => row.clientId === "mcp-target-client")).toBe(
        false,
      );
      expect(
        memory.oauthRefreshToken!.find((row) => row.id === "row-a-active")?.revoked,
      ).toBeNull();
    },
  );

  it.each(["refresh_token", undefined] as const)(
    "with wsmp guard alone (simulated 1.7.18 upstream revoke, target=cockpit-code, hint=%s): foreign revoked MCP token leaves cockpit-code grant and family intact",
    async (hint) => {
      state.memory = emptyMemory();
      state.grants = [
        {
          id: "model-grant-1",
          kind: "OAUTH",
          userId: "user-model-guard",
          oauthClientId: MODEL_CLIENT_ID,
          oauthBinding: "consent:ref-model-1",
          revokedAt: null,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      ];
      const auth = betterAuth({
        baseURL: BASE,
        secret: SECRET,
        database: memoryAdapter(state.memory),
        plugins: [legacy1718RevokePlugin(), modelOAuthPolicy({ baseUrl: BASE })],
        logger: { disabled: true },
      });
      await auth.$context;

      const userId = "user-model-guard";
      const future = new Date(Date.now() + 3_600_000);
      state.memory.oauthRefreshToken!.push(
        {
          id: "mcp-revoked",
          token: oauthTokenDigest("mcp-token-revoked"),
          clientId: "mcp-other-client",
          userId,
          revoked: new Date(Date.now() - 60_000),
          expiresAt: future,
          scopes: ["mcp:read", "offline_access"],
        },
        {
          id: "model-active",
          token: oauthTokenDigest("model-token-active"),
          clientId: MODEL_CLIENT_ID,
          userId,
          referenceId: "ref-model-1",
          revoked: null,
          expiresAt: future,
          scopes: ["models:invoke", "offline_access"],
        },
      );

      const res = await auth.handler(
        new Request(`${BASE}/api/auth/oauth2/revoke`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token: "mcp-token-revoked",
            client_id: MODEL_CLIENT_ID,
            ...(hint ? { token_type_hint: hint } : {}),
          }).toString(),
        }),
      );
      expect(res.status).toBe(200);
      expect(state.grants[0]?.revokedAt).toBeNull();
      expect(
        state.memory.oauthRefreshToken!.find((row) => row.id === "model-active")?.revoked,
      ).toBeNull();
    },
  );

  it("tombstones the MCP grant and fires onMcpGrantRevoked when an MCP client revokes its own refresh token", async () => {
    const f = await fixture();
    addMcpClient(state.memory, "mcp-self-revoke");
    const tokens = await f.login({
      client_id: "mcp-self-revoke",
      resource: MCP_RESOURCE,
      scope: MCP_SCOPE,
      prompt: "consent",
    });
    expect(state.memory.mcpGrant).toHaveLength(1);
    const grantId = String(state.memory.mcpGrant![0]!.id);
    expect(state.memory.mcpGrant![0]!.revokedAt).toBeNull();

    const revoked: string[] = [];
    const off = onMcpGrantRevoked((event) => {
      revoked.push(event.grantId);
    });
    try {
      const res = await f.form("oauth2/revoke", {
        client_id: "mcp-self-revoke",
        token: tokens.refresh_token!,
        token_type_hint: "refresh_token",
      });
      expect(res.status).toBe(200);
    } finally {
      off();
    }
    expect(state.memory.mcpGrant![0]!.revokedAt).toBeInstanceOf(Date);
    expect(revoked).toEqual([grantId]);
  });

  it("tombstones the MCP grant on authorization-code replay even for JWT-only grants without offline_access", async () => {
    const f = await fixture();
    addMcpClient(state.memory, "mcp-jwt-only");
    const tokens = await f.login({
      client_id: "mcp-jwt-only",
      resource: MCP_RESOURCE,
      scope: "mcp:read",
      prompt: "consent",
    });
    expect(tokens.refresh_token).toBeUndefined();
    expect(state.memory.oauthAccessToken).toHaveLength(0);
    expect(state.memory.oauthRefreshToken).toHaveLength(0);
    expect(state.memory.mcpGrant).toHaveLength(1);
    const grantId = String(state.memory.mcpGrant![0]!.id);
    expect(state.memory.mcpGrant![0]!.revokedAt).toBeNull();

    const revoked: string[] = [];
    const off = onMcpGrantRevoked((event) => {
      revoked.push(event.grantId);
    });
    try {
      const replay = await f.form("oauth2/token", {
        grant_type: "authorization_code",
        client_id: "mcp-jwt-only",
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
        code: tokens.authorizationCode,
        resource: MCP_RESOURCE,
      });
      expect(replay.status).toBe(400);
    } finally {
      off();
    }
    expect(state.memory.mcpGrant![0]!.revokedAt).toBeInstanceOf(Date);
    expect(revoked).toEqual([grantId]);
  });
});
