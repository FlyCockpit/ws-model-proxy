import { expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";

vi.mock("@ws-model-proxy/db", () => ({
  default: mockDeep<PrismaClient>(),
  Prisma: { DbNull: null },
}));

import prisma from "@ws-model-proxy/db";
import { TEST_NODE_FEATURES } from "./node-features-test-fixture";
import { UPDATE_ACCESS_CASES, UPDATE_ACCESS_NOW } from "./node-update-access-test-fixture";
import { loadPlacementContext } from "./placement-load";

const db = vi.mocked(prisma, true);
it.each(UPDATE_ACCESS_CASES)(
  "placement eligibility: $label",
  async ({ row, access, updateOnly, live }) => {
    mockReset(db);
    db.node.findMany.mockResolvedValue([
      {
        ...row,
        id: "node-1",
        slug: "box",
        trust: "FULL",
        trustChangedAt: null,
        trustLowerRequestedAt: null,
        labels: [],
        holdAt: null,
        portStart: 30000,
        portEnd: 30999,
        heldDefinitions: [],
        frozenFabrics: [],
        fabricsHash: null,
        heldFabricsHash: null,
        declaredResources: null,
        nodeInfo: null,
        features: TEST_NODE_FEATURES,
        nodeMetrics: null,
        nodeMetricsAt: null,
      },
    ] as never);
    db.$queryRaw.mockResolvedValue([]);
    db.instanceRank.findMany.mockResolvedValue([]);
    db.instanceStep.findMany.mockResolvedValue([]);
    db.runtimeInstance.findMany.mockResolvedValue([]);
    db.fabric.findMany.mockResolvedValue([]);
    const placement = await loadPlacementContext(prisma, {
      userId: "owner-1",
      agent: false,
      now: UPDATE_ACCESS_NOW,
      relayAccess: () => access,
    });
    expect(placement.nodes[0]?.online).toBe(live && !updateOnly);
    expect(placement.nodes[0]?.needsUpdate ?? false).toBe(updateOnly);
    expect(db.node.findMany.mock.calls[0]?.[0]?.select).toMatchObject({
      protocolVersion: true,
      rejectedProtocolVersion: true,
      rejectedAt: true,
      lastHeartbeatAt: true,
    });
  },
);
