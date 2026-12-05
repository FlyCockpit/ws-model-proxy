import { createRouterClient } from "@orpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";

vi.mock("@ws-model-proxy/db", () => ({
  default: mockDeep<PrismaClient>(),
  Prisma: { DbNull: "DbNull" },
}));
const fenceLog = vi.hoisted(() => ({ held: [] as string[], deletes: [] as unknown[] }));
vi.mock("@ws-model-proxy/db/capacity-lock-order", async (importOriginal) => {
  const real = await importOriginal<typeof import("@ws-model-proxy/db/capacity-lock-order")>();
  return {
    ...real,
    acquireFences: vi.fn(async (_tx: unknown, requested: Iterable<string>) => {
      fenceLog.held.push(...requested);
      return true;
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
vi.mock("@ws-model-proxy/db/node-security", () => ({
  credentialDigest: vi.fn((_purpose: string, secret: string) => `digest(${secret.length})`),
}));
// The queued-command notice pulls in the mailer; without SMTP it sends nothing.
vi.mock("@ws-model-proxy/env/shared", () => ({ env: {} }));
vi.mock("@ws-model-proxy/env/server", () => ({
  env: { BETTER_AUTH_URL: "https://proxy.example.com" },
}));
vi.mock("@ws-model-proxy/auth", () => ({ auth: { api: {} } }));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: vi.fn(async () => false),
}));

import prisma from "@ws-model-proxy/db";
import type { CallerAuth } from "../contracts/auth-context";
import { type NodeEvent, onNodeEvent } from "../lib/node-events";
import { TEST_NODE_FEATURES } from "../lib/node-features-test-fixture";
import { liveNodeWhere, NODE_HEARTBEAT_STALE_MS } from "../lib/node-liveness";
import { UPDATE_ACCESS_CASES, UPDATE_ACCESS_NOW } from "../lib/node-update-access-test-fixture";
import { nodesRouter } from "../routers/nodes";
import {
  contextFor,
  FULL_AGENT,
  NOT_A_PERSON,
  PERSON,
  procedureAt,
  READ_AGENT,
} from "./lane-b-test-helpers";
import { nodeTrustView } from "./trust";

const db = vi.mocked(prisma, true);
const NOW = new Date("2026-11-03T12:00:00.000Z");

function nodeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "node-1",
    slug: "box",
    name: null,
    connection: "ONLINE",
    lastHeartbeatAt: new Date("2026-10-06T10:00:00Z"),
    cliVersion: "0.4.0",
    rejectedProtocolVersion: null,
    rejectedAt: null,
    trust: "FULL",
    trustChangedAt: null,
    trustLowerRequestedAt: null,
    labels: ["gpu"],
    declaredResources: null,
    nodeInfo: { memoryTotalMiB: 65536, nodeKind: "discrete" },
    nodeMetrics: null,
    nodeMetricsAt: null,
    holdAt: null,
    holdNote: null,
    holdProfileId: null,
    removeAfterOfflineMs: null,
    Ranks: [],
    _count: { Runtimes: 1, QueuedCommands: 2 },
    hostname: "box.local",
    features: null,
    heldDefinitions: [],
    portStart: 30000,
    portEnd: 30999,
    metricCommands: [],
    metricCommandsHash: null,
    heldMetricCommandsHash: null,
    fabricsHash: null,
    heldFabricsHash: null,
    commandMaxMs: 86_400_000,
    detectedServers: null,
    detectedServersAt: null,
    FabricMembers: [],
    QueuedCommands: [],
    ...overrides,
  };
}

