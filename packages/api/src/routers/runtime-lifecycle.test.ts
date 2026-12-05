import { createRouterClient } from "@orpc/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";

vi.mock("@ws-model-proxy/db", () => ({
  default: mockDeep<PrismaClient>(),
  Prisma: { DbNull: "DbNull" },
}));
vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    BETTER_AUTH_URL: "https://proxy.example.com",
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
  },
}));
const mailer = vi.hoisted(() => ({
  isEmailConfigured: vi.fn(() => false),
  sendEmail: vi.fn(async () => undefined),
  renderShareInvite: vi.fn(() => ({ subject: "s", html: "h" })),
}));
vi.mock("@ws-model-proxy/mailer", () => mailer);
const fenceLog = vi.hoisted(() => ({ held: [] as string[], deletes: [] as unknown[] }));
vi.mock("@ws-model-proxy/db/capacity-lock-order", async (importOriginal) => {
  const real = await importOriginal<typeof import("@ws-model-proxy/db/capacity-lock-order")>();
  return {
    ...real,
    acquireFences: vi.fn(async (_tx: unknown, requested: Iterable<string>) => {
      fenceLog.held.push(...requested);
      return true;
    }),
    fenceOwners: vi.fn(async (_tx: unknown, userIds: Iterable<string>) => {
      fenceLog.held.push(...[...new Set(userIds)].sort().map((userId) => `00:owner:${userId}`));
    }),
    fenceParentDelete: vi.fn(async (_tx: unknown, scope: unknown) => {
      fenceLog.deletes.push(scope);
      return [];
    }),
    runCapacityOrderedTransaction: vi.fn(
      (db: { $transaction: (work: unknown) => unknown }, work: (tx: unknown) => unknown) =>
        db.$transaction(work),
    ),
  };
});
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: vi.fn(async () => false),
}));

import prisma from "@ws-model-proxy/db";
import { UPDATE_ACCESS_CASES, UPDATE_ACCESS_NOW } from "../lib/node-update-access-test-fixture";
import { CALLERS, OWNER, sessionFor } from "./lane-c-test-helpers";
import { runtimeStop, stopInstancesOnNode } from "./runtime-lifecycle";

const db = vi.mocked(prisma, true);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(UPDATE_ACCESS_NOW);
  mockReset(db);
  db.$transaction.mockImplementation((async (work: (tx: PrismaClient) => unknown) =>
    work(db)) as never);
  db.runtimeOperation.create.mockResolvedValue({ id: "op-1" } as never);
  db.runtimeInstance.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => vi.useRealTimers());

for (const role of ["rank", "reservation"] as const) {
  it.each(UPDATE_ACCESS_CASES)(`STOP ${role}: $label`, async ({ row, access, updateOnly }) => {
    const node = {
      ...row,
      id: "node-1",
      userId: OWNER,
      trust: "FULL",
      trustLowerRequestedAt: null,
    };
    db.runtimeInstance.findMany.mockResolvedValue([
      {
        id: "inst-1",
        Ranks: [{ rank: 0, nodeId: "node-1", claim: "HELD", Node: role === "rank" ? node : null }],
        Reservations:
          role === "reservation"
            ? [{ index: 0, nodeId: "node-1", supersededGeneration: null, Node: node }]
            : [],
      },
    ] as never);
    const dispatchRuntimeOperation = vi.fn();
    const context = {
      auth: CALLERS.person(),
      session: sessionFor(),
      services: { nodes: { relayAccess: () => access }, dispatchRuntimeOperation },
    };
    const result = stopInstancesOnNode(context, OWNER, "node-1");
    if (updateOnly) {
      await expect(result).rejects.toMatchObject({ data: { reason: "upgrade_wsmp" } });
      expect(db.runtimeOperation.create).not.toHaveBeenCalled();
      expect(db.runtimeInstance.updateMany).not.toHaveBeenCalled();
      expect(dispatchRuntimeOperation).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toBe("op-1");
      expect(db.runtimeInstance.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ desiredState: "STOPPED" }) }),
      );
      expect(dispatchRuntimeOperation).toHaveBeenCalledWith({ userId: OWNER, operationId: "op-1" });
    }
  });
}

for (const caller of ["person", "fullAgent"] as const) {
  it.each(UPDATE_ACCESS_CASES)(
    `direct STOP retained launch cleanup, ${caller}: $label`,
    async ({ row, access, updateOnly }) => {
      const fullNode = {
        id: "node-a",
        userId: OWNER,
        trust: "FULL",
        trustLowerRequestedAt: null,
        connection: "ONLINE",
        lastHeartbeatAt: UPDATE_ACCESS_NOW,
        protocolVersion: "4.0",
        rejectedProtocolVersion: null,
        rejectedAt: null,
      };
      db.runtimeInstance.findMany.mockResolvedValue([
        {
          id: "inst-1",
          Ranks: [{ rank: 0, nodeId: fullNode.id, claim: "HELD", Node: fullNode }],
          Reservations: [],
        },
      ] as never);
      db.instanceRank.findUnique.mockResolvedValue({
        claim: "HELD",
        releasedUnprovenAt: null,
        stoppedThroughRun: 0,
      } as never);
      db.instanceStep.findFirst.mockResolvedValue({
        headAddr: null,
        intent: {
          operationId: null,
          runtimeId: "rt-1",
          launchVersionId: "v-1",
          launchHash: "hash",
          rank: 0,
          nnodes: 1,
          handle: "h",
          unitName: "u",
          port: 30000,
          distPort: null,
          fabricId: null,
          placeholders: {},
          timeoutMs: 1000,
          interactive: false,
          reservations: [{ index: 0, nodeId: "node-b", node: "worker" }],
        },
      } as never);
      db.node.findMany.mockResolvedValue([{ ...fullNode, ...row, id: "node-b" }] as never);
      db.runtimeOperation.findUniqueOrThrow.mockResolvedValue({
        id: "op-1",
        userId: OWNER,
        kind: "STOP",
        createdAt: UPDATE_ACCESS_NOW,
        actor: caller === "person" ? "USER" : "AGENT",
        actorUserId: OWNER,
        agentTokenId: caller === "person" ? null : "tok-1",
        Instances: [],
      } as never);
      const dispatchRuntimeOperation = vi.fn();
      const relayAccess = vi.fn((nodeId: string) => (nodeId === "node-b" ? access : "full"));
      const client = createRouterClient(
        { stop: runtimeStop },
        {
          context: {
            auth: CALLERS[caller](),
            session: sessionFor(),
            services: { nodes: { relayAccess }, dispatchRuntimeOperation },
          },
        },
      );
      const result = client.stop({ instanceId: "inst-1" });
      if (updateOnly) {
        await expect(result).rejects.toMatchObject({
          data: { reason: "upgrade_wsmp", subjectId: "node-b" },
        });
        expect(db.runtimeOperation.create).not.toHaveBeenCalled();
        expect(db.runtimeInstance.updateMany).not.toHaveBeenCalled();
        expect(dispatchRuntimeOperation).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toMatchObject({ id: "op-1", kind: "STOP" });
        expect(db.runtimeInstance.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ desiredState: "STOPPED" }) }),
        );
        expect(dispatchRuntimeOperation).toHaveBeenCalledWith({
          userId: OWNER,
          operationId: "op-1",
        });
      }
      expect(relayAccess).toHaveBeenCalledWith("node-b");
    },
  );
}
