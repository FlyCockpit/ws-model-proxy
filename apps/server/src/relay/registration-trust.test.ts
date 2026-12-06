import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../../packages/db/prisma/generated/client";

vi.mock("@ws-model-proxy/db", () => ({ default: mockDeep<PrismaClient>() }));

import prisma from "@ws-model-proxy/db";
import {
  checkSessionsAuthority,
  trustLowerColumns,
  writeNodeHeartbeat,
  writeNodeState,
} from "./registration";

const db = vi.mocked(prisma, true);

const FEATURES = {
  terminals: { supported: true, max: 4, approvalRequired: false },
  operatorTerminals: false,
  files: { roots: ["/home/me"], asRoot: false, source: "configured" as const },
  runtimeHosts: [],
  mediaExpand: false,
  liveStt: false,
  secrets: [],
  jobReservations: true,
  rankIdle: true,
  selfUpdate: {
    strategies: ["self-replace" as const],
    instancesSurvive: true,
    remote: "allowed" as const,
  },
};

beforeEach(() => {
  mockReset(db);
  db.$queryRaw.mockResolvedValue([{ acquired: true }] as never);
  db.$transaction.mockImplementation(((fn: (tx: typeof db) => unknown) => fn(db)) as never);
});

describe("trustLowerColumns", () => {
  it("ends a confirmed lowering but keeps who lowered it", () => {
    expect(trustLowerColumns("FULL", "RELAY", true)).toEqual({ trustLowerRequestedAt: null });
  });

  it("keeps a pending lowering while the node still reports Full control", () => {
    expect(trustLowerColumns("FULL", "FULL", true)).toEqual({});
  });

  it("forgets who lowered it when the node raises trust itself", () => {
    expect(trustLowerColumns("RELAY", "FULL", false)).toEqual({ trustLowerRequestedBy: null });
  });

  it("forgets who when the node lowers trust itself", () => {
    expect(trustLowerColumns("FULL", "RELAY", false)).toEqual({ trustLowerRequestedBy: null });
  });

  it("changes nothing when trust stays the same", () => {
    expect(trustLowerColumns("RELAY", "RELAY", false)).toEqual({});
  });

  it("keeps who lowered a node that never said hello when its first hello says Full", () => {
    expect(trustLowerColumns(null, "FULL", true)).toEqual({});
  });

  it("ends a pending lowering when a never-seen node first reports Relay only", () => {
    expect(trustLowerColumns(null, "RELAY", true)).toEqual({ trustLowerRequestedAt: null });
  });
});

describe("writeNodeState (agy SM-07)", () => {
  it("returns stale when supersession occurs between read and fenced slow write (0 affected rows)", async () => {
    db.node.findUnique
      // Initial read sees current generation 3.
      .mockResolvedValueOnce({
        userId: "user-1",
        trust: "FULL",
        trustLowerRequestedAt: null,
        connectionGeneration: 3,
      } as never)
      // Re-read under trustChangeFence.
      .mockResolvedValueOnce({
        trust: "FULL",
        trustLowerRequestedAt: null,
      } as never);
    // Both fast update and slow update affect 0 rows because replica B registered generation 4.
    db.node.updateMany.mockResolvedValue({ count: 0 } as never);

    const result = await writeNodeState({
      nodeId: "node-1",
      generation: 3,
      trust: "full",
      features: FEATURES,
      now: new Date("2026-12-06T00:00:00Z"),
    });
    expect(result).toEqual({ status: "stale" });
  });

  it("returns stale on trust-changing slow path when 0 rows match generation", async () => {
    db.node.findUnique
      .mockResolvedValueOnce({
        userId: "user-1",
        trust: "RELAY",
        trustLowerRequestedAt: null,
        connectionGeneration: 3,
      } as never)
      .mockResolvedValueOnce({
        trust: "RELAY",
        trustLowerRequestedAt: null,
      } as never);
    db.node.updateMany.mockResolvedValue({ count: 0 } as never);

    const result = await writeNodeState({
      nodeId: "node-1",
      generation: 3,
      trust: "full",
      features: FEATURES,
      now: new Date("2026-12-06T00:00:00Z"),
    });
    expect(result).toEqual({ status: "stale" });
  });

  it("returns applied when exactly 1 row matches the generation", async () => {
    db.node.findUnique.mockResolvedValueOnce({
      userId: "user-1",
      trust: "FULL",
      trustLowerRequestedAt: null,
      connectionGeneration: 3,
    } as never);
    db.node.updateMany.mockResolvedValueOnce({ count: 1 } as never);

    const result = await writeNodeState({
      nodeId: "node-1",
      generation: 3,
      trust: "full",
      features: FEATURES,
      now: new Date("2026-12-06T00:00:00Z"),
    });
    expect(result).toEqual({ status: "applied", trustLowerPending: false });
  });
});

