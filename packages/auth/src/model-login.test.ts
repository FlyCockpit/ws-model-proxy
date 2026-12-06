import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BASE,
  DEVICE_GRANT_TYPE,
  fixture,
  MODEL_CLIENT_ID,
  MODEL_SCOPES,
  REDIRECT,
  state,
  VERIFIER,
} from "./model-login.test-helper";

// The shared fixture registers the memory database mock before these modules load.
const { default: prisma } = await import("@ws-model-proxy/db");
const { revokeUserCredentials } = await import("./credential-revocation");
const { seedModelClient } = await import("./model-client");
const { issueModelGrantClaims, modelRevocationMarkerId, onModelGrantRevoked } = await import(
  "./model-grant"
);
const { modelOAuthPolicy } = await import("./model-oauth-policy");

beforeEach(() => vi.clearAllMocks());

describe("model login through the installed OAuth provider", () => {
  it.each(["GET", "POST"])(
    "%s auth hook refuses duplicate authorize inputs and padded client ids without the server guard",
    async (method) => {
      const f = await fixture();
      const base = new URLSearchParams({
        response_type: "code",
        client_id: MODEL_CLIENT_ID,
        scope: MODEL_SCOPES.join(" "),
        resource: `${BASE}/v1`,
        redirect_uri: REDIRECT,
        code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
        code_challenge_method: "S256",
        machine_name: "laptop",
        prompt: "consent",
        state: "opaque",
        wsmp_login_id: "attacker",
      });
      const cases: URLSearchParams[] = [];
      for (const key of [...base.keys()].filter((key) => key !== "wsmp_login_id")) {
        const params = new URLSearchParams(base);
        params.append(key, base.get(key)!);
        cases.push(params);
      }
      for (const ids of [
        ["other", MODEL_CLIENT_ID],
        [MODEL_CLIENT_ID, "other"],
      ]) {
        const params = new URLSearchParams(base);
        params.delete("client_id");
        for (const id of ids) params.append("client_id", id);
        cases.push(params);
      }
      for (const id of [" cockpit-code", "cockpit-code ", " other "]) {
        const params = new URLSearchParams(base);
        params.set("client_id", id);
        cases.push(params);
      }
      for (const params of cases) {
        const response = await f.auth.handler(
          new Request(`${BASE}/api/auth/oauth2/authorize${method === "GET" ? `?${params}` : ""}`, {
            method,
            headers: {
              cookie: f.cookie,
              origin: BASE,
              ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
            },
            ...(method === "POST" ? { body: params } : {}),
          }),
        );
        expect(response.status, params.toString()).toBe(400);
        expect(response.headers.get("location")).toBeNull();
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toMatchObject({
          error: params.getAll("resource").length > 1 ? "invalid_target" : "invalid_request",
        });
      }
      expect(state.grants).toHaveLength(0);
    },
  );
  it.each(["GET", "POST"])(
    "%s signs only a server-created login id and forces consent",
    async (method) => {
      const f = await fixture();
      const initial = await f.authorize();
      const params = new URL(initial.headers.get("location")!, BASE).searchParams;
      params.delete("sig");
      params.set("wsmp_login_id", "attacker-first");
      params.append("wsmp_login_id", "attacker-last");
      params.delete("prompt");
      const response = await f.auth.handler(
        new Request(`${BASE}/api/auth/oauth2/authorize${method === "GET" ? `?${params}` : ""}`, {
          method,
          headers: {
            cookie: f.cookie,
            origin: BASE,
            ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
          },
          ...(method === "POST" ? { body: params } : {}),
        }),
      );
      expect(response.status).toBe(302);
      const signed = new URL(response.headers.get("location")!, BASE);
      expect(signed.pathname).toBe("/en-US/mcp-consent");
      expect(signed.searchParams.getAll("wsmp_login_id")).toEqual([
        expect.stringMatching(/^[0-9a-f-]{36}$/),
      ]);
      expect(signed.searchParams.get("prompt")).toBe("consent");
    },
  );
  it.each(["GET", "POST"])(
    "%s strips client-supplied login ids even for an MCP client",
    async (method) => {
      const params = new URLSearchParams({ client_id: "mcp-client", wsmp_login_id: "first" });
      params.append("wsmp_login_id", "last");
      const result = await modelOAuthPolicy({ baseUrl: BASE }).onRequest(
        new Request(`${BASE}/api/auth/oauth2/authorize${method === "GET" ? `?${params}` : ""}`, {
          method,
          ...(method === "POST"
            ? { headers: { "content-type": "application/x-www-form-urlencoded" }, body: params }
            : {}),
        }),
      );
      expect(result && "request" in result).toBe(true);
      if (!result || !("request" in result) || !result.request) throw new Error("Missing rewrite");
      const rewritten =
        method === "GET"
          ? new URL(result.request.url).searchParams
          : new URLSearchParams(await result.request.text());
      expect(rewritten.has("wsmp_login_id")).toBe(false);
    },
  );
  it.each(["GET", "POST"])(
    "%s authorize refuses incomplete model scopes before a code (and an untraceable replay) can exist",
    async (method) => {
      const f = await fixture();
      const initial = await f.authorize();
      const params = new URL(initial.headers.get("location")!, BASE).searchParams;
      params.delete("sig");
      const verifications = [...state.memory.verification!];
      for (const scope of [
        "models:invoke",
        "offline_access",
        "",
        "models:invoke offline_access mcp:read",
      ]) {
        params.set("scope", scope);
        const response =
          method === "GET"
            ? await f.authorize({ scope })
            : await f.auth.handler(
                new Request(`${BASE}/api/auth/oauth2/authorize`, {
                  method: "POST",
                  headers: {
                    cookie: f.cookie,
                    origin: BASE,
                    "content-type": "application/x-www-form-urlencoded",
                  },
                  body: params,
                }),
              );
        expect(response.status, scope).toBe(400);
        expect(response.headers.get("location")).toBeNull();
        expect(await response.json()).toMatchObject({ error: "invalid_scope" });
      }
      expect(state.grants).toHaveLength(0);
      expect(state.memory.oauthRefreshToken).toHaveLength(0);
      expect(state.memory.verification).toEqual(verifications);
    },
  );
  it.each(["models:invoke", "offline_access", "", "models:invoke offline_access mcp:read"])(
    "refuses device issuance and consent narrowing to %j with invalid_scope",
    async (scope) => {
      const f = await fixture();
      const device = await f.form("device/code", {
        client_id: MODEL_CLIENT_ID,
        resource: `${BASE}/v1`,
        scope,
      });
      expect(device.status).toBe(400);
      expect(await device.json()).toMatchObject({ error: "invalid_scope" });
      expect(state.memory.deviceCode).toHaveLength(0);
      const initial = await f.authorize();
      const oauth_query = new URL(initial.headers.get("location")!, BASE).searchParams.toString();
      const consent = await f.auth.handler(
        new Request(`${BASE}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: { cookie: f.cookie, origin: BASE, "content-type": "application/json" },
          body: JSON.stringify({
            accept: true,
            oauth_query,
            scope,
            modelAccess: { poolIds: null, expiresInDays: 90 },
          }),
        }),
      );
      expect(consent.status).toBe(400);
      expect(await consent.json()).toMatchObject({ error: "invalid_scope" });
      expect(state.grants).toHaveLength(0);
      expect(state.memory.oauthRefreshToken).toHaveLength(0);
    },
  );
  it.each([
    { resource: `${BASE}/mcp`, error: "invalid_scope" },
    { scope: "mcp:read", error: "invalid_scope" },
    { resource: "https://foreign.example.test/v1", error: "invalid_target" },
  ])(
    "direct authorize POST validates the real body alongside signed oauth_query: %j",
    async ({ error, ...extra }) => {
      const f = await fixture();
      const initial = await f.authorize();
      const signed = new URL(initial.headers.get("location")!, BASE).searchParams;
      const body = new URLSearchParams(signed);
      body.set("oauth_query", signed.toString());
      for (const [key, value] of Object.entries(extra)) if (value) body.set(key, value);
      const response = await f.auth.handler(
        new Request(`${BASE}/api/auth/oauth2/authorize`, {
          method: "POST",
          headers: {
            cookie: f.cookie,
            origin: BASE,
            "content-type": "application/x-www-form-urlencoded",
          },
          body,
        }),
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.json()).toMatchObject({ error });
      expect(state.grants).toHaveLength(0);
    },
  );
  it.each(["lookup", "revoke"])(
    "code replay retries a transient grant %s failure and notifies revocation listeners",
    async (failure) => {
      const f = await fixture();
      const first = await f.login();
      const sibling = await f.login();
      const context = await f.auth.$context;
      const logged = vi.spyOn(context.logger, "error");
      const codeId = createHash("sha256").update(first.authorizationCode!).digest("base64url");
      // JWTs are normally stateless; also exercise cleanup of a persisted access row.
      state.memory.oauthAccessToken!.push({
        id: "persisted-access",
        clientId: MODEL_CLIENT_ID,
        authorizationCodeId: codeId,
      });
      if (failure === "lookup")
        vi.mocked(prisma.oauthRefreshToken.findMany).mockRejectedValueOnce(
          new Error("secret-database-detail"),
        );
      else
        vi.mocked(prisma.$transaction).mockRejectedValueOnce(new Error("secret-database-detail"));
      const ended = vi.fn();
      const unsubscribe = onModelGrantRevoked(ended);
      try {
        const response = await f.form("oauth2/token", {
          grant_type: "authorization_code",
          client_id: MODEL_CLIENT_ID,
          code: first.authorizationCode,
          code_verifier: VERIFIER,
          redirect_uri: REDIRECT,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_grant" });
        expect(state.grants[0]?.revokedAt).toBeInstanceOf(Date);
        expect(ended).toHaveBeenCalledExactlyOnceWith({
          userId: state.grants[0]?.userId,
          apiKeyId: state.grants[0]?.id,
        });
      } finally {
        unsubscribe();
      }
      expect(state.memory.oauthAccessToken).toHaveLength(0);
      expect(state.memory.oauthRefreshToken).toHaveLength(1);
      expect(logged).not.toHaveBeenCalled();
      expect(JSON.stringify(logged.mock.calls)).not.toContain("secret-database-detail");
      expect(state.memory.oauthRefreshToken![0]?.token).toBe(
        createHash("sha256").update(sibling.refresh_token!).digest("base64url"),
      );
    },
  );
  it.each([MODEL_CLIENT_ID, "another-client"])(
    "authorization-code replay under %s tombstones only the Cockpit grant and notifies listeners",
    async (clientId) => {
      const f = await fixture();
      const first = await f.login();
      const sibling = await f.login();
      state.memory.oauthClient!.push({
        ...state.memory.oauthClient![0],
        id: "another-client-row",
        clientId: "another-client",
      });
      // Both the rotated predecessor and its successor retain the code digest.
      expect(
        (
          await f.form("oauth2/token", {
            grant_type: "refresh_token",
            client_id: MODEL_CLIENT_ID,
            refresh_token: first.refresh_token!,
          })
        ).status,
      ).toBe(200);
      const ended = vi.fn();
      const unsubscribe = onModelGrantRevoked(ended);
      try {
        const response = await f.form("oauth2/token", {
          grant_type: "authorization_code",
          client_id: clientId,
          code: first.authorizationCode,
          code_verifier: VERIFIER,
          redirect_uri: REDIRECT,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_grant" });
        expect(state.grants[0]?.revokedAt).toBeInstanceOf(Date);
        expect(state.grants[1]?.revokedAt).toBeNull();
        expect(ended).toHaveBeenCalledExactlyOnceWith({
          userId: state.grants[0]?.userId,
          apiKeyId: state.grants[0]?.id,
        });
        expect(state.memory.oauthRefreshToken).toHaveLength(1);
        expect(state.memory.oauthRefreshToken![0]?.token).toBe(
          createHash("sha256").update(sibling.refresh_token!).digest("base64url"),
        );
        expect(
          (
            await f.form("oauth2/token", {
              grant_type: "refresh_token",
              client_id: MODEL_CLIENT_ID,
              refresh_token: first.refresh_token!,
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await f.form("oauth2/token", {
              grant_type: "refresh_token",
              client_id: MODEL_CLIENT_ID,
              refresh_token: sibling.refresh_token!,
            })
          ).status,
        ).toBe(200);
      } finally {
        unsubscribe();
      }
    },
  );
  it("seeds only the model resource, preserves registration ceilings, and separates browser logins", async () => {
    const f = await fixture();
    await seedModelClient(BASE);
    expect(state.memory.oauthClient).toHaveLength(1);
    expect(state.memory.oauthClientResource).toMatchObject([
      { clientId: MODEL_CLIENT_ID, resourceId: `${BASE}/v1` },
    ]);
    const client = state.memory.oauthClient![0]!;
    expect(client).toMatchObject({
      requirePKCE: true,
      tokenEndpointAuthMethod: "none",
      skipConsent: false,
    });
    const resources = state.memory.oauthResource!;
    expect(resources.find((row) => row.identifier === `${BASE}/mcp`)?.refreshTokenTtl).toBe(
      72 * 3600,
    );
    expect(resources.find((row) => row.identifier === `${BASE}/v1`)?.refreshTokenTtl).toBe(
      30 * 86400,
    );
    const first = await f.login();
    const second = await f.login();
    expect(state.grants).toHaveLength(2);
    expect(state.grants[0]?.oauthBinding).not.toBe(state.grants[1]?.oauthBinding);
    expect(state.grants[0]).toMatchObject({
      kind: "OAUTH",
      machineName: "My Laptop",
      oauthClientId: MODEL_CLIENT_ID,
    });
    expect(
      JSON.parse(Buffer.from(first.access_token!.split(".")[1]!, "base64url").toString()),
    ).toMatchObject({
      aud: `${BASE}/v1`,
      client_id: MODEL_CLIENT_ID,
      wsmp_model_grant: state.grants[0]?.id,
    });
    expect(first.refresh_token).not.toBe(second.refresh_token);
    expect(prisma.mcpGrant.create).not.toHaveBeenCalled();
  });
  it("stores the same Unicode-sanitized machine label displayed by consent", async () => {
    const f = await fixture();
    const clean = "😀".repeat(63) + "x";
    await f.login({ machine_name: ` \u202e\u2066${clean}extra\u2069\u200b\u2028\u2029\u0000 ` });
    expect(state.grants[0]?.machineName).toBe(clean);
  });
  it.each(["http://127.0.0.1:33445/callback", "http://[::1]:55443/callback"])(
    "upstream accepts loopback port variation: %s",
    async (redirect_uri) => {
      const f = await fixture();
      const response = await f.authorize({ redirect_uri });
      expect(new URL(response.headers.get("location")!, BASE).pathname).toBe("/en-US/mcp-consent");
    },
  );
  it.each([
    "http://localhost:33445/callback",
    "http://127.0.0.1:33445/other",
    "https://127.0.0.1:33445/callback",
    "http://other.example.test/callback",
    "http://127.0.0.1:33445/callback?q=x",
    "http://127.0.0.1:33445/callback#x",
  ])("upstream refuses redirect: %s", async (redirect_uri) => {
    const f = await fixture();
    const response = await f.authorize({ redirect_uri });
    const location = new URL(response.headers.get("location")!, BASE);
    expect(location.origin).toBe(BASE);
    expect(["invalid_redirect", "invalid_request"]).toContain(location.searchParams.get("error"));
  });
  it.each([
    ["code_challenge", ""],
    ["code_challenge_method", "plain"],
  ])("requires S256 PKCE: %j", async (field, value) => {
    const f = await fixture();
    const response = await f.authorize({ [field]: value });
    expect(new URL(response.headers.get("location")!, BASE).searchParams.get("error")).toBe(
      "invalid_request",
    );
  });
  it.each(["models:invoke", "offline_access", "", "models:invoke offline_access mcp:read"])(
    "refuses refresh scope narrowing to %j without touching the token family",
    async (scope) => {
      const f = await fixture();
      const tokens = await f.login();
      const before = structuredClone(state.memory.oauthRefreshToken);
      const response = await f.form("oauth2/token", {
        grant_type: "refresh_token",
        client_id: MODEL_CLIENT_ID,
        refresh_token: tokens.refresh_token!,
        scope,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_scope" });
      expect(state.memory.oauthRefreshToken).toEqual(before);
      expect(state.grants[0]?.revokedAt).toBeNull();
    },
  );
  it.each(["authorization_code", DEVICE_GRANT_TYPE, "refresh_token"])(
    "claims fail closed without offline_access for %s",
    async (grantType) => {
      const f = await fixture();
      await f.login();
      const grant = state.grants[0]!;
      if (grantType !== "refresh_token") grant.oauthIssuedAt = null;
      await expect(
        issueModelGrantClaims({
          userId: String(grant.userId),
          referenceId: String(grant.oauthBinding).slice(8),
          grantType,
          scopes: ["models:invoke"],
        }),
      ).rejects.toMatchObject({ body: { error: "invalid_grant" } });
    },
  );
  it("keeps rotating through explicit full-scope and implicit refreshes, then revokes on delayed reuse", async () => {
    const f = await fixture();
    const tokens = await f.login();
    const ended = vi.fn();
    const unsubscribe = onModelGrantRevoked(ended);
    try {
      let refreshToken = tokens.refresh_token!;
      for (const scope of [
        "offline_access models:invoke",
        undefined,
        "models:invoke offline_access",
        undefined,
      ]) {
        const original = state.memory.oauthRefreshToken!.find(
          (row) => row.token === createHash("sha256").update(refreshToken).digest("base64url"),
        )!;
        const response = await f.form("oauth2/token", {
          grant_type: "refresh_token",
          client_id: MODEL_CLIENT_ID,
          refresh_token: refreshToken,
          ...(scope === undefined ? {} : { scope }),
        });
        const result = (await response.json()) as { refresh_token: string };
        expect(response.status).toBe(200);
        expect(result.refresh_token).toEqual(expect.any(String));
        expect(result.refresh_token).not.toBe(refreshToken);
        expect(original.revoked).toBeInstanceOf(Date);
        const successor = state.memory.oauthRefreshToken!.find(
          (row) =>
            row.token === createHash("sha256").update(result.refresh_token).digest("base64url"),
        )!;
        expect(successor.scopes).toEqual(expect.arrayContaining([...MODEL_SCOPES]));
        refreshToken = result.refresh_token;
      }
      state.memory.oauthRefreshToken![0]!.rotationReplayExpiresAt = new Date(Date.now() - 1000);
      const reuse = await f.form("oauth2/token", {
        grant_type: "refresh_token",
        client_id: MODEL_CLIENT_ID,
        refresh_token: tokens.refresh_token!,
      });
      expect(reuse.status).toBe(400);
      expect(await reuse.json()).toMatchObject({ error: "invalid_grant" });
      expect(state.grants[0]?.revokedAt).toBeInstanceOf(Date);
      expect(state.memory.oauthRefreshToken).toHaveLength(0);
      expect(ended).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });
  it("rotates refresh tokens, replays retries, and revokes precisely the reused grant after 30 seconds", async () => {
    const f = await fixture();
    const tokens = await f.login();
    await f.login();
    const body = {
      grant_type: "refresh_token",
      client_id: MODEL_CLIENT_ID,
      refresh_token: tokens.refresh_token!,
    };
    const rotated = await f.form("oauth2/token", body);
    const result = (await rotated.json()) as { expires_in: number } & Record<string, unknown>;
    expect(rotated.status).toBe(200);
    const retry = await f.form("oauth2/token", body);
    // The cached retry recomputes expires_in from the same expires_at, so it may be one second
    // lower when the retry crosses a second boundary; everything else is identical.
    const { expires_in: retryExpiresIn, ...retryRest } = (await retry.json()) as {
      expires_in: number;
    } & Record<string, unknown>;
    const { expires_in: resultExpiresIn, ...resultRest } = result;
    expect(retryRest).toEqual(resultRest);
    expect(resultExpiresIn - retryExpiresIn).toBeGreaterThanOrEqual(0);
    expect(resultExpiresIn - retryExpiresIn).toBeLessThanOrEqual(1);
    const original = state.memory.oauthRefreshToken!.find(
      (row) => row.token === createHash("sha256").update(tokens.refresh_token!).digest("base64url"),
    )!;
    original.rotationReplayExpiresAt = new Date(Date.now() - 1000);
    const reuse = await f.form("oauth2/token", body);
    expect(await reuse.json()).toMatchObject({ error: "invalid_grant" });
    expect(state.grants[0]?.revokedAt).toBeInstanceOf(Date);
    expect(state.grants[1]?.revokedAt).toBeNull();
    expect(state.memory.oauthRefreshToken).toHaveLength(1);
  });
  it.each(["revoked", "expired", "blocked", "revoke-pending"])(
    "refresh (including retry) refuses a %s grant",
    async (reason) => {
      const f = await fixture();
      const tokens = await f.login();
      const body = {
        grant_type: "refresh_token",
        client_id: MODEL_CLIENT_ID,
        refresh_token: tokens.refresh_token!,
      };
      const rotated = await f.form("oauth2/token", body);
      expect(rotated.status).toBe(200);
      const successor = (await rotated.json()) as { refresh_token: string };
      if (reason === "revoked") state.grants[0]!.revokedAt = new Date();
      if (reason === "expired") state.grants[0]!.expiresAt = new Date(Date.now() - 1);
      if (reason === "blocked") state.memory.user![0]!.banned = true;
      if (reason === "revoke-pending")
        state.memory.verification!.push({
          id: modelRevocationMarkerId(String(state.grants[0]!.oauthBinding)),
          value: "revoke",
          expiresAt: state.grants[0]!.expiresAt,
        });
      const response = await f.form("oauth2/token", body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_grant" });
      if (reason === "revoke-pending") {
        const live = await f.form("oauth2/token", {
          ...body,
          refresh_token: successor.refresh_token,
        });
        expect(live.status).toBe(400);
        expect(await live.json()).toMatchObject({ error: "invalid_grant" });
        expect(prisma.verification.findUnique).toHaveBeenCalledWith({
          where: { id: modelRevocationMarkerId(String(state.grants[0]!.oauthBinding)) },
          select: { id: true },
        });
      }
    },
  );
  it("RFC 7009 fences only the caller, revokes the OAuth family, and unknown-token logout succeeds", async () => {
    const f = await fixture();
    const tokens = await f.login();
    vi.mocked(prisma.$queryRaw).mockClear();
    expect(
      (
        await f.form("oauth2/revoke", {
          client_id: MODEL_CLIENT_ID,
          token: tokens.refresh_token!,
          token_type_hint: "refresh_token",
        })
      ).status,
    ).toBe(200);
    expect(state.grants[0]?.revokedAt).toBeInstanceOf(Date);
    expect(prisma.$queryRaw).toHaveBeenCalledExactlyOnceWith(
      expect.any(Array),
      [`00:owner:${state.grants[0]?.userId}`],
      true,
    );
    expect(state.memory.oauthRefreshToken).toHaveLength(0);
    expect(
      (
        await f.form("oauth2/revoke", {
          client_id: MODEL_CLIENT_ID,
          token: "unknown",
          token_type_hint: "refresh_token",
        })
      ).status,
    ).toBe(200);
  });
  it.each([
    { source: "model", authentication: "body" },
    { source: "model", authentication: "Basic" },
    { source: "MCP", authentication: "body" },
  ])(
    "cross-client revoke of a revoked $source refresh token using $authentication preserves both families",
    async ({ source, authentication }) => {
      const f = await fixture();
      const clientId = "mcp-revoke-client";
      const mcpClient: Record<string, unknown> = {
        ...state.memory.oauthClient![0],
        id: "mcp-revoke-client-row",
        clientId,
        scopes: ["mcp:read", "offline_access"],
      };
      state.memory.oauthClient!.push(mcpClient);
      state.memory.oauthClientResource!.push({
        id: "mcp-revoke-resource",
        clientId,
        resourceId: `${BASE}/mcp`,
      });
      const modelTokens = await f.login();
      const mcpTokens = await f.login({
        client_id: clientId,
        resource: `${BASE}/mcp`,
        scope: "mcp:read offline_access",
        prompt: "consent",
      });
      const sourceClient = source === "model" ? MODEL_CLIENT_ID : clientId;
      const targetClient = source === "model" ? clientId : MODEL_CLIENT_ID;
      const token = (source === "model" ? modelTokens : mcpTokens).refresh_token!;
      const rotation = await f.form("oauth2/token", {
        client_id: sourceClient,
        grant_type: "refresh_token",
        refresh_token: token,
      });
      expect(rotation.status).toBe(200);
      const rotated = (await rotation.json()) as { refresh_token: string };
      expect(
        state.memory.oauthRefreshToken!.find(
          (row) => row.token === createHash("sha256").update(token).digest("base64url"),
        )?.revoked,
      ).toBeInstanceOf(Date);
      const secret = "mcp-revoke-test-secret";
      if (authentication === "Basic") {
        mcpClient.tokenEndpointAuthMethod = "client_secret_basic";
        mcpClient.clientSecret = createHash("sha256").update(secret).digest("base64url");
      }
      const revoke = (presented: string, hint?: string) =>
        f.raw(
          "oauth2/revoke",
          new URLSearchParams({
            token: presented,
            ...(hint ? { token_type_hint: hint } : {}),
            ...(authentication === "body" ? { client_id: targetClient } : {}),
          }).toString(),
          undefined,
          authentication === "Basic"
            ? `Basic ${Buffer.from(`${targetClient}:${secret}`).toString("base64")}`
            : undefined,
        );
      const before = structuredClone({ memory: state.memory, grants: state.grants });
      const responses: Response[] = [];
      for (const hint of ["refresh_token", undefined]) {
        const unknown = await revoke("unknown-refresh-token", hint);
        const unknownBody = await unknown.text();
        expect(unknown.status, unknownBody).toBe(200);
        expect(unknownBody).toBe(targetClient === MODEL_CLIENT_ID ? "{}" : "");
        for (const presented of [token, rotated.refresh_token]) {
          const response = await revoke(presented, hint);
          expect({ memory: state.memory, grants: state.grants }).toEqual(before);
          expect(response.status).toBe(unknown.status);
          expect(await response.text()).toBe(unknownBody);
          expect([...response.headers]).toEqual([...unknown.headers]);
          responses.push(response);
        }
      }
      // A later request by the foreign token's owner still sees its own row.
      expect(
        (
          await f.form("oauth2/token", {
            client_id: sourceClient,
            grant_type: "refresh_token",
            refresh_token: rotated.refresh_token,
          })
        ).status,
      ).toBe(200);
      // Same-client revocation still reaches the provider for MCP, and the
      // existing whole-grant revocation for Cockpit Code.
      const sameClient = await revoke(
        (source === "model" ? mcpTokens : modelTokens).refresh_token!,
        "refresh_token",
      );
      expect(sameClient.status).toBe(200);
      if (targetClient === MODEL_CLIENT_ID) {
        expect(state.grants[0]!.revokedAt).toBeInstanceOf(Date);
        expect(state.memory.oauthRefreshToken!.some((row) => row.clientId === targetClient)).toBe(
          false,
        );
      } else {
        expect(
          state.memory.oauthRefreshToken!.find((row) => row.clientId === targetClient)?.revoked,
        ).toBeInstanceOf(Date);
        expect(state.grants[0]!.revokedAt).toBeNull();
        for (const response of responses)
          expect([...response.headers]).toEqual([...sameClient.headers]);
      }
    },
  );
  it.each(["unknown client", "wrong Basic secret"])(
    "cross-client revoke authenticates %s before looking up foreign or unknown refresh tokens",
    async (authentication) => {
      const f = await fixture();
      const tokens = await f.login();
      const rotation = await f.form("oauth2/token", {
        client_id: MODEL_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token!,
      });
      expect(rotation.status).toBe(200);
      const rotated = (await rotation.json()) as { refresh_token: string };
      const clientId = "mcp-confidential-revoke";
      state.memory.oauthClient!.push({
        ...state.memory.oauthClient![0],
        id: "mcp-confidential-revoke-row",
        clientId,
        tokenEndpointAuthMethod: "client_secret_basic",
        clientSecret: createHash("sha256").update("correct-secret").digest("base64url"),
      });
      const before = structuredClone({ memory: state.memory, grants: state.grants });
      for (const hint of ["refresh_token", undefined]) {
        const responses = [];
        for (const token of [
          "unknown-refresh-token",
          tokens.refresh_token!,
          rotated.refresh_token,
        ]) {
          const response = await f.raw(
            "oauth2/revoke",
            new URLSearchParams({
              token,
              ...(hint ? { token_type_hint: hint } : {}),
              ...(authentication === "unknown client" ? { client_id: "unregistered-client" } : {}),
            }).toString(),
            undefined,
            authentication === "wrong Basic secret"
              ? `Basic ${Buffer.from(`${clientId}:wrong-secret`).toString("base64")}`
              : undefined,
          );
          const body = await response.text();
          expect(response.status, body).toBe(401);
          expect(JSON.parse(body)).toMatchObject({ error: "invalid_client" });
          responses.push({ status: response.status, headers: [...response.headers], body });
          expect({ memory: state.memory, grants: state.grants }).toEqual(before);
        }
        expect(responses[1]).toEqual(responses[0]);
        expect(responses[2]).toEqual(responses[0]);
      }
    },
  );
  it.each(["", "refresh_token"])(
    "cross-client revoke refuses client_assertion without body client_id (hint: %s)",
    async (hint) => {
      const f = await fixture();
      const tokens = await f.login();
      expect(
        (
          await f.form("oauth2/token", {
            client_id: MODEL_CLIENT_ID,
            grant_type: "refresh_token",
            refresh_token: tokens.refresh_token!,
          })
        ).status,
      ).toBe(200);
      const assertion = [
        Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
        Buffer.from(
          JSON.stringify({ sub: "mcp-assertion-client", iss: "mcp-assertion-client" }),
        ).toString("base64url"),
        "signature",
      ].join(".");
      const before = structuredClone({ memory: state.memory, grants: state.grants });
      for (const token of [tokens.refresh_token!, "unknown-refresh-token"]) {
        const body = {
          token,
          ...(hint ? { token_type_hint: hint } : {}),
          client_assertion: assertion,
          client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        };
        const response = await f.raw("oauth2/revoke", new URLSearchParams(body).toString());
        expect(response.status).toBe(400);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({
          error: "invalid_request",
          error_description:
            "Refresh token revocation with client_assertion requires body client_id.",
        });
        expect({ memory: state.memory, grants: state.grants }).toEqual(before);
      }
    },
  );
  it("recovery revokes OAUTH rows, deletes their OAuth tokens and pending device codes", async () => {
    const f = await fixture();
    await f.login();
    const userId = String(state.memory.user![0]!.id);
    state.memory.deviceCode!.push({ id: "bound-device", userId });
    await revokeUserCredentials(userId);
    expect(state.grants[0]?.revokedAt).toBeInstanceOf(Date);
    expect(state.memory.oauthRefreshToken).toHaveLength(0);
    expect(state.memory.oauthAccessToken).toHaveLength(0);
    expect(state.memory.deviceCode).toHaveLength(0);
    expect(state.memory.session).toHaveLength(0);
  });
  it.each([
    { poolIds: [], expiresInDays: 90 },
    { poolIds: null, expiresInDays: 5 },
    { poolIds: "all", expiresInDays: 90 },
  ])("refuses malformed modelAccess %j before issuing a code", async (modelAccess) => {
    const f = await fixture();
    const initial = await f.authorize();
    const oauth_query = new URL(initial.headers.get("location")!, BASE).searchParams.toString();
    const response = await f.auth.handler(
      new Request(`${BASE}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE, cookie: f.cookie },
        body: JSON.stringify({ accept: true, oauth_query, modelAccess }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
    expect(state.grants).toHaveLength(0);
    expect(state.memory.oauthRefreshToken).toHaveLength(0);
  });
  it("DCR cannot register models:invoke", async () => {
    const f = await fixture();
    const response = await f.auth.handler(
      new Request(`${BASE}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          redirect_uris: ["https://client.example.test/callback"],
          token_endpoint_auth_method: "none",
          scope: MODEL_SCOPES.join(" "),
        }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_scope" });
  });
  it.each(["oauth2/token", "oauth2/revoke", "oauth2/introspect"])(
    "%s rejects empty duplicate client ids, repeated tokens and padded values before policy can be bypassed",
    async (path) => {
      const f = await fixture();
      const first = await f.login();
      const sibling = await f.login();
      for (const tail of [
        "&client_id=",
        "&client_id=cockpit-code",
        "&token=",
        "&token=other",
        "&grant_type=refresh_token",
      ]) {
        const body = new URLSearchParams({
          client_id: MODEL_CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: first.refresh_token!,
          token: first.refresh_token!,
        }).toString();
        const response = await f.raw(path, body + tail);
        expect(response.status, tail).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_request" });
      }
      for (const field of ["client_id", "grant_type", "token", "refresh_token"]) {
        const body = {
          client_id: MODEL_CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: first.refresh_token!,
          token: first.refresh_token!,
          [field]: `${field === "client_id" ? MODEL_CLIENT_ID : field === "grant_type" ? "refresh_token" : first.refresh_token} `,
        };
        for (const type of ["application/json", "application/x-www-form-urlencoded"]) {
          const response = await f.raw(
            path,
            type === "application/json"
              ? JSON.stringify(body)
              : new URLSearchParams(body).toString(),
            type,
          );
          expect(response.status).toBe(400);
          expect(await response.json()).toMatchObject({ error: "invalid_request" });
        }
      }
      expect(state.grants.every((grant) => grant.revokedAt === null)).toBe(true);
      // Ambiguous requests consume neither token; JSON is unsupported by upstream.
      for (const [tokens, type] of [
        [first, "application/json"],
        [sibling, "application/x-www-form-urlencoded"],
      ] as const) {
        const body = {
          client_id: MODEL_CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token!,
        };
        expect(
          (
            await f.raw(
              "oauth2/token",
              type === "application/json"
                ? JSON.stringify(body)
                : new URLSearchParams(body).toString(),
              type,
            )
          ).status,
        ).toBe(type === "application/json" ? 415 : 200);
      }
    },
  );
  it("keeps canonical introspection unavailable to the built-in public client", async () => {
    const f = await fixture();
    const tokens = await f.login();
    const response = await f.form("oauth2/introspect", {
      client_id: MODEL_CLIENT_ID,
      token: tokens.refresh_token!,
      token_type_hint: "refresh_token",
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
    expect(state.grants[0]?.revokedAt).toBeNull();
  });
  it.each(["authorization_code", "refresh_token", DEVICE_GRANT_TYPE, "client_credentials"])(
    "rejects padded or duplicate grant_type for %s before upstream grant dispatch",
    async (grantType) => {
      const f = await fixture();
      for (const suffix of ["%20", `&grant_type=${encodeURIComponent(grantType)}`]) {
        const response = await f.raw(
          "oauth2/token",
          `client_id=cockpit-code&grant_type=${encodeURIComponent(grantType)}${suffix}`,
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_request" });
      }
    },
  );
  it.each(["oauth2/token", "oauth2/revoke", "oauth2/introspect"])(
    "%s rejects Basic selecting the public model client with or without a body id",
    async (path) => {
      const f = await fixture();
      const tokens = await f.login();
      for (const id of ["", "&client_id=cockpit-code", "&client_id=other"]) {
        const response = await f.raw(
          path,
          `grant_type=refresh_token&refresh_token=${tokens.refresh_token}&token=${tokens.refresh_token}${id}`,
          undefined,
          `Basic ${Buffer.from("cockpit-code:").toString("base64")}`,
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_request" });
      }
      expect(state.grants[0]?.revokedAt).toBeNull();
    },
  );
  it("raw-form rotation retries stay bound, reuse tombstones only that grant, and raw revocation ends its sibling", async () => {
    const f = await fixture();
    const first = await f.login();
    const sibling = await f.login();
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: MODEL_CLIENT_ID,
      refresh_token: first.refresh_token!,
    }).toString();
    const rotated = (await (await f.raw("oauth2/token", body)).json()) as {
      expires_in: number;
    } & Record<string, unknown>;
    // The cached retry recomputes expires_in; it may be one second lower across a second boundary.
    const { expires_in: retryExpiresIn, ...retryRest } = (await (
      await f.raw("oauth2/token", body)
    ).json()) as { expires_in: number } & Record<string, unknown>;
    const { expires_in: rotatedExpiresIn, ...rotatedRest } = rotated;
    expect(retryRest).toEqual(rotatedRest);
    expect(rotatedExpiresIn - retryExpiresIn).toBeGreaterThanOrEqual(0);
    expect(rotatedExpiresIn - retryExpiresIn).toBeLessThanOrEqual(1);
    const original = state.memory.oauthRefreshToken!.find(
      (row) => row.token === createHash("sha256").update(first.refresh_token!).digest("base64url"),
    )!;
    original.rotationReplayExpiresAt = new Date(1);
    expect(await (await f.raw("oauth2/token", `${body}&client_id=`)).json()).toMatchObject({
      error: "invalid_request",
    });
    expect(await (await f.raw("oauth2/token", body)).json()).toMatchObject({
      error: "invalid_grant",
    });
    expect(state.grants[0]?.revokedAt).toBeInstanceOf(Date);
    expect(state.grants[1]?.revokedAt).toBeNull();
    expect(
      (
        await f.form("oauth2/token", {
          client_id: MODEL_CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: sibling.refresh_token!,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.raw(
          "oauth2/revoke",
          new URLSearchParams({
            client_id: MODEL_CLIENT_ID,
            token: sibling.refresh_token!,
          }).toString(),
        )
      ).status,
    ).toBe(200);
    expect(state.grants[1]?.revokedAt).toBeInstanceOf(Date);
    expect(state.memory.oauthRefreshToken).toHaveLength(0);
  });
  it("a rotation racing the policy read still tombstones only its own upstream family", async () => {
    const f = await fixture();
    const first = await f.login();
    const sibling = await f.login();
    const body = {
      grant_type: "refresh_token",
      client_id: MODEL_CLIENT_ID,
      refresh_token: first.refresh_token!,
    };
    expect((await f.form("oauth2/token", body)).status).toBe(200);
    const original = state.memory.oauthRefreshToken!.find(
      (row) => row.token === createHash("sha256").update(first.refresh_token!).digest("base64url"),
    )!;
    const siblingRow = state.memory.oauthRefreshToken!.find(
      (row) =>
        row.token === createHash("sha256").update(sibling.refresh_token!).digest("base64url"),
    )!;
    // Better Auth 1.7.29 invalidateRefreshFamily deletes persisted oauthAccessToken
    // rows by (clientId, userId, refreshId != null); verify sibling logins stay isolated.
    state.memory.oauthAccessToken!.push(
      {
        id: "at-first",
        token: "digest-first",
        clientId: MODEL_CLIENT_ID,
        userId: original.userId,
        referenceId: original.referenceId,
        refreshId: original.id,
        scopes: ["models:invoke", "offline_access"],
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 600_000),
      },
      {
        id: "at-sibling",
        token: "digest-sibling",
        clientId: MODEL_CLIENT_ID,
        userId: siblingRow.userId,
        referenceId: siblingRow.referenceId,
        refreshId: siblingRow.id,
        scopes: ["models:invoke", "offline_access"],
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 600_000),
      },
    );
    original.rotationReplayExpiresAt = new Date(1);
    // The hook observed the row just before another request rotated it;
    // the endpoint sees the committed rotation and takes its reuse fallback.
    vi.mocked(prisma.oauthRefreshToken.findUnique).mockResolvedValueOnce({
      ...original,
      revoked: null,
    } as never);
    expect(await (await f.form("oauth2/token", body)).json()).toMatchObject({
      error: "invalid_grant",
    });
    expect(state.grants[0]?.revokedAt).toBeInstanceOf(Date);
    expect(state.grants[1]?.revokedAt).toBeNull();
    expect(state.memory.oauthRefreshToken).toHaveLength(1);
    expect(state.memory.oauthAccessToken!.map((row) => row.id)).toEqual(["at-sibling"]);
    expect(
      (await f.form("oauth2/token", { ...body, refresh_token: sibling.refresh_token! })).status,
    ).toBe(200);
  });
  it("concurrent browser consent and exchange bind each token to its own approval", async () => {
    const f = await fixture();
    const responses = await Promise.all([
      f.login({ machine_name: "first-machine" }),
      f.login({ machine_name: "second-machine" }),
    ]);
    const ids = responses.map(
      (response) =>
        JSON.parse(Buffer.from(response.access_token!.split(".")[1]!, "base64url").toString())
          .wsmp_model_grant as string,
    );
    expect(new Set(ids).size).toBe(2);
    expect(ids.map((id) => state.grants.find((grant) => grant.id === id)?.machineName)).toEqual([
      "first-machine",
      "second-machine",
    ]);
    const families = ids.map((id) => state.grants.find((grant) => grant.id === id)?.oauthBinding);
    expect(new Set(families).size).toBe(2);
  });
  it("racing consent submissions and code exchanges consume one binding only once", async () => {
    const f = await fixture();
    const initial = await f.authorize();
    const oauth_query = new URL(initial.headers.get("location")!, BASE).searchParams.toString();
    const consent = () =>
      f.auth.handler(
        new Request(`${BASE}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: f.cookie, origin: BASE },
          body: JSON.stringify({
            accept: true,
            oauth_query,
            modelAccess: { poolIds: null, expiresInDays: 90 },
          }),
        }),
      );
    const approvals = await Promise.all([consent(), consent()]);
    expect(approvals.map((response) => response.status).sort()).toEqual([200, 400]);
    expect(state.grants).toHaveLength(1);
    const approved = (await approvals.find((response) => response.status === 200)!.json()) as {
      url: string;
    };
    const body = {
      grant_type: "authorization_code",
      client_id: MODEL_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:45123/callback",
      code_verifier: "v".repeat(64),
      code: new URL(approved.url).searchParams.get("code")!,
    };
    const exchanges = await Promise.all([
      f.form("oauth2/token", body),
      f.form("oauth2/token", body),
    ]);
    expect(exchanges.map((response) => response.status).sort()).toEqual([200, 400]);
    const issued = (await exchanges.find((response) => response.status === 200)!.json()) as {
      access_token: string;
    };
    expect(
      JSON.parse(Buffer.from(issued.access_token.split(".")[1]!, "base64url").toString())
        .wsmp_model_grant,
    ).toBe(state.grants[0]?.id);
    expect(state.grants[0]?.oauthIssuedAt).toBeInstanceOf(Date);
  });
  it("issues and rotates actual MCP 72-hour versus model 30-day refresh expiries, also without resource", async () => {
    const f = await fixture();
    const clientId = "mcp-expiry-client";
    state.memory.oauthClient!.push({
      ...state.memory.oauthClient![0],
      id: "mcp-client-row",
      clientId,
      scopes: ["mcp:read", "offline_access"],
    });
    state.memory.oauthClientResource!.push({
      id: "mcp-client-resource",
      clientId,
      resourceId: `${BASE}/mcp`,
    });
    const mcpLogin = () =>
      f.login({
        client_id: clientId,
        resource: `${BASE}/mcp`,
        scope: "mcp:read offline_access",
        prompt: "consent",
      });
    const issued = [
      { tokens: await f.login(), clientId: MODEL_CLIENT_ID, ttl: 30 * 86400 },
      { tokens: await mcpLogin(), clientId, ttl: 72 * 3600 },
    ];
    const rowOf = (rawToken: string) =>
      state.memory.oauthRefreshToken!.find(
        (row) => row.token === createHash("sha256").update(rawToken).digest("base64url"),
      )!;
    const expiry = (rawToken: string, ttl: number) => {
      const row = rowOf(rawToken);
      expect((row.expiresAt as Date).getTime() - Date.now()).toBeGreaterThan(ttl * 1000 - 5000);
      expect(
        (row.expiresAt as Date).getTime() - (row.createdAt as Date).getTime(),
      ).toBeLessThanOrEqual(ttl * 1000);
    };
    for (const { tokens, clientId, ttl } of issued) {
      expiry(tokens.refresh_token!, ttl);
      let refreshToken = tokens.refresh_token!;
      for (const resource of [
        undefined,
        clientId === MODEL_CLIENT_ID ? `${BASE}/v1` : `${BASE}/mcp`,
      ]) {
        const response = await f.form("oauth2/token", {
          client_id: clientId,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          ...(resource ? { resource } : {}),
        });
        const rotated = (await response.json()) as Record<string, string>;
        expect(response.status, JSON.stringify(rotated)).toBe(200);
        expect(rotated.refresh_token).not.toBe(refreshToken);
        refreshToken = rotated.refresh_token!;
        expiry(refreshToken, ttl);
      }
    }
    // A real issued and hashed token, with only its stored pre-upgrade resource
    // list changed. The implicit userinfo target must never inherit global 30d.
    const legacy = await mcpLogin();
    rowOf(legacy.refresh_token!).resources = [`${BASE}/mcp`, `${BASE}/api/auth/oauth2/userinfo`];
    for (const resource of [`${BASE}/api/auth/oauth2/userinfo`, `${BASE}/mcp`, undefined]) {
      const response = await f.form("oauth2/token", {
        client_id: clientId,
        grant_type: "refresh_token",
        refresh_token: legacy.refresh_token!,
        ...(resource ? { resource } : {}),
      });
      for (const row of state.memory.oauthRefreshToken!.filter((row) => row.clientId === clientId))
        expect(
          (row.expiresAt as Date).getTime() - (row.createdAt as Date).getTime(),
        ).toBeLessThanOrEqual(72 * 3600_000);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: resource?.endsWith("userinfo") ? "invalid_target" : "invalid_grant",
      });
    }
  });
  it("MCP refresh refuses targets other than exactly the canonical MCP resource", async () => {
    const f = await fixture();
    for (const resource of [
      "",
      `${BASE}/api/auth/oauth2/userinfo`,
      `${BASE}/v1`,
      `${BASE}/mcp/`,
      "https://foreign.example.test/mcp",
    ]) {
      const response = await f.form("oauth2/token", {
        client_id: "mcp-client",
        grant_type: "refresh_token",
        refresh_token: "unknown",
        resource,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_target" });
    }
  });
  it("rejects repeated model refresh resources before parsing without consuming the token", async () => {
    const f = await fixture();
    const tokens = await f.login();
    const refresh = new URLSearchParams({
      client_id: MODEL_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token!,
      resource: `${BASE}/v1`,
    });
    refresh.append("resource", `${BASE}/v1`);
    const response = await f.raw("oauth2/token", refresh.toString());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
    refresh.delete("resource");
    expect((await f.raw("oauth2/token", refresh.toString())).status).toBe(200);
  });
  it.each(["client_id=&client_id=cockpit-code", "client_id=cockpit-code&client_id="])(
    "rejects empty duplicate device client ids before parsing: %s",
    async (ids) => {
      const f = await fixture();
      const response = await f.raw(
        "device/code",
        `${ids}&${new URLSearchParams({ scope: MODEL_SCOPES.join(" "), resource: `${BASE}/v1` })}`,
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_request" });
      expect(state.memory.deviceCode).toHaveLength(0);
    },
  );
  it("rejects repeated device machine_name in the raw form before creating a code", async () => {
    const f = await fixture();
    const response = await f.raw(
      "device/code",
      `${new URLSearchParams({ client_id: MODEL_CLIENT_ID, scope: MODEL_SCOPES.join(" "), resource: `${BASE}/v1` })}&machine_name=first&machine_name=second`,
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "invalid_request",
      error_description: "machine_name must be a single value.",
    });
    expect(state.memory.deviceCode).toHaveLength(0);
  });
  it.each(["disabled", "wrong-client"])(
    "device authorization refuses %s with unauthorized_client",
    async (reason) => {
      const f = await fixture();
      state.enabled = reason !== "disabled";
      const response = await f.form("device/code", {
        client_id: reason === "wrong-client" ? "other" : MODEL_CLIENT_ID,
        scope: MODEL_SCOPES.join(" "),
        resource: `${BASE}/v1`,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "unauthorized_client" });
    },
  );
  it("device codes use the required alphabet and have no complete verification URL; polling enforces interval, denial, expiry and one redemption", async () => {
    const f = await fixture();
    const requestCode = async () => {
      const response = await f.form("device/code", {
        client_id: MODEL_CLIENT_ID,
        scope: MODEL_SCOPES.join(" "),
        resource: `${BASE}/v1`,
        machine_name: " SSH host ",
      });
      const json = (await response.json()) as Record<string, unknown>;
      expect(response.status, JSON.stringify(json)).toBe(200);
      expect(json).not.toHaveProperty("verification_uri_complete");
      expect(json.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
      expect(json).toMatchObject({
        expires_in: 600,
        interval: 5,
        verification_uri: `${BASE}/device`,
      });
      const row = state.memory.deviceCode!.find((row) => row.deviceCode === json.device_code)!;
      expect(row.machineName).toBe("SSH host");
      expect(row.userCode).not.toContain("-");
      return {
        row,
        body: {
          grant_type: DEVICE_GRANT_TYPE,
          client_id: MODEL_CLIENT_ID,
          device_code: String(json.device_code),
        },
      };
    };
    const pending = await requestCode();
    expect(await (await f.form("oauth2/token", pending.body)).json()).toMatchObject({
      error: "authorization_pending",
    });
    expect(await (await f.form("oauth2/token", pending.body)).json()).toMatchObject({
      error: "slow_down",
    });
    pending.row.lastPolledAt = new Date(Date.now() - 6000);
    pending.row.status = "denied";
    expect(await (await f.form("oauth2/token", pending.body)).json()).toMatchObject({
      error: "access_denied",
    });
    const expired = await requestCode();
    expired.row.expiresAt = new Date(Date.now() - 1000);
    expect(await (await f.form("oauth2/token", expired.body)).json()).toMatchObject({
      error: "expired_token",
    });
    const approved = await requestCode();
    approved.row.status = "approved";
    approved.row.userId = state.memory.user![0]!.id;
    state.grants.push({
      id: "device-grant",
      kind: "OAUTH",
      userId: approved.row.userId,
      oauthClientId: MODEL_CLIENT_ID,
      oauthBinding: `device:${approved.row.id}`,
      oauthIssuedAt: null,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 86400000),
    });
    state.enabled = false;
    const disabled = await f.form("oauth2/token", approved.body);
    expect(disabled.status).toBe(400);
    expect(await disabled.json()).toMatchObject({ error: "unauthorized_client" });
    expect(approved.row.status).toBe("approved");
    expect(state.memory.oauthRefreshToken).toHaveLength(0);
    state.enabled = true;
    const token = await f.form("oauth2/token", approved.body);
    const result = await token.json();
    expect(token.status, JSON.stringify(result)).toBe(200);
    expect(await (await f.form("oauth2/token", approved.body)).json()).toMatchObject({
      error: "invalid_grant",
    });
  });

  it("enforces global force2fa on Model OAuth consent and token refresh/use (agy SM-02)", async () => {
    const { invalidateForceTwoFactorPolicyCache } = await import("./force-two-factor-policy");
    const f = await fixture();
    // Turn on global force2fa while user has twoFactorEnabled = false.
    state.force2fa = true;
    invalidateForceTwoFactorPolicyCache();

    const initial = await f.authorize();
    const oauth_query = new URL(initial.headers.get("location")!, BASE).searchParams.toString();
    const deniedConsent = await f.auth.handler(
      new Request(`${BASE}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: { cookie: f.cookie, origin: BASE, "content-type": "application/json" },
        body: JSON.stringify({
          accept: true,
          oauth_query,
          scope: MODEL_SCOPES.join(" "),
          modelAccess: { poolIds: null, expiresInDays: 90 },
        }),
      }),
    );
    expect(deniedConsent.status).toBe(403);
    expect(await deniedConsent.json()).toMatchObject({ error: "two_factor_required" });
    expect(state.grants).toHaveLength(0);

    // Issue a grant while force2fa is off, then turn force2fa back on: refresh must be refused.
    state.force2fa = false;
    invalidateForceTwoFactorPolicyCache();
    const login = await f.login();
    expect(login.refresh_token).toBeTruthy();

    state.force2fa = true;
    invalidateForceTwoFactorPolicyCache();
    const blockedRefresh = await f.form("oauth2/token", {
      grant_type: "refresh_token",
      client_id: MODEL_CLIENT_ID,
      refresh_token: login.refresh_token!,
    });
    expect(blockedRefresh.status).toBe(400);
    expect(await blockedRefresh.json()).toMatchObject({ error: "invalid_grant" });

    // Once the user enrolls in 2FA, consent and refresh succeed under force2fa.
    state.memory.user![0]!.twoFactorEnabled = true;
    const allowedRefresh = await f.form("oauth2/token", {
      grant_type: "refresh_token",
      client_id: MODEL_CLIENT_ID,
      refresh_token: login.refresh_token!,
    });
    expect(allowedRefresh.status).toBe(200);
  });
});
