import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../../packages/db/prisma/generated/client";

vi.mock("@ws-model-proxy/db", () => ({ default: mockDeep<PrismaClient>() }));
vi.mock("@ws-model-proxy/db/capacity-lock-order", () => ({
  acquireFences: vi.fn(async () => true),
  fences: { owner: (userId: string) => `owner:${userId}` },
  runCapacityOrderedTransaction: vi.fn(
    (db: { $transaction: (work: unknown) => unknown }, work: unknown) => db.$transaction(work),
  ),
}));

import { NODE_HEARTBEAT_STALE_MS } from "@ws-model-proxy/api/lib/node-liveness";
import { nodeUpdateOnly } from "@ws-model-proxy/api/lib/node-update-access";
import prisma from "@ws-model-proxy/db";
import { DbNull } from "@ws-model-proxy/db/json-null";
import {
  type NodeHelloFacts,
  recordRejectedNodeHello,
  registerNodeHello,
  writeNodeHeartbeat,
} from "./registration.js";

const db = vi.mocked(prisma, true);
const identity = {
  credentialId: "cred-1",
  nodeId: "node-1",
  userId: "owner-1",
  identityPublicKey: "key",
};

function hello(extra: Partial<NodeHelloFacts> = {}): NodeHelloFacts {
  return {
    slug: "box-1",
    version: "0.4.3",
    identityPublicKey: "key",
    trust: "full",
    features: {} as never,
    build: { commit: null, installMethod: "script", target: "x86_64-unknown-linux-gnu" },
    definitions: [],
    heldMetricCommandsHash: null,
    heldFabricsHash: null,
    ...extra,
  };
}

beforeEach(() => {
  mockReset(db);
  db.$transaction.mockImplementation((async (work: (tx: unknown) => unknown) => work(db)) as never);
  db.nodeCredential.findUnique.mockResolvedValue({
    revokedAt: null,
    identityPublicKey: "key",
    User: { banned: false, banExpires: null, deletionRequestedAt: null },
    Node: {
      id: "node-1",
      userId: "owner-1",
      slug: "box-1",
      trust: "FULL",
      trustLowerRequestedAt: null,
    },
  } as never);
  db.node.updateMany.mockResolvedValue({ count: 1 });
  db.node.update.mockResolvedValue({ connectionGeneration: 4 } as never);
  db.nodeCredential.update.mockResolvedValue({} as never);
});

describe("registerNodeHello stores the self-update facts", () => {
  it("writes the reported build and environment", async () => {
    const build = {
      commit: "0123456789abcdef0123456789abcdef01234567",
      installMethod: "script" as const,
      target: "x86_64-unknown-linux-gnu",
    };
    await registerNodeHello({
      identity,
      hello: hello({ build, environment: { wsl: true } }),
      protocolVersion: "4.0",
    });
    expect(db.node.update.mock.calls[0]?.[0].data).toMatchObject({
      cliVersion: "0.4.3",
      cliBuild: build,
      environment: { wsl: true },
    });
  });

  it("stores the required build and clears an absent environment", async () => {
    await registerNodeHello({ identity, hello: hello(), protocolVersion: "4.0" });
    expect(db.node.update.mock.calls[0]?.[0].data).toMatchObject({
      cliBuild: { commit: null, installMethod: "script", target: "x86_64-unknown-linux-gnu" },
      environment: DbNull,
    });
  });
});

it.each([false, true])("registration stores durable update-only marker: %s", async (updateOnly) => {
  await registerNodeHello({ identity, hello: hello(), protocolVersion: "4.0", updateOnly });
  expect(db.node.update.mock.calls[0]?.[0].data).toMatchObject({
    protocolVersion: "4.0",
    rejectedProtocolVersion: updateOnly ? "4.0" : null,
    rejectedAt: null,
  });
});

it("a refused hello always stamps rejectedAt", async () => {
  await recordRejectedNodeHello(
    identity,
    { protocolVersion: "4.0", cliVersion: "1.0.1" },
    new Date(),
  );
  expect(db.node.updateMany.mock.calls[0]?.[0].data).toMatchObject({
    rejectedProtocolVersion: "4.0",
    rejectedAt: expect.any(Date),
  });
});