describe("writeNodeHeartbeat & checkSessionsAuthority (agy SM-08)", () => {
  const now = new Date("2026-12-06T00:00:00Z");

  it("reports credential_revoked on heartbeat without touching node row", async () => {
    db.nodeCredential.findUnique.mockResolvedValueOnce({
      revokedAt: new Date("2026-12-05T23:59:00Z"),
      Node: { id: "node-1" },
      User: { banned: false, banExpires: null, deletionRequestedAt: null },
    } as never);

    expect(await writeNodeHeartbeat("node-1", 4, now, null, "cred-1")).toBe("credential_revoked");
    expect(db.node.updateMany).not.toHaveBeenCalled();
  });

  it("reports owner_blocked on heartbeat when owner is banned", async () => {
    db.nodeCredential.findUnique.mockResolvedValueOnce({
      revokedAt: null,
      Node: { id: "node-1" },
      User: { banned: true, banExpires: null, deletionRequestedAt: null },
    } as never);

    expect(await writeNodeHeartbeat("node-1", 4, now, null, "cred-1")).toBe("owner_blocked");
    expect(db.node.updateMany).not.toHaveBeenCalled();
  });

  it("reports stale_generation when node generation moved on another replica", async () => {
    db.nodeCredential.findUnique.mockResolvedValueOnce({
      revokedAt: null,
      Node: { id: "node-1" },
      User: { banned: false, banExpires: null, deletionRequestedAt: null },
    } as never);
    db.node.updateMany.mockResolvedValueOnce({ count: 0 } as never);

    expect(await writeNodeHeartbeat("node-1", 4, now, null, "cred-1")).toBe("stale_generation");
  });

  it("batch-checks credentials, owner blocks, and generation supersession", async () => {
    db.nodeCredential.findMany.mockResolvedValueOnce([
      {
        id: "cred-ok",
        nodeId: "node-ok",
        revokedAt: null,
        User: { banned: false, banExpires: null, deletionRequestedAt: null },
      },
      {
        id: "cred-rev",
        nodeId: "node-rev",
        revokedAt: now,
        User: { banned: false, banExpires: null, deletionRequestedAt: null },
      },
      {
        id: "cred-ban",
        nodeId: "node-ban",
        revokedAt: null,
        User: { banned: true, banExpires: null, deletionRequestedAt: null },
      },
      {
        id: "cred-stale",
        nodeId: "node-stale",
        revokedAt: null,
        User: { banned: false, banExpires: null, deletionRequestedAt: null },
      },
    ] as never);
    db.node.findMany.mockResolvedValueOnce([
      { id: "node-ok", connection: "ONLINE", connectionGeneration: 2 },
      { id: "node-rev", connection: "ONLINE", connectionGeneration: 2 },
      { id: "node-ban", connection: "ONLINE", connectionGeneration: 2 },
      { id: "node-stale", connection: "ONLINE", connectionGeneration: 9 },
    ] as never);

    const losses = await checkSessionsAuthority(
      [
        { nodeId: "node-ok", credentialId: "cred-ok", connectionGeneration: 2 },
        { nodeId: "node-rev", credentialId: "cred-rev", connectionGeneration: 2 },
        { nodeId: "node-ban", credentialId: "cred-ban", connectionGeneration: 2 },
        { nodeId: "node-stale", credentialId: "cred-stale", connectionGeneration: 2 },
      ],
      now,
    );
    expect(losses).toEqual([
      { index: 1, loss: "credential_revoked" },
      { index: 2, loss: "owner_blocked" },
      { index: 3, loss: "stale_generation" },
    ]);
  });
});
