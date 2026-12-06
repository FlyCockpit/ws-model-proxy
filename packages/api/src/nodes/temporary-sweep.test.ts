import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";

vi.mock("@ws-model-proxy/db", () => ({ default: mockDeep<PrismaClient>() }));
const publishNodeEvent = vi.hoisted(() => vi.fn());
vi.mock("../lib/node-events", () => ({ publishNodeEvent }));
vi.mock("../lib/graph-write", () => ({
  graphDelete: vi.fn(async (_keys: unknown, run: (tx: unknown) => Promise<unknown>) => run(prisma)),
}));
vi.mock("./fabrics", () => ({
  fabricMemberNodeIds: vi.fn(async () => ["peer-1"]),
  refreshFabricsHashes: vi.fn(async () => undefined),
}));

import prisma from "@ws-model-proxy/db";
import { isTemporaryNodeExpired, sweepExpiredTemporaryNodes } from "./temporary-sweep";

const db = prisma as unknown as ReturnType<typeof mockDeep<PrismaClient>>;

describe("temporary node offline sweep", () => {
  const now = new Date("2026-12-06T00:00:00.000Z");
  const expiredNode = {
    id: "node-temp-1",
    userId: "user-1",
    slug: "temp-gpu",
    connection: "OFFLINE" as const,
    connectionGeneration: 4,
    lastDisconnectedAt: new Date("2026-12-05T23:58:00.000Z"),
    lastHeartbeatAt: new Date("2026-12-05T23:57:50.000Z"),
    createdAt: new Date("2026-12-05T23:00:00.000Z"),
    removeAfterOfflineMs: 60_000n,
  };

  beforeEach(() => {
    mockReset(db);
    publishNodeEvent.mockReset();
    db.profileItem.findMany.mockResolvedValue([] as never);
    db.profileItem.deleteMany.mockResolvedValue({ count: 0 } as never);
    db.instanceRank.findMany.mockResolvedValue([] as never);
    db.instanceReservation.findMany.mockResolvedValue([] as never);
    db.fabricMember.findMany.mockResolvedValue([] as never);
    db.auditEvent.create.mockResolvedValue({ id: "audit-1" } as never);
  });

  it("judges expiry for OFFLINE and crash-stale ONLINE rows past removeAfterOfflineMs", () => {
    expect(isTemporaryNodeExpired(expiredNode, now)).toBe(true);
    // Fresh ONLINE heartbeat is live, never expired.
    expect(
      isTemporaryNodeExpired(
        {
          ...expiredNode,
          connection: "ONLINE",
          lastHeartbeatAt: new Date("2026-12-05T23:59:30.000Z"),
        },
        now,
      ),
    ).toBe(false);
    // Crash-stale ONLINE heartbeat (> 3 min old) expires once past removeAfterOfflineMs.
    expect(
      isTemporaryNodeExpired(
        {
          ...expiredNode,
          connection: "ONLINE",
          lastHeartbeatAt: new Date("2026-12-05T23:50:00.000Z"),
        },
        now,
      ),
    ).toBe(true);
    expect(
      isTemporaryNodeExpired(
        { ...expiredNode, lastDisconnectedAt: new Date("2026-12-05T23:59:30.000Z") },
        now,
      ),
    ).toBe(false);
    expect(isTemporaryNodeExpired({ ...expiredNode, removeAfterOfflineMs: null }, now)).toBe(false);
  });

  it("paginates past non-expired long-retention nodes to delete later expired ones", async () => {
    const longRetention = {
      ...expiredNode,
      id: "node-long-1",
      removeAfterOfflineMs: 86_400_000n,
    };
    db.node.findMany
      .mockResolvedValueOnce([longRetention] as never)
      .mockResolvedValueOnce([expiredNode] as never)
      .mockResolvedValueOnce([] as never);
    db.node.findFirst.mockResolvedValue(expiredNode as never);
    db.node.deleteMany.mockResolvedValue({ count: 1 } as never);

    const count = await sweepExpiredTemporaryNodes({ now, pageSize: 1 });
    expect(count).toBe(1);
    expect(db.node.findMany).toHaveBeenCalledTimes(3);
  });

  it("removes pinned profile items and deletes an expired temporary node", async () => {
    db.node.findMany.mockResolvedValue([expiredNode] as never);
    db.node.findFirst.mockResolvedValue(expiredNode as never);
    db.profileItem.findMany.mockResolvedValue([
      { id: "pi-1", profileId: "prof-1", runtimeId: "rt-1" },
    ] as never);
    db.node.deleteMany.mockResolvedValue({ count: 1 } as never);

    const disconnect = vi.fn(async () => undefined);
    const definitionChanged = vi.fn(async () => undefined);
    const count = await sweepExpiredTemporaryNodes({ now, disconnect, definitionChanged });

    expect(count).toBe(1);
    expect(db.profileItem.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["pi-1"] } },
    });
    expect(db.node.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "node-temp-1",
        userId: "user-1",
        connectionGeneration: 4,
      }),
    });
    expect(db.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actor: "SYSTEM",
          actorUserId: "user-1",
          action: "node.delete",
          resourceId: "node-temp-1",
        }),
      }),
    );
    expect(disconnect).toHaveBeenCalledWith("node-temp-1", "node_deleted");
    expect(publishNodeEvent).toHaveBeenCalledWith({
      type: "node.removed",
      userId: "user-1",
      nodeId: "node-temp-1",
    });
    expect(definitionChanged).toHaveBeenCalledWith(["peer-1"]);
  });

  it("skips deletion when the node reconnected with a newer connectionGeneration", async () => {
    db.node.findMany.mockResolvedValue([expiredNode] as never);
    db.node.findFirst.mockResolvedValue({ ...expiredNode, connectionGeneration: 5 } as never);

    const count = await sweepExpiredTemporaryNodes({ now });

    expect(count).toBe(0);
    expect(db.node.deleteMany).not.toHaveBeenCalled();
    expect(publishNodeEvent).not.toHaveBeenCalled();
  });
});