it.each([
  { label: "full", updateOnly: false, heartbeatAge: 0, protectedMarker: false },
  { label: "live update-only", updateOnly: true, heartbeatAge: 0, protectedMarker: true },
  {
    label: "update-only at the stale boundary",
    updateOnly: true,
    heartbeatAge: NODE_HEARTBEAT_STALE_MS,
    protectedMarker: true,
  },
  {
    label: "stale ONLINE update-only",
    updateOnly: true,
    heartbeatAge: NODE_HEARTBEAT_STALE_MS + 1,
    protectedMarker: false,
  },
  {
    label: "update-only before the first heartbeat",
    updateOnly: true,
    heartbeatAge: null,
    protectedMarker: true,
  },
])(
  "a refused duplicate protects only a live access marker: $label",
  async ({ updateOnly, heartbeatAge, protectedMarker }) => {
    const now = new Date();
    const row = {
      id: identity.nodeId,
      userId: identity.userId,
      connection: "ONLINE" as const,
      connectionGeneration: 4,
      protocolVersion: "4.0",
      rejectedProtocolVersion: null as string | null,
      rejectedAt: null as Date | null,
      lastHeartbeatAt: now as Date | null,
    };
    const matches = (where: unknown): boolean => {
      if (!where || typeof where !== "object") return true;
      return Object.entries(where).every(([key, filter]) => {
        if (key === "AND") return (Array.isArray(filter) ? filter : [filter]).every(matches);
        if (key === "OR") return (Array.isArray(filter) ? filter : [filter]).some(matches);
        if (key === "NOT") return !(Array.isArray(filter) ? filter : [filter]).some(matches);
        const value: unknown = Reflect.get(row, key);
        if (filter !== null && typeof filter === "object") {
          if ("equals" in filter)
            return (
              value !== null &&
              value ===
                (filter.equals === db.node.fields.protocolVersion
                  ? row.protocolVersion
                  : filter.equals)
            );
          if ("lt" in filter)
            return value instanceof Date && filter.lt instanceof Date && value < filter.lt;
          if ("not" in filter) {
            const other =
              filter.not === db.node.fields.protocolVersion ? row.protocolVersion : filter.not;
            return value !== other && (other === null || value !== null);
          }
        }
        return value === filter;
      });
    };
    db.node.update.mockImplementation(((args: { data: object }) => {
      Object.assign(row, args.data, { connectionGeneration: 4 });
      return Promise.resolve({ connectionGeneration: 4 });
    }) as never);
    db.node.updateMany.mockImplementation(((args: { where?: unknown; data: object }) => {
      if (!matches(args.where)) return Promise.resolve({ count: 0 });
      Object.assign(row, args.data);
      return Promise.resolve({ count: 1 });
    }) as never);
    await registerNodeHello({ identity, hello: hello(), protocolVersion: "4.0", updateOnly, now });
    row.lastHeartbeatAt = heartbeatAge === null ? null : new Date(now.getTime() - heartbeatAge);
    await recordRejectedNodeHello(identity, { protocolVersion: "3.0", cliVersion: "old" }, now);
    expect(row.rejectedProtocolVersion).toBe(protectedMarker ? "4.0" : "3.0");
    expect(row.rejectedAt).toEqual(protectedMarker ? null : now);
    const heartbeatAt = new Date(now.getTime() + 60_000);
    await writeNodeHeartbeat(identity.nodeId, 4, heartbeatAt);
    expect(row.lastHeartbeatAt).toEqual(heartbeatAt);
    expect(nodeUpdateOnly(row, null, heartbeatAt)).toBe(protectedMarker);
    // The live update-only session's own heartbeat (fenced by its generation) restores an
    // overwritten marker; a full session's heartbeat never creates one.
    const resumedAt = new Date(heartbeatAt.getTime() + 60_000);
    await writeNodeHeartbeat(identity.nodeId, 4, resumedAt, updateOnly ? "4.0" : null);
    expect(nodeUpdateOnly(row, null, resumedAt)).toBe(updateOnly);
    // Another session's generation changes nothing.
    const before = { ...row };
    await writeNodeHeartbeat(identity.nodeId, 5, new Date(resumedAt.getTime() + 1), "4.0");
    expect(row).toEqual(before);
  },
);
