import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../../packages/db/prisma/generated/client";

const force2fa = vi.hoisted(() => ({ required: false }));

vi.mock("@ws-model-proxy/env/server", () => ({
  env: new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => (key === "NODE_ENV" ? "test" : undefined),
  }),
}));
vi.mock("@ws-model-proxy/env/shared", () => ({
  env: { DATABASE_URL: "postgresql://own-hardware-only-test", NODE_ENV: "test" },
}));
vi.mock("@ws-model-proxy/db", () => ({
  default: mockDeep<PrismaClient>(),
}));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: vi.fn(async () => force2fa.required),
}));
vi.mock("@ws-model-proxy/db/node-security", () => ({
  PRODUCT_CREDENTIAL_PREFIXES: { apiKey: "wsmp_key_", agentToken: "wsmp_agt_" },
  credentialDigest: vi.fn((_purpose: string, secret: string) => `digest:${secret}`),
  credentialLookupPrefix: vi.fn((secret: string) => secret.slice(0, 12)),
}));

import prisma from "@ws-model-proxy/db";
import { authenticateApiKey, poolActiveLocalModels, poolRoutes } from "./resolve.js";

const db = vi.mocked(prisma, true);

const NOW = new Date("2026-12-06T00:00:00Z");

beforeEach(() => {
  mockReset(db);
  force2fa.required = false;
});

function mockTargetRow(opts: {
  id: string;
  rmId: string;
  ownerId: string;
  rtId: string;
  instId: string;
  nodeId: string;
}) {
  return {
    id: opts.id,
    health: "HEALTHY",
    lastFailureClass: null,
    consecutiveRetryableFailures: 0,
    lastFailureAt: null,
    nextRetryAt: null,
    halfOpenTrialStartedAt: null,
    lastRoutedAt: null,
    RuntimeModel: {
      id: opts.rmId,
      userId: opts.ownerId,
      upstreamModelId: "qwen",
      type: "LLM",
      detectedCapabilities: ["TEXT_GENERATION"],
      capabilities: [],
      capabilitiesOverridden: false,
      declaredTools: null,
      declaredReasoning: null,
      detectedReasoningConfig: null,
      declaredReasoningConfig: null,
      declaredContextWindow: 32_768,
      declaredMaxOutputTokens: 4_096,
      retired: false,
      transcriptionProfile: null,
      embeddingContract: null,
      Runtime: {
        id: opts.rtId,
        slug: opts.rtId,
        userId: opts.ownerId,
        kind: "ALWAYS_ON",
        User: { banned: false, banExpires: null, deletionRequestedAt: null },
      },
    },
    Instance: {
      id: opts.instId,
      runtimeId: opts.rtId,
      versionId: `ver-${opts.instId}`,
      phase: "READY",
      handle: `handle-${opts.instId}`,
      engineSlots: 4,
      maxModelLen: 32_768,
      observedKvBudgetTokens: null,
      countContext: false,
      cacheGeneration: "gen-1",
      Runtime: {
        kind: "ALWAYS_ON",
        nodeId: opts.nodeId,
        Node: {
          id: opts.nodeId,
          slug: opts.nodeId,
          connection: "ONLINE",
          lastHeartbeatAt: NOW,
        },
      },
      Version: {
        api: "OPENAI",
        engine: "LLAMA_CPP",
        launchHash: "hash-1",
        concurrencyLimit: null,
        contextLimit: null,
        kvBudgetTokens: null,
        advanced: null,
        compat: null,
      },
      Ranks: [
        {
          rank: 0,
          nodeId: opts.nodeId,
          claim: "ACTIVE",
          Node: {
            id: opts.nodeId,
            slug: opts.nodeId,
            connection: "ONLINE",
            lastHeartbeatAt: NOW,
          },
        },
      ],
    },
  };
}

