import { generateKeyPairSync, sign } from "node:crypto";
import type { WebSocketLike } from "@hono/node-server";
import { Hono } from "hono";
import { WSContext } from "hono/ws";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../../packages/db/prisma/generated/client";
import { SttRelayHub } from "../relay/stt-relay.js";

vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    BETTER_AUTH_URL: "https://proxy.example.test",
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
    WMP_MCP_ENABLED: true,
    WMP_RATE_LIMIT_SCALE: 1,
    TRUST_PROXY_HOPS: 0,
  },
}));
vi.mock("@ws-model-proxy/env/shared", () => ({
  env: { NODE_ENV: "test", DATABASE_URL: "postgresql://unused-test" },
}));
vi.mock("@ws-model-proxy/db", async () => {
  const actual = await vi.importActual<
    typeof import("../../../../packages/db/prisma/generated/client")
  >("../../../../packages/db/prisma/generated/client");
  return { default: mockDeep<PrismaClient>(), Prisma: actual.Prisma };
});
vi.mock("../client-ip.js", () => ({ resolveClientIp: () => "203.0.113.9" }));

vi.mock("@ws-model-proxy/auth", () => ({
  auth: {
    api: {
      getJwks: async () => {
        const { default: database } = await import("@ws-model-proxy/db");
        const rows = await database.jwks.findMany();
        return {
          keys: rows.map((row) => ({ ...JSON.parse(row.publicKey), kid: row.id, alg: row.alg })),
        };
      },
    },
  },
}));

import prisma from "@ws-model-proxy/db";
import { credentialDigest, credentialLookupPrefix } from "@ws-model-proxy/db/node-security";
import { createModelApiFileGetHandler, createModelApiFileUploadHandler } from "./files.js";
import { RealtimeSessionCounters } from "./realtime/limits.js";
import { RealtimeSessionRegistry } from "./realtime/registry.js";
import {
  createRealtimeWebsocketMiddleware,
  type RealtimeAuth,
  type RealtimeEndpointDeps,
  type RealtimeVariables,
  realtimeSocketEvents,
} from "./realtime/websocket.js";
import { authenticateApiKey, listCallableTargetsForApiKey } from "./resolve.js";
import { createModelApiRoutes } from "./routes.js";