function client(auth = PERSON, services?: Parameters<typeof contextFor>[1]) {
  return createRouterClient(nodesRouter, { context: contextFor(auth, services) });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mockReset(db);
  db.$transaction.mockImplementation(((fn: (tx: typeof db) => unknown) => fn(db)) as never);
  db.runtime.findMany.mockResolvedValue([]);
  db.node.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("nodeTrustView", () => {
  it("treats a node that never said hello as Relay only, not frozen", () => {
    expect(
      nodeTrustView({ trust: null, trustChangedAt: null, trustLowerRequestedAt: null }),
    ).toMatchObject({ effective: "RELAY", frozen: false, lowerPending: false });
  });
  it("applies a person's lower request before the node confirms", () => {
    expect(
      nodeTrustView({ trust: "FULL", trustChangedAt: null, trustLowerRequestedAt: new Date() }),
    ).toMatchObject({ reported: "FULL", effective: "RELAY", lowerPending: true, frozen: true });
  });
  it("is Full only when the node reports Full and nothing is pending", () => {
    expect(
      nodeTrustView({ trust: "FULL", trustChangedAt: null, trustLowerRequestedAt: null }).effective,
    ).toBe("FULL");
  });
});

describe("human-only node procedures", () => {
  const HUMAN_CALLS: ReadonlyArray<[string, unknown]> = [
    ["setHold", { nodeId: "node-1", hold: true }],
    ["setTemporary", { nodeId: "node-1", removeAfterOfflineMs: 3_600_000 }],
    ["rename", { nodeId: "node-1", name: "x" }],
    ["delete", { nodeId: "node-1" }],
    ["lowerTrustPreview", { nodeId: "node-1" }],
    ["lowerTrust", { nodeId: "node-1" }],
    ["fabrics.rename", { fabricId: "f-1", name: "qsfp" }],
    ["fabrics.delete", { fabricId: "f-1" }],
    ["enrollmentCodes.create", {}],
    ["enrollmentCodes.revoke", { codeId: "c-1" }],
    ["credentials.revoke", { credentialId: "cr-1" }],
  ];
  for (const [label, auth] of NOT_A_PERSON)
    for (const [path, input] of HUMAN_CALLS)
      it(`refuses ${path} for a ${label} before touching the database`, async () => {
        await expect(procedureAt(client(auth as typeof PERSON), path)(input)).rejects.toMatchObject(
          {
            code: expect.stringMatching(/^(FORBIDDEN|NOT_FOUND|UNAUTHORIZED)$/),
          },
        );
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(db.node.updateMany).not.toHaveBeenCalled();
        expect(db.nodeEnrollmentCode.create).not.toHaveBeenCalled();
        expect(db.node.findFirst).not.toHaveBeenCalled();
      });
});

describe("nodes.list / get", () => {
  it.each(["standard", "isolated"])(
    "projects known features from stored pre-release features with legacy policy %s",
    async (agentCommands) => {
      const features = {
        ...TEST_NODE_FEATURES,
        terminals: { ...TEST_NODE_FEATURES.terminals, shells: ["pwsh"] },
        secrets: [{ name: "WSMP_SECRET_HF", updatedAt: "2026-10-01T00:00:00.000Z" }],
      };
      const row = nodeRow({ features: { ...features, agentCommands } });
      db.node.findMany.mockResolvedValueOnce([row] as never);
      const list = await client().list({});
      expect(list.nodes[0]).toMatchObject({
        terminalShells: ["pwsh"],
        secretNames: ["WSMP_SECRET_HF"],
      });
      db.node.findFirst.mockResolvedValueOnce(row as never);
      const detail = await client().get({ nodeId: "node-1" });
      expect(detail.features).toEqual(features);
      expect(detail.secrets).toEqual(features.secrets);
    },
  );

  it("lists a node that reported browser terminals off, not one that reported nothing", async () => {
    db.node.findMany.mockResolvedValueOnce([
      nodeRow({
        features: {
          ...TEST_NODE_FEATURES,
          terminals: { ...TEST_NODE_FEATURES.terminals, supported: false },
        },
      }),
      nodeRow({ features: null }),
    ] as never);
    const { nodes } = await client().list({});
    expect(nodes.map((node) => node.browserTerminalsOff)).toEqual([true, undefined]);
  });

  it("lists summaries for the caller's nodes only (agents too)", async () => {
    db.node.findMany.mockResolvedValueOnce([nodeRow()] as never);
    const out = await client(FULL_AGENT).list({});
    expect(db.node.findMany.mock.calls[0]?.[0]?.where).toEqual({ userId: "owner-1" });
    expect(out.nodes[0]).toMatchObject({
      slug: "box",
      connection: "OFFLINE",
      hardwareKind: "discrete",
      alwaysOnRuntimes: 1,
      needsYou: 2,
      trust: { effective: "FULL" },
    });
  });

  it.each([new Date(NOW.getTime() - 10_000), null])(
    "lists a live node with heartbeat %s as ONLINE",
    async (lastHeartbeatAt) => {
      db.node.findMany.mockResolvedValueOnce([nodeRow({ lastHeartbeatAt })] as never);
      const out = await client(FULL_AGENT).list({});
      expect(out.nodes[0]?.connection).toBe("ONLINE");
    },
  );

  it("answers ONLINE in the detail for a fresh heartbeat", async () => {
    db.node.findFirst.mockResolvedValueOnce(nodeRow({ lastHeartbeatAt: new Date() }) as never);
    expect((await client().get({ nodeId: "node-1" })).connection).toBe("ONLINE");
  });

  it("answers NOT_FOUND for another user's node", async () => {
    db.node.findFirst.mockResolvedValueOnce(null);
    await expect(client().get({ nodeId: "node-x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(db.node.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      id: "node-x",
      userId: "owner-1",
    });
  });

  it("builds the detail: hardware with sources, fabrics, held definitions", async () => {
    db.node.findFirst.mockResolvedValueOnce(
      nodeRow({
        declaredResources: { reservedMemoryGb: 8 },
        heldDefinitions: [{ runtimeId: "rt-1", versionId: "v-2", launchHash: "a".repeat(64) }],
        FabricMembers: [
          {
            ip: "10.0.0.1",
            Fabric: {
              id: "f-1",
              name: "qsfp",
              Members: [
                { nodeId: "node-1", ip: "10.0.0.1", Node: { slug: "box" } },
                { nodeId: "node-2", ip: "10.0.0.2", Node: { slug: "box2" } },
              ],
            },
          },
        ],
      }) as never,
    );
    db.runtime.findMany.mockResolvedValueOnce([{ id: "rt-1", currentVersionId: "v-2" }] as never);
    const detail = await client().get({ nodeId: "node-1" });
    expect(detail.connection).toBe("OFFLINE");
    expect(detail.hardware.memoryGb).toEqual({ value: 64, source: "detected" });
    expect(detail.hardware.reservedMemoryGb).toEqual({ value: 8, source: "browser" });
    expect(detail.hardware.usableMemoryGb).toBe(56);
    expect(detail.fabrics).toEqual([
      {
        fabricId: "f-1",
        name: "qsfp",
        ip: "10.0.0.1",
        peers: [{ nodeId: "node-2", slug: "box2", ip: "10.0.0.2" }],
      },
    ]);
    expect(detail.heldDefinitions[0]?.current).toBe(true);
    expect(detail.portRange).toEqual([30000, 30999]);
  });
});

describe("nodes.deleteOffline (MCP node_delete)", () => {
  const fullNode = (id: string) => ({
    id,
    userId: "owner-1",
    slug: id,
    trust: "FULL",
    trustLowerRequestedAt: null,
  });
  /** The instance the deletion stops: its head here, its worker reservation elsewhere. */
  function occupant(worker: Record<string, unknown> | null, supersededGeneration: number | null) {
    return {
      id: "inst-1",
      userId: "owner-1",
      Ranks: [{ rank: 0, nodeId: "node-1", claim: "HELD", Node: fullNode("node-1") }],
      Reservations: [
        {
          index: 0,
          nodeId: worker ? worker.id : null,
          supersededGeneration,
          Node: worker,
        },
      ],
    };
  }

  function setupDelete(
    connection: "ONLINE" | "OFFLINE",
    deleted = 1,
    affected: unknown[] = [occupant(fullNode("worker"), null)],
    lastHeartbeatAt: Date | null = new Date(),
  ) {
    db.node.deleteMany.mockResolvedValueOnce({ count: deleted });
    db.node.findFirst.mockResolvedValueOnce({
      id: "node-1",
      slug: "box",
      connection,
      lastHeartbeatAt,
    } as never);
    db.profileItem.findFirst.mockResolvedValueOnce(null);
    db.runtimeInstance.findMany.mockResolvedValueOnce(affected as never);
    db.instanceRank.findMany.mockResolvedValueOnce([{ instanceId: "inst-1" }] as never);
    db.instanceReservation.findMany.mockResolvedValueOnce([] as never);
    db.fabricMember.findMany.mockResolvedValue([] as never);
  }

  it.each([NOW, null])(
    "refuses an online node with heartbeat %s (node_online) and deletes nothing",
    async (lastHeartbeatAt) => {
      setupDelete("ONLINE", 1, undefined, lastHeartbeatAt);
      await expect(
        client(FULL_AGENT).deleteOffline({ nodeId: "node-1", confirm: "DELETE" }),
      ).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "node_online" } });
      expect(db.node.delete).not.toHaveBeenCalled();
      expect(db.node.deleteMany).not.toHaveBeenCalled();
    },
  );

  it("deletes a stale ONLINE node (no heartbeat for 3 min)", async () => {
    setupDelete("ONLINE", 1, undefined, new Date(NOW.getTime() - 4 * 60_000));
    const out = await client(FULL_AGENT).deleteOffline({ nodeId: "node-1", confirm: "DELETE" });
    expect(out).toEqual({ deleted: true, stoppedInstances: ["inst-1"] });
    expect(db.node.deleteMany).toHaveBeenCalledWith({
      where: { id: "node-1", userId: "owner-1", NOT: liveNodeWhere(NOW) },
    });
  });

  it("refuses deletion when a stale ONLINE node sent a heartbeat after the check", async () => {
    setupDelete("ONLINE", 0, undefined, new Date(NOW.getTime() - NODE_HEARTBEAT_STALE_MS - 1));
    await expect(
      client(FULL_AGENT).deleteOffline({ nodeId: "node-1", confirm: "DELETE" }),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "node_online" } });
    expect(db.node.deleteMany).toHaveBeenCalledWith({
      where: { id: "node-1", userId: "owner-1", NOT: liveNodeWhere(NOW) },
    });
    expect(db.auditEvent.create).not.toHaveBeenCalled();
  });

  it("refuses a node that came online after the check, inside the same transaction", async () => {
    setupDelete("OFFLINE", 0);
    await expect(
      client(FULL_AGENT).deleteOffline({ nodeId: "node-1", confirm: "DELETE" }),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "node_online" } });
    expect(db.auditEvent.create).not.toHaveBeenCalled();
  });

  it("deletes an offline node and audits its slug and id, never credentials", async () => {
    setupDelete("OFFLINE");
    const out = await client(FULL_AGENT).deleteOffline({
      nodeId: "node-1",
      confirm: "DELETE",
      note: "old box",
    });
    expect(out).toEqual({ deleted: true, stoppedInstances: ["inst-1"] });
    expect(db.node.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      id: "node-1",
      userId: "owner-1",
    });
    expect(db.node.deleteMany).toHaveBeenCalledWith({
      where: { id: "node-1", userId: "owner-1", NOT: liveNodeWhere(NOW) },
    });
    expect(db.node.delete).not.toHaveBeenCalled();
    const audit = db.auditEvent.create.mock.calls[0]?.[0]?.data;
    expect(audit).toMatchObject({
      actor: "AGENT",
      agentTokenId: "tok-1",
      action: "node.delete",
      resourceType: "node",
      resourceId: "node-1",
      before: { slug: "box" },
      after: { stoppedInstances: ["inst-1"], note: "old box" },
    });
    expect(JSON.stringify(audit)).not.toMatch(/credential|secret|wsmp_node_/i);
  });

  it.each([
    ["a Relay-only worker", occupant({ ...fullNode("worker"), trust: "RELAY" }, null), "worker"],
    [
      "a worker being lowered",
      occupant({ ...fullNode("worker"), trustLowerRequestedAt: new Date() }, null),
      "worker",
    ],
    [
      "a replaced run's Relay-only worker",
      occupant({ ...fullNode("worker"), trust: "RELAY" }, 2),
      "worker",
    ],
    ["a deleted worker", occupant(null, null), "inst-1"],
  ] as const)(
    "refuses an agent's deletion that stops an instance holding %s (trust_relay)",
    async (_name, affected, subject) => {
      setupDelete("OFFLINE", 1, [affected]);
      await expect(
        client(FULL_AGENT).deleteOffline({ nodeId: "node-1", confirm: "DELETE" }),
      ).rejects.toMatchObject({ data: { reason: "trust_relay", subjectId: subject } });
      expect(db.node.deleteMany).not.toHaveBeenCalled();
      // Every instance the trigger stops or releases here, through the shared occupancy read.
      expect(db.runtimeInstance.findMany.mock.calls[0]?.[0]).toMatchObject({
        where: { desiredState: { not: null } },
      });
    },
  );

  it("refuses an agent's deletion of a worker whose instance's head is Relay-only", async () => {
    setupDelete("OFFLINE", 1, [
      {
        id: "inst-1",
        userId: "owner-1",
        Ranks: [
          {
            rank: 0,
            nodeId: "relay-head",
            claim: "HELD",
            Node: { ...fullNode("relay-head"), trust: "RELAY" },
          },
        ],
        Reservations: [
          { index: 0, nodeId: "node-1", supersededGeneration: null, Node: fullNode("node-1") },
        ],
      },
    ]);
    await expect(
      client(FULL_AGENT).deleteOffline({ nodeId: "node-1", confirm: "DELETE" }),
    ).rejects.toMatchObject({ data: { reason: "trust_relay", subjectId: "relay-head" } });
  });

  it("is refused for a read-only agent before reading the node", async () => {
    await expect(
      client(READ_AGENT).deleteOffline({ nodeId: "node-1", confirm: "DELETE" }),
    ).rejects.toBeDefined();
    expect(db.node.findFirst).not.toHaveBeenCalled();
  });
});

