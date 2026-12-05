import { expect, it } from "vitest";
import { mockDeep } from "vitest-mock-extended";
import { UPDATE_ACCESS_CASES, UPDATE_ACCESS_NOW } from "../lib/node-update-access-test-fixture";
import { type NodeSummaryRow, toNodeSummary, withLiveRelayAccess } from "./views";

it.each(UPDATE_ACCESS_CASES)("node display: $label", ({ row, access, updateOnly, live }) => {
  const stored: NodeSummaryRow = {
    ...mockDeep<NodeSummaryRow>(),
    ...row,
    lastHeartbeatAt: row.lastHeartbeatAt ?? null,
    id: "node-1",
    slug: "box",
    name: null,
    cliVersion: "1.0.1",
    trust: "FULL",
    trustChangedAt: null,
    trustLowerRequestedAt: null,
    trustLowerRequestedBy: null,
    labels: [],
    declaredResources: null,
    declaredResourcesBy: null,
    nodeInfo: null,
    nodeMetrics: null,
    nodeMetricsAt: null,
    holdAt: null,
    holdNote: null,
    holdProfileId: null,
    removeAfterOfflineMs: null,
    Ranks: [],
    Reservations: [],
    _count: { Runtimes: 0, QueuedCommands: 0 },
  };
  const summary = withLiveRelayAccess(toNodeSummary(stored, UPDATE_ACCESS_NOW), access);
  expect(summary.relayAccess).toBe(updateOnly ? "update_only" : "full");
  expect(summary.connection).toBe(live ? "ONLINE" : "OFFLINE");
  expect(summary.rejectedProtocolVersion).toBe(
    access === "full" ? null : row.rejectedProtocolVersion,
  );
});