describe("ownHardwareOnly enforcement in resolve.ts (agy SM-01)", () => {
  it("excludes existing contributed local members from poolRoutes when ownHardwareOnly is enabled", async () => {
    db.pool.findUnique.mockResolvedValueOnce({
      id: "pool-1",
      userId: "owner-1",
      Routing: { ownHardwareOnly: true },
      Fallback: null,
      Advanced: null,
      Members: [
        {
          id: "member-own",
          shareId: null,
          weight: 1,
          state: "ACTIVE",
          runtimeModelId: "rm-own",
          Share: null,
        },
        {
          id: "member-contrib",
          shareId: "share-1",
          weight: 1,
          state: "ACTIVE",
          runtimeModelId: "rm-contrib",
          Share: { poolId: "pool-1", canContribute: true, granteeUserId: "contrib-1" },
        },
      ],
    } as never);

    db.executionTarget.findMany.mockResolvedValueOnce([
      mockTargetRow({
        id: "target-own",
        rmId: "rm-own",
        ownerId: "owner-1",
        rtId: "rt-own",
        instId: "inst-own",
        nodeId: "node-own",
      }),
      mockTargetRow({
        id: "target-contrib",
        rmId: "rm-contrib",
        ownerId: "contrib-1",
        rtId: "rt-contrib",
        instId: "inst-contrib",
        nodeId: "node-contrib",
      }),
    ] as never);

    const routes = await poolRoutes("pool-1", NOW);
    expect(routes.map((r) => r.member.id)).toEqual(["member-own"]);
    expect(db.executionTarget.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          runtimeModelId: { in: ["rm-own"] },
        }),
      }),
    );
  });

  it("excludes contributed models from poolActiveLocalModels when ownHardwareOnly is enabled", async () => {
    db.pool.findUnique.mockResolvedValueOnce({
      userId: "owner-1",
      Routing: { ownHardwareOnly: true },
      Members: [
        {
          shareId: "share-1",
          Share: { poolId: "pool-1", canContribute: true, granteeUserId: "contrib-1" },
          RuntimeModel: {
            id: "rm-contrib",
            userId: "contrib-1",
            upstreamModelId: "qwen",
            detectedCapabilities: [],
            capabilities: [],
            capabilitiesOverridden: false,
            declaredTools: null,
            declaredReasoning: null,
            detectedReasoningConfig: null,
            declaredReasoningConfig: null,
            type: "LLM",
            retired: false,
            transcriptionProfile: null,
            embeddingContract: null,
            Runtime: {
              CurrentVersion: { api: "OPENAI" },
              User: { banned: false, banExpires: null, deletionRequestedAt: null },
            },
          },
        },
      ],
    } as never);
    const models = await poolActiveLocalModels("pool-1", NOW);
    expect(models).toEqual([]);
  });
});

describe("authenticateApiKey under global force2fa (agy SM-02)", () => {
  it("refuses /v1 API keys for users without 2FA when force2fa is enabled", async () => {
    const secret = "wsmp_key_1234567890abcdef";
    db.apiKey.findUnique.mockResolvedValueOnce({
      id: "key-1",
      userId: "user-1",
      scope: "ALL_POOLS",
      kind: "KEY",
      oauthClientId: null,
      lookupPrefix: secret.slice(0, 12),
      secretDigest: `digest:${secret}`,
      expiresAt: null,
      lastUsedAt: NOW,
      revokedAt: null,
      User: {
        banned: false,
        banExpires: null,
        deletionRequestedAt: null,
        twoFactorEnabled: false,
      },
    } as never);

    force2fa.required = true;
    expect(await authenticateApiKey(secret, NOW)).toBeNull();

    // Enrolling in 2FA restores API key access immediately.
    db.apiKey.findUnique.mockResolvedValueOnce({
      id: "key-1",
      userId: "user-1",
      scope: "ALL_POOLS",
      kind: "KEY",
      oauthClientId: null,
      lookupPrefix: secret.slice(0, 12),
      secretDigest: `digest:${secret}`,
      expiresAt: null,
      lastUsedAt: NOW,
      revokedAt: null,
      User: {
        banned: false,
        banExpires: null,
        deletionRequestedAt: null,
        twoFactorEnabled: true,
      },
    } as never);
    const identity = await authenticateApiKey(secret, NOW);
    expect(identity).toMatchObject({ userId: "user-1", id: "key-1" });
  });
});