const db = prisma as unknown as ReturnType<typeof mockDeep<PrismaClient>>;
const BASE = "https://proxy.example.test";
const pair = generateKeyPairSync("ed25519");
const publicKey = pair.publicKey.export({ format: "jwk" });
const owner = { banned: false, banExpires: null, deletionRequestedAt: null };
const grant = {
  id: "grant",
  userId: "user",
  kind: "OAUTH",
  oauthClientId: "cockpit-code",
  scope: "SELECTED_POOLS",
  lookupPrefix: null,
  secretDigest: null,
  revokedAt: null,
  expiresAt: new Date(Date.now() + 86400000),
  lastUsedAt: new Date(),
  User: owner,
};
function token(extra: Record<string, unknown> = {}) {
  const header = Buffer.from(
    JSON.stringify({ alg: "EdDSA", kid: "model-key", typ: "at+jwt" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: `${BASE}/api/auth`,
      aud: `${BASE}/v1`,
      exp: Math.floor(Date.now() / 1000) + 600,
      sub: "user",
      client_id: "cockpit-code",
      scope: "models:invoke offline_access",
      wsmp_model_grant: "grant",
      ...extra,
    }),
  ).toString("base64url");
  const data = `${header}.${payload}`;
  return `${data}.${sign(null, Buffer.from(data), pair.privateKey).toString("base64url")}`;
}
beforeEach(() => {
  mockReset(db);
  db.jwks.findMany.mockResolvedValue([
    { id: "model-key", publicKey: JSON.stringify(publicKey), alg: "EdDSA" },
  ] as never);
  db.apiKey.findUnique.mockResolvedValue(grant as never);
  db.apiKey.updateMany.mockResolvedValue({ count: 1 });
  db.pool.findMany.mockResolvedValue([]);
  db.share.findMany.mockResolvedValue([]);
  db.modelAlias.findMany.mockResolvedValue([]);
  db.runtimeModel.findMany.mockResolvedValue([]);
  db.poolMember.findMany.mockResolvedValue([]);
  db.relayRequest.create.mockResolvedValue({ id: "model-oauth-request" } as never);
  db.appSetting.findUnique.mockResolvedValue(null);
});
function api() {
  const app = new Hono();
  app.route("/v1", createModelApiRoutes({ capacityRuntime: undefined }));
  return app;
}
function realtime() {
  const app = new Hono();
  app.use("/v1/realtime", createRealtimeWebsocketMiddleware());
  app.get("/v1/realtime", (c) => c.text("upgraded"));
  return app;
}
describe("model JWT admission shared by model routes, files and realtime", () => {
  it("locally verifies a model token and returns its API-key identity", async () => {
    expect(await authenticateApiKey(token())).toMatchObject({
      id: "grant",
      userId: "user",
      lookupPrefix: null,
    });
  });
  it.each([
    [
      "MCP audience and scope",
      { aud: `${BASE}/mcp`, scope: "mcp:read", wsmp_model_grant: undefined },
    ],
    ["audience list", { aud: [`${BASE}/v1`] }],
    ["foreign audience", { aud: "https://other.example.test/v1" }],
    ["wrong client", { client_id: "other" }],
    ["missing grant", { wsmp_model_grant: undefined }],
    ["MCP scope", { scope: "mcp:read" }],
    ["offline_access only", { scope: "offline_access" }],
    ["empty scope", { scope: "" }],
    ["mixed scopes", { scope: "models:invoke mcp:read" }],
    ["wrong issuer", { iss: "https://other.example.test/api/auth" }],
    ["expired JWT", { exp: 1 }],
    ["missing expiry", { exp: undefined }],
    ["wrong subject", { sub: "other" }],
    ["sender-bound token", { cnf: { jkt: "proof-required" } }],
  ])("refuses %s on /v1 and realtime", async (_name, claims) => {
    const credential = token(claims as Record<string, unknown>);
    expect(await authenticateApiKey(credential)).toBeNull();
    for (const [app, path, upgrade] of [
      [api(), "/v1/models", false],
      [realtime(), "/v1/realtime?intent=transcription", true],
    ] as const) {
      const response = await app.request(path, {
        headers: {
          authorization: `Bearer ${credential}`,
          ...(upgrade ? { upgrade: "websocket" } : {}),
        },
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    }
  });
  it.each(["revoked", "expired", "KEY", "blocked", "deleted", "missing"])(
    "refuses a %s grant on /v1 and realtime",
    async (state) => {
      const row = { ...grant, User: { ...owner } };
      if (state === "revoked") Object.assign(row, { revokedAt: new Date() });
      if (state === "expired") row.expiresAt = new Date(Date.now() - 1000);
      if (state === "KEY") row.kind = "KEY";
      if (state === "blocked") row.User.banned = true;
      if (state === "deleted") Object.assign(row.User, { deletionRequestedAt: new Date() });
      db.apiKey.findUnique.mockResolvedValue(state === "missing" ? null : (row as never));
      expect(
        (await api().request("/v1/models", { headers: { authorization: `Bearer ${token()}` } }))
          .status,
      ).toBe(401);
      expect(
        (
          await realtime().request("/v1/realtime?intent=transcription", {
            headers: { authorization: `Bearer ${token()}`, upgrade: "websocket" },
          })
        ).status,
      ).toBe(401);
    },
  );
  it("honors the OAuth row's selected pools and never exposes test targets", async () => {
    const pool = (id: string) => ({
      id,
      slug: id,
      name: id,
      description: null,
      modelType: "LLM",
      userId: "user",
      User: { slug: "me", ...owner },
      Fallback: null,
      Advanced: null,
      _count: { Members: 0 },
    });
    db.pool.findMany.mockResolvedValue([pool("allowed"), pool("other")] as never);
    db.apiKeyPool.findMany.mockResolvedValue([{ poolId: "allowed" }] as never);
    const identity = await authenticateApiKey(token());
    expect(identity).not.toBeNull();
    const targets = await listCallableTargetsForApiKey(identity!);
    expect(targets.pools.map((pool) => pool.id)).toEqual(["allowed"]);
    expect(targets.tests).toEqual([]);
  });
  function restrictedPools() {
    const pool = (id: string) => ({
      id,
      slug: id,
      name: id,
      description: null,
      modelType: "LLM",
      userId: "user",
      User: { slug: "me", ...owner },
      Fallback: null,
      Advanced: null,
      _count: { Members: 0 },
    });
    db.pool.findMany.mockResolvedValue([pool("allowed"), pool("other")] as never);
    db.apiKeyPool.findMany.mockResolvedValue([{ poolId: "allowed" }] as never);
    db.modelAlias.findMany.mockResolvedValue([
      { name: "allowed-alias", poolId: "allowed", apiKeyId: null },
      { name: "forbidden-alias", poolId: "other", apiKeyId: null },
    ] as never);
  }
  it("HTTP model selection keeps OAuth restrictions through aliases and public overflow names", async () => {
    restrictedPools();
    const headers = { authorization: `Bearer ${token()}`, "content-type": "application/json" };
    const listing = await api().request("/v1/models", { headers });
    expect(listing.status).toBe(200);
    const models = (await listing.json()) as { data: { id: string }[] };
    expect(models.data).toEqual([]); // No serving members in this fixture.
    expect(models.data.map((model) => model.id)).not.toContain("me/other");
    expect(models.data.map((model) => model.id)).not.toContain("forbidden-alias");
    for (const model of [
      "me/other",
      "forbidden-alias",
      "me/other:external",
      "forbidden-alias:external",
      "me/runtime/test",
    ]) {
      const response = await api().request("/v1/chat/completions", {
        method: "POST",
        headers,
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }),
      });
      expect(response.status, model).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: "model_not_found" } });
    }
    // Allowed names reach routing (there are no serving members), unlike the
    // forbidden names above. This catches a test fixture that denied everything.
    for (const model of ["me/allowed", "allowed-alias"]) {
      const response = await api().request("/v1/chat/completions", {
        method: "POST",
        headers,
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }),
      });
      expect(response.status, model).toBe(400); // No member supports this surface.
      expect(db.relayRequest.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: "user", apiKeyId: "grant", poolId: "allowed" }),
        }),
      );
    }
    expect(db.providerCredential.findFirst).not.toHaveBeenCalled();
    expect(db.providerCredential.findMany).not.toHaveBeenCalled();
  });
  it("files accept the restricted OAuth identity, enforce file ownership for its user, and refuse revoked tokens", async () => {
    const app = new Hono();
    const config = {
      storage: "local" as const,
      root: "/unused-model-oauth-test",
      maxUploadBytes: 1024,
      maxBytesPerUser: 2048,
      publicBaseUrl: BASE,
    };
    app.post("/v1/files", createModelApiFileUploadHandler({ getConfig: () => config }));
    app.get("/v1/files/:id", createModelApiFileGetHandler({ getConfig: () => config }));
    db.mediaAsset.findUnique.mockResolvedValue({
      userId: "someone-else",
      sizeBytes: 4,
      expiresAt: new Date(Date.now() + 60000),
      createdAt: new Date(),
      state: "LIVE",
    } as never);
    const headers = { authorization: `Bearer ${token()}` };
    const response = await app.request("/v1/files/aaaaaaaaaaaaaaaaaaaaaaaa", { headers });
    expect(response.status).toBe(404);
    expect(db.mediaAsset.findUnique).toHaveBeenCalled();
    db.mediaAsset.findUnique.mockResolvedValue({
      userId: "user",
      sizeBytes: 4,
      expiresAt: new Date(Date.now() + 60000),
      createdAt: new Date(),
      state: "LIVE",
    } as never);
    expect((await app.request("/v1/files/aaaaaaaaaaaaaaaaaaaaaaaa", { headers })).status).toBe(200);
    // Reaching multipart validation establishes the bearer identity on upload.
    expect((await app.request("/v1/files", { method: "POST", headers })).status).toBe(400);
    db.apiKey.findUnique.mockResolvedValue({ ...grant, revokedAt: new Date() } as never);
    db.mediaAsset.findUnique.mockClear();
    for (const [path, method] of [
      ["/v1/files/aaaaaaaaaaaaaaaaaaaaaaaa", "GET"],
      ["/v1/files", "POST"],
    ]) {
      const denied = await app.request(path!, { method, headers });
      expect(denied.status).toBe(401);
      expect(denied.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    }
    expect(db.mediaAsset.findUnique).not.toHaveBeenCalled();
  });
  it.each([
    ["me/other", "model_not_found"],
    ["forbidden-alias", "model_not_found"],
    ["me/other:external", "model_not_found"],
    ["forbidden-alias:external", "model_not_found"],
    ["me/runtime/test", "model_not_found"],
    ["me/allowed", "model_not_available"],
    ["allowed-alias", "model_not_available"],
  ])(
    "realtime route and socket model selection enforce the OAuth allowlist: %s → %s",
    async (model, expected) => {
      restrictedPools();
      const counters = new RealtimeSessionCounters();
      const registry = new RealtimeSessionRegistry(async () => ({ ok: true }));
      const resolveLink = vi.fn(() => ({ ok: false as const, reason: "offline" as const }));
      const hub = new SttRelayHub({ resolveLink });
      const createSttSession = vi.fn((input: Parameters<typeof hub.createSession>[0]) =>
        hub.createSession(input),
      );
      const deps: RealtimeEndpointDeps = {
        authenticate: authenticateApiKey,
        counters,
        registry,
        relay: { createSttSession, getOnlineNodeIds: () => [], isDraining: () => false },
        createMeter: () => ({ opened: vi.fn(), itemFinished: vi.fn(), ended: vi.fn() }),
      };
      let admitted: RealtimeAuth | undefined;
      const app = new Hono<{ Variables: RealtimeVariables }>();
      app.use("/v1/realtime", createRealtimeWebsocketMiddleware(deps));
      app.get("/v1/realtime", (c) => {
        admitted = c.get("realtimeAuth");
        return c.text("upgraded");
      });
      const response = await app.request(
        `/v1/realtime?intent=transcription&model=${encodeURIComponent(model!)}`,
        { headers: { upgrade: "websocket", authorization: `Bearer ${token()}` } },
      );
      expect(response.status).toBe(200);
      expect(admitted).toBeDefined();
      const closes: { code?: number; reason?: string }[] = [];
      const ws = new WSContext<WebSocketLike>({
        readyState: 1,
        send: () => {},
        close: (code, reason) => {
          closes.push({ code, reason });
        },
      });
      const events = realtimeSocketEvents(admitted!, deps);
      try {
        events.onOpen?.(new Event("open"), ws);
        await vi.waitFor(() =>
          expect(closes).toContainEqual({
            code: expected === "model_not_found" ? 1008 : 1013,
            reason: expected,
          }),
        );
        expect(db.apiKeyPool.findMany).toHaveBeenCalledWith({
          where: { apiKeyId: "grant" },
          select: { poolId: true },
        });
        expect(resolveLink).not.toHaveBeenCalled();
        expect(db.providerCredential.findFirst).not.toHaveBeenCalled();
        expect(db.providerCredential.findMany).not.toHaveBeenCalled();
      } finally {
        events.onClose?.(new Event("close") as CloseEvent, ws);
      }
      expect(counters.count("server")).toBe(0);
    },
  );
  it("secret keys still work and an OAuth row can never authenticate as a key", async () => {
    const secret = "wsmp_key_test-existing-key";
    const row = {
      ...grant,
      kind: "KEY",
      secretDigest: credentialDigest("apiKey", secret),
      lookupPrefix: credentialLookupPrefix(secret),
    };
    db.apiKey.findUnique.mockResolvedValue(row as never);
    expect(await authenticateApiKey(secret)).toMatchObject({ id: "grant" });
    db.apiKey.findUnique.mockResolvedValue({ ...row, kind: "OAUTH" } as never);
    expect(await authenticateApiKey(secret)).toBeNull();
  });
  it("touches lastUsedAt at most once per 15-minute row snapshot, for either credential kind", async () => {
    db.apiKey.findUnique.mockResolvedValue({ ...grant, lastUsedAt: null } as never);
    await authenticateApiKey(token());
    expect(db.apiKey.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "grant", revokedAt: null, lastUsedAt: null } }),
    );
    db.apiKey.updateMany.mockClear();
    db.apiKey.findUnique.mockResolvedValue({ ...grant, lastUsedAt: new Date() } as never);
    await authenticateApiKey(token());
    expect(db.apiKey.updateMany).not.toHaveBeenCalled();
  });
});