describe("nodes.update", () => {
  const trustRow = {
    id: "node-1",
    trust: "FULL",
    trustChangedAt: null,
    trustLowerRequestedAt: null,
    heldMetricCommandsHash: null,
  };

  it("refuses everyone on a Relay-only node (trust_relay)", async () => {
    db.node.findFirst.mockResolvedValueOnce({ ...trustRow, trust: "RELAY" } as never);
    await expect(client().update({ nodeId: "node-1", labels: ["a"] })).rejects.toMatchObject({
      code: "FORBIDDEN",
      data: { reason: "trust_relay" },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("treats a pending lower as Relay only", async () => {
    db.node.findFirst.mockResolvedValueOnce({
      ...trustRow,
      trustLowerRequestedAt: new Date(),
    } as never);
    await expect(
      client(FULL_AGENT).update({ nodeId: "node-1", portRange: [31000, 31010] }),
    ).rejects.toMatchObject({ data: { reason: "trust_relay" } });
  });

  it("refuses a metric command shell the node does not have, and an argv for cmd", async () => {
    const linux = {
      ...trustRow,
      slug: "box",
      nodeInfo: null,
      features: {
        terminals: { supported: true, max: 4, approvalRequired: false },
        operatorTerminals: false,
        files: { roots: null, asRoot: false, source: "default" },
        runtimeHosts: [],
        mediaExpand: true,
        liveStt: true,
        secrets: [],
        jobReservations: true,
        rankIdle: true,
        selfUpdate: { strategies: ["self-replace"], instancesSurvive: true, remote: "allowed" },
        launch: { platform: "linux", management: ["process", "service"], shells: ["sh"] },
      },
    };
    const metric = {
      name: "gpu_power",
      command: "Get-Counter",
      intervalSecs: 5,
      timeoutSecs: 5,
      format: "lines" as const,
    };
    db.node.findFirst.mockResolvedValueOnce(linux as never);
    await expect(
      client().update({ nodeId: "node-1", metricCommands: [{ ...metric, shell: "pwsh" }] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", data: { reason: "shell_unavailable" } });
    await expect(
      client().update({
        nodeId: "node-1",
        metricCommands: [{ ...metric, command: ["nvidia-smi"], shell: "cmd" }],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a read-only agent before reading the node", async () => {
    await expect(
      client(READ_AGENT).update({ nodeId: "node-1", labels: ["a"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.node.findFirst).not.toHaveBeenCalled();
  });

  it("takes no secrets (they have their own procedures)", async () => {
    await expect(
      client().update({
        nodeId: "node-1",
        secrets: { set: [{ name: "WSMP_SECRET_HF", value: "hf_x" }] },
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(db.node.findFirst).not.toHaveBeenCalled();
  });

  it("writes the definition, audits the agent and pushes to the node", async () => {
    const definitionChanged = vi.fn(async () => undefined);
    db.node.findFirst
      .mockResolvedValueOnce(trustRow as never)
      .mockResolvedValueOnce(nodeRow() as never);
    db.node.updateMany.mockResolvedValueOnce({ count: 1 });
    await client(FULL_AGENT, { definitionChanged }).update({
      nodeId: "node-1",
      labels: ["gpu", "big"],
      portRange: [31000, 31099],
      note: "more ports",
    });
    expect(db.node.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "node-1", userId: "owner-1", trust: "FULL", trustLowerRequestedAt: null },
      data: { labels: ["gpu", "big"], portStart: 31000, portEnd: 31099 },
    });
    expect(db.nodeAuditEvent.create.mock.calls[0]?.[0]?.data).toMatchObject({
      actor: "AGENT",
      agentTokenId: "tok-1",
      kind: "node_update",
      subject: "node:labels,portRange",
      reason: "more ports",
    });
    expect(definitionChanged).toHaveBeenCalledWith(["node-1"]);
  });

  it("records who declared the hardware, and shows an agent's declaration as source agent", async () => {
    db.node.findFirst
      .mockResolvedValueOnce(trustRow as never)
      .mockResolvedValueOnce(nodeRow() as never);
    db.node.updateMany.mockResolvedValueOnce({ count: 1 });
    await client(FULL_AGENT).update({ nodeId: "node-1", hardware: { reservedMemoryGb: 8 } });
    expect(db.node.updateMany.mock.calls[0]?.[0]?.data).toMatchObject({
      declaredResources: { reservedMemoryGb: 8 },
      declaredResourcesBy: "AGENT",
    });

    db.node.findFirst.mockResolvedValueOnce(
      nodeRow({
        declaredResources: { reservedMemoryGb: 8 },
        declaredResourcesBy: "AGENT",
      }) as never,
    );
    const byAgent = await client().get({ nodeId: "node-1" });
    expect(byAgent.hardware.reservedMemoryGb).toEqual({ value: 8, source: "agent" });

    db.node.findFirst
      .mockResolvedValueOnce(trustRow as never)
      .mockResolvedValueOnce(nodeRow() as never);
    db.node.updateMany.mockResolvedValueOnce({ count: 1 });
    await client().update({ nodeId: "node-1", hardware: null });
    expect(db.node.updateMany.mock.calls[1]?.[0]?.data).toMatchObject({
      declaredResourcesBy: null,
    });
  });

  it("replaces fabric memberships and refreshes every affected member's hash", async () => {
    db.node.findFirst
      .mockResolvedValueOnce(trustRow as never)
      .mockResolvedValueOnce(nodeRow() as never);
    db.fabricMember.findMany
      // current memberships of node-1
      .mockResolvedValueOnce([] as never)
      // members of the touched fabric
      .mockResolvedValueOnce([{ nodeId: "node-1" }, { nodeId: "node-2" }] as never)
      // memberships for hashing
      .mockResolvedValueOnce([
        {
          nodeId: "node-1",
          ip: "10.0.0.1",
          fabricId: "f-1",
          Fabric: { name: "qsfp", Members: [{ ip: "10.0.0.2" }, { ip: "10.0.0.1" }] },
        },
      ] as never);
    db.fabric.upsert.mockResolvedValueOnce({ id: "f-1" } as never);
    db.node.updateMany.mockResolvedValueOnce({ count: 1 });
    await client().update({ nodeId: "node-1", fabrics: [{ name: "qsfp", ip: "10.0.0.1" }] });
    expect(db.fabricMember.create.mock.calls[0]?.[0]?.data).toEqual({
      userId: "owner-1",
      fabricId: "f-1",
      nodeId: "node-1",
      ip: "10.0.0.1",
    });
    const hashed = db.node.updateMany.mock.calls.slice(1).map((call) => call[0]?.where);
    expect(hashed).toEqual([
      { id: "node-1", userId: "owner-1" },
      { id: "node-2", userId: "owner-1" },
    ]);
  });

  it("refuses when trust was lowered between the read and the write", async () => {
    db.node.findFirst.mockResolvedValueOnce(trustRow as never);
    db.node.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(client().update({ nodeId: "node-1", labels: ["a"] })).rejects.toMatchObject({
      data: { reason: "trust_relay" },
    });
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
  });

  it("refuses an OAuth connection without Full level", async () => {
    await expect(
      client({
        kind: "oauth_access_token",
        userId: "owner-1",
        grantId: "g",
        access: { scopes: ["read"], nodeIds: null },
      } as never).update({ nodeId: "node-1", labels: ["a"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses changing an address a running multi-node instance uses (fabric_in_use)", async () => {
    db.node.findFirst.mockResolvedValueOnce(trustRow as never);
    db.node.updateMany.mockResolvedValueOnce({ count: 1 });
    db.fabricMember.findMany.mockResolvedValueOnce([
      { id: "m-1", fabricId: "f-1", ip: "10.0.0.1", Fabric: { name: "qsfp" } },
    ] as never);
    db.runtimeInstance.findFirst.mockResolvedValueOnce({ fabricId: "f-1" } as never);
    await expect(
      client().update({ nodeId: "node-1", fabrics: [{ name: "qsfp", ip: "10.0.0.9" }] }),
    ).rejects.toMatchObject({ data: { reason: "fabric_in_use" } });
    expect(db.fabricMember.update).not.toHaveBeenCalled();
  });

  it("maps a duplicate fabric address to CONFLICT", async () => {
    db.node.findFirst.mockResolvedValueOnce(trustRow as never);
    db.$transaction.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    await expect(
      client().update({ nodeId: "node-1", fabrics: [{ name: "qsfp", ip: "10.0.0.2" }] }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("hold, temporary, rename", () => {
  it("a person's hold clears any profile attribution", async () => {
    db.node.updateMany.mockResolvedValueOnce({ count: 1 });
    db.node.findFirst.mockResolvedValueOnce(nodeRow({ holdAt: new Date() }) as never);
    await client().setHold({ nodeId: "node-1", hold: true, note: "maintenance" });
    expect(db.node.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "node-1", userId: "owner-1" },
      data: { holdNote: "maintenance", holdProfileId: null },
    });
  });

  it("answers NOT_FOUND when the node is not the caller's", async () => {
    db.node.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      client().setTemporary({ nodeId: "node-x", removeAfterOfflineMs: null }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("delete", () => {
  it("refuses while a profile pins one of the node's runtimes", async () => {
    db.node.findFirst.mockResolvedValueOnce({ id: "node-1" } as never);
    db.profileItem.findFirst.mockResolvedValueOnce({ Profile: { id: "p-1" } } as never);
    await expect(client().delete({ nodeId: "node-1" })).rejects.toMatchObject({
      data: { reason: "pinned_by_profile" },
    });
    expect(db.node.delete).not.toHaveBeenCalled();
  });

  it("lists the instances that stop and tells the relay", async () => {
    const disconnect = vi.fn(async () => undefined);
    const events: NodeEvent[] = [];
    const unsubscribe = onNodeEvent((event) => events.push(event));
    db.node.findFirst.mockResolvedValueOnce({ id: "node-1" } as never);
    db.instanceRank.findMany.mockResolvedValueOnce([
      { instanceId: "i-1" },
      { instanceId: "i-1" },
      { instanceId: "i-2" },
    ] as never);
    // An instance holding a reservation here (launch.reservations) stops too.
    db.instanceReservation.findMany.mockResolvedValueOnce([{ instanceId: "i-3" }] as never);
    db.fabricMember.findMany.mockResolvedValueOnce([] as never);
    const out = await client(PERSON, { disconnect }).delete({ nodeId: "node-1" });
    expect(out).toEqual({ deleted: true, stoppedInstances: ["i-1", "i-2", "i-3"] });
    expect(db.node.delete).toHaveBeenCalledWith({ where: { id: "node-1" } });
    expect(disconnect).toHaveBeenCalledWith("node-1", "node_deleted");
    // After the commit, the owner's open tabs refetch (#255).
    expect(events).toEqual([{ type: "node.removed", userId: "owner-1", nodeId: "node-1" }]);
    unsubscribe();
    // A parent delete: the node's whole fence set (fenceParentDelete) before any row.
    expect(fenceLog.deletes.at(-1)).toMatchObject({ nodeIds: ["node-1"] });
  });
});

describe("trust lowering", () => {
  it("records the request, refuses queued commands and audits", async () => {
    const lowerTrust = vi.fn(async () => undefined);
    const events: NodeEvent[] = [];
    const unsubscribe = onNodeEvent((event) => events.push(event));
    db.node.findFirst.mockResolvedValueOnce({
      id: "node-1",
      userId: "owner-1",
      trust: "FULL",
      trustChangedAt: null,
      trustLowerRequestedAt: null,
      trustLowerRequestedBy: null,
      User: { name: "Ada" },
      heldDefinitions: [{ runtimeId: "rt-1", versionId: "v-1", launchHash: "b".repeat(64) }],
      metricCommands: [],
    } as never);
    db.runtimeVersion.findMany.mockResolvedValueOnce([
      { id: "v-1", runtimeId: "rt-1", editor: "AGENT", Runtime: { name: "Qwen" } },
    ] as never);
    db.instanceRank.findMany.mockResolvedValueOnce([] as never);
    db.nodeAuditEvent.findFirst.mockResolvedValueOnce(null);
    db.node.updateMany.mockResolvedValueOnce({ count: 1 });
    const out = await client(PERSON, { lowerTrust }).lowerTrust({ nodeId: "node-1" });
    expect(db.node.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { trustLowerRequestedAt: null, NOT: { trust: "RELAY" } },
      data: { trustLowerRequestedBy: "owner-1" },
    });
    expect(db.queuedNodeCommand.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { state: "QUEUED", nodeId: "node-1" },
      data: { state: "REFUSED", outcome: "trust_relay" },
    });
    expect(db.nodeAuditEvent.create.mock.calls[0]?.[0]?.data).toMatchObject({
      kind: "trust_lower",
      actor: "USER",
    });
    expect(out.trust).toMatchObject({
      effective: "RELAY",
      lowerPending: true,
      changedBy: { actor: "USER", userId: "owner-1", agentTokenId: null, label: "Ada" },
    });
    expect(out.frozenAgentWritten).toEqual([{ kind: "runtime", id: "rt-1@v-1", label: "Qwen" }]);
    expect(lowerTrust).toHaveBeenCalledWith("node-1");
    expect(events).toEqual([{ type: "node.trust", userId: "owner-1", nodeId: "node-1" }]);
    unsubscribe();
  });

  it("does nothing new when the node is already Relay only", async () => {
    db.node.findFirst.mockResolvedValueOnce({
      id: "node-1",
      trust: "RELAY",
      trustChangedAt: null,
      trustLowerRequestedAt: null,
      heldDefinitions: [],
      metricCommands: [],
    } as never);
    db.instanceRank.findMany.mockResolvedValueOnce([] as never);
    db.nodeAuditEvent.findFirst.mockResolvedValueOnce(null);
    await client().lowerTrust({ nodeId: "node-1" });
    expect(db.node.updateMany).not.toHaveBeenCalled();
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
  });
});

describe("fabrics", () => {
  it("refuses to delete a fabric a multi-node instance runs on (fabric_in_use)", async () => {
    db.fabric.findFirst.mockResolvedValueOnce({
      id: "f-1",
      Members: [{ nodeId: "node-1" }, { nodeId: "node-2" }],
    } as never);
    db.runtimeInstance.count.mockResolvedValueOnce(1);
    await expect(client().fabrics.delete({ fabricId: "f-1" })).rejects.toMatchObject({
      data: { reason: "fabric_in_use" },
    });
    expect(db.runtimeInstance.count.mock.calls[0]?.[0]?.where).toEqual({
      userId: "owner-1",
      fabricId: "f-1",
    });
    expect(db.fabric.delete).not.toHaveBeenCalled();
  });

  it("maps the database's fabric_member_in_use (WMPP1) to fabric_in_use", async () => {
    db.fabric.findFirst.mockResolvedValueOnce({ id: "f-1", Members: [] } as never);
    db.runtimeInstance.count.mockResolvedValueOnce(0);
    db.fabric.delete.mockRejectedValueOnce(
      Object.assign(
        new Error("fabric_member_in_use: a running multi-node instance uses this address"),
        {
          code: "P2010",
          meta: { code: "WMPP1" },
        },
      ),
    );
    await expect(client().fabrics.delete({ fabricId: "f-1" })).rejects.toMatchObject({
      data: { reason: "fabric_in_use" },
    });
  });

  it("maps a duplicate name on rename to slug_taken", async () => {
    db.$transaction.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    await expect(client().fabrics.rename({ fabricId: "f-1", name: "taken" })).rejects.toMatchObject(
      { data: { reason: "slug_taken" } },
    );
  });
});

describe("activity", () => {
  it("refuses a cursor that is not one of the caller's rows", async () => {
    db.nodeAuditEvent.findFirst.mockResolvedValueOnce(null);
    await expect(client().activity.list({ cursor: "foreign" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(db.nodeAuditEvent.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      id: "foreign",
      userId: "owner-1",
    });
    expect(db.nodeAuditEvent.findMany).not.toHaveBeenCalled();
  });

  it("pages with a next cursor", async () => {
    const row = (id: string) => ({
      id,
      createdAt: new Date("2026-10-06T10:00:00Z"),
      userId: "owner-1",
      nodeId: "node-1",
      actor: "USER",
      agentTokenId: null,
      kind: "node_update",
      subject: "node:labels",
      outcome: "completed",
      reason: null,
      exitCode: null,
      startedAt: new Date("2026-10-06T10:00:00Z"),
      finishedAt: null,
    });
    db.nodeAuditEvent.findMany.mockResolvedValueOnce([row("a"), row("b"), row("c")] as never);
    const out = await client().activity.list({ limit: 2 });
    expect(out.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(out.nextCursor).toBe("b");
  });
});

describe("node detail allowlist projection", () => {
  it("omits disallowed fabric peers from an allowed node's detail", async () => {
    db.node.findFirst.mockResolvedValueOnce(
      nodeRow({
        FabricMembers: [
          {
            ip: "10.0.0.1",
            Fabric: {
              id: "f-1",
              name: "qsfp",
              Members: [
                { nodeId: "node-1", ip: "10.0.0.1", Node: { slug: "box" } },
                { nodeId: "node-2", ip: "10.0.0.2", Node: { slug: "box2" } },
              ],
            },
          },
        ],
      }) as never,
    );
    const detail = await client({
      ...FULL_AGENT,
      access: { scopes: ["read"], nodeIds: ["node-1"] },
    }).get({ nodeId: "node-1" });
    expect(detail.fabrics[0]?.peers).toEqual([]);
  });
});

describe("allowed node counts exclude hidden instances and peers", () => {
  for (const kind of ["agent_token", "oauth_access_token"] as const) {
    for (const [label, nodeIds, filtered] of [
      ["allowlisted", ["node-1"], true],
      ["all nodes", null, false],
      ["person", null, false],
    ] as const) {
      it(`${kind} ${label}: running, needs-you, reserved memory, peer counts and detail agree`, async () => {
        const access = { scopes: ["read"] as const, nodeIds };
        const auth: CallerAuth =
          label === "person"
            ? PERSON
            : kind === "agent_token"
              ? { kind, userId: PERSON.userId, agentTokenId: "t", access }
              : { kind, userId: PERSON.userId, grantId: "g", access };
        const hiddenWhere = {
          NOT: {
            OR: [
              { Runtime: { nodeId: { in: ["hidden"] } } },
              { Ranks: { some: { nodeId: { in: ["hidden"] } } } },
              { Reservations: { some: { nodeId: { in: ["hidden"] } } } },
            ],
          },
        };
        const nodeData = (excluded: boolean, detail = false) =>
          nodeRow({
            userId: PERSON.userId,
            Ranks: ["visible", ...(excluded ? [] : ["mixed"])].map((id) => ({
              rank: 0,
              claim: "HELD",
              resources: { kind: "unified", memoryGb: 2 },
              prevResources: null,
              prevPort: null,
              Instance: {
                id,
                phase: "READY",
                needsOperator: "STEP",
                runtimeId: "rt",
                Runtime: { slug: "rt" },
                _count: { Ranks: 1 },
              },
            })),
            Reservations: excluded
              ? []
              : [
                  {
                    instanceId: "mixed-reserved",
                    index: 0,
                    resources: { kind: "unified", memoryGb: 3 },
                    supersededGeneration: null,
                    Instance: {
                      id: "mixed-reserved",
                      runtimeId: "rt",
                      phase: "READY",
                      needsOperator: null,
                      Runtime: { slug: "rt" },
                      Ranks: [{ claim: "HELD" }],
                      _count: { Reservations: 1 },
                    },
                  },
                ],
            FabricMembers: [
              {
                ip: "10.0.0.1",
                Fabric: detail
                  ? {
                      id: "fabric",
                      name: "lan",
                      Members: [
                        { nodeId: "node-1", ip: "10.0.0.1", Node: { slug: "box" } },
                        { nodeId: "hidden", ip: "10.0.0.2", Node: { slug: "hidden" } },
                      ],
                    }
                  : { name: "lan", _count: { Members: excluded ? 1 : 2 } },
              },
            ],
          });
        // Mirror Prisma's relation WHERE in this fake, and check its exact shape separately.
        const check = (select: unknown) => {
          const typed = select as {
            Ranks: { where: { AND?: unknown[] } };
            Reservations: { where: { AND?: unknown[] } };
          };
          if (filtered) {
            expect(typed.Ranks.where.AND).toContainEqual({ Instance: hiddenWhere });
            expect(typed.Reservations.where.AND).toContainEqual({ Instance: hiddenWhere });
          } else {
            expect(typed.Ranks.where.AND).toBeUndefined();
            expect(typed.Reservations.where.AND).toBeUndefined();
          }
          return JSON.stringify(select).includes('"hidden"');
        };
        db.node.findMany.mockImplementation((async (args: { select: unknown }) => {
          if (JSON.stringify(args.select) === '{"id":true}')
            return [{ id: "node-1" }, { id: "hidden" }];
          if (JSON.stringify(args.select) === '{"id":true,"nodeInfo":true}') return [];
          const typed = args.select as {
            FabricMembers: {
              select: { Fabric: { select: { _count: { select: { Members: unknown } } } } };
            };
          };
          expect(typed.FabricMembers.select.Fabric.select._count.select.Members).toEqual({
            where: { nodeId: { notIn: filtered ? ["hidden"] : [] } },
          });
          return [nodeData(check(args.select))];
        }) as never);
        const result = await client(auth).list();
        expect(result.nodes[0]).toMatchObject({
          runningInstances: filtered ? 1 : 2,
          needsYou: filtered ? 3 : 4,
          reservedNowMemoryGb: filtered ? 2 : 7,
          alwaysOnRuntimes: 1,
          fabrics: [{ peerCount: filtered ? 0 : 1 }],
        });
        db.node.findFirst.mockImplementation((async (args: { select: unknown }) =>
          nodeData(check(args.select), true)) as never);
        const detail = await client(auth).get({ nodeId: "node-1" });
        expect(detail.runningInstances).toBe(filtered ? 1 : 2);
        expect(detail.reservedNowMemoryGb).toBe(filtered ? 2 : 7);
        expect(detail.hardware.reservedNowMemoryGb).toBe(filtered ? 2 : 7);
        expect(detail.instances).toHaveLength(filtered ? 1 : 3);
        expect(detail.fabrics[0]?.peers).toHaveLength(filtered ? 0 : 1);
      });
    }
  }
});

describe("update-only node state", () => {
  it.each([null, "full"] as const)(
    "allows DB-only edits with a rejection marker and live access %s",
    async (access) => {
      db.node.findFirst.mockResolvedValue(
        nodeRow({ rejectedProtocolVersion: "4.0", connection: "OFFLINE" }) as never,
      );
      db.node.updateMany.mockResolvedValue({ count: 1 });
      await client(PERSON, { relayAccess: () => access }).update({
        nodeId: "node-1",
        labels: ["edited"],
      });
      expect(db.node.updateMany).toHaveBeenCalled();
    },
  );

  it("projects the live access in list and detail without a schema migration", async () => {
    const row = nodeRow({
      protocolVersion: "4.0",
      rejectedProtocolVersion: "4.0",
      connection: "ONLINE",
      lastHeartbeatAt: NOW,
    });
    db.node.findMany.mockResolvedValue([row] as never);
    db.node.findFirst.mockResolvedValue(row as never);
    const nodes = client(PERSON, { relayAccess: () => "update_only" });
    expect((await nodes.list({})).nodes[0]).toMatchObject({
      relayAccess: "update_only",
      connection: "ONLINE",
    });
    expect(await nodes.get({ nodeId: "node-1" })).toMatchObject({ relayAccess: "update_only" });
  });
  it.each([
    ["ONLINE", "4.0", "4.0", null, "update_only", "4.0", null, NOW],
    ["ONLINE", "4.0", "4.0", null, "full", "4.0", NOW, NOW],
    ["ONLINE", "4.0", "4.0", null, "full", "4.0", null, new Date(0)],
    ["ONLINE", "4.0", "4.0", "full", "full", null],
    ["ONLINE", "4.0", "3.0", "full", "full", null],
    ["ONLINE", "4.0", "3.0", null, "full", "3.0"],
    ["OFFLINE", "4.0", "4.0", null, "full", "4.0"],
    ["ONLINE", "4.0", null, "update_only", "update_only", null],
  ] as const)(
    "projects %s protocol %s marker %s live %s",
    async (connection, protocolVersion, rejectedProtocolVersion, access, expected, marker, rejectedAt = null, lastHeartbeatAt = NOW) => {
      const row = nodeRow({
        connection,
        protocolVersion,
        rejectedProtocolVersion,
        rejectedAt,
        lastHeartbeatAt,
      });
      db.node.findMany.mockResolvedValue([row] as never);
      db.node.findFirst.mockResolvedValue(row as never);
      const nodes = client(PERSON, { relayAccess: () => access });
      for (const result of [(await nodes.list({})).nodes[0], await nodes.get({ nodeId: "node-1" })])
        expect(result).toMatchObject({ relayAccess: expected, rejectedProtocolVersion: marker });
    },
  );

  it("refuses definition and metric changes on an update-only live session", async () => {
    db.node.findFirst.mockResolvedValue(nodeRow() as never);
    const definitionChanged = vi.fn();
    await expect(
      client(PERSON, { relayAccess: () => "update_only", definitionChanged }).update({
        nodeId: "node-1",
        portRange: [30000, 30999],
      }),
    ).rejects.toMatchObject({
      data: { reason: "upgrade_wsmp" },
      message: expect.stringContaining("This node needs an update."),
    });
    expect(definitionChanged).not.toHaveBeenCalled();
    expect(db.node.updateMany).not.toHaveBeenCalled();
  });
});

it.each(UPDATE_ACCESS_CASES)("node edits: $label", async ({ row, access, updateOnly }) => {
  vi.setSystemTime(UPDATE_ACCESS_NOW);
  db.node.findFirst.mockResolvedValue(nodeRow(row) as never);
  db.node.updateMany.mockResolvedValue({ count: 1 });
  const result = client(PERSON, { relayAccess: () => access }).update({
    nodeId: "node-1",
    labels: ["edited"],
  });
  if (updateOnly) {
    await expect(result).rejects.toMatchObject({ data: { reason: "upgrade_wsmp" } });
    expect(db.node.updateMany).not.toHaveBeenCalled();
  } else {
    await expect(result).resolves.toBeDefined();
    expect(db.node.updateMany).toHaveBeenCalled();
  }
});
