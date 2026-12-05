import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";
import { TEST_NODE_FEATURES } from "../lib/node-features-test-fixture";
import { UPDATE_ACCESS_CASES, UPDATE_ACCESS_NOW } from "../lib/node-update-access-test-fixture";
import { type RuntimeResource, runtimeSpecSchema } from "../lib/runtime-spec";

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
vi.mock("@ws-model-proxy/env/server", () => ({ env: {} }));
vi.mock("@ws-model-proxy/auth", () => ({ auth: { api: {} } }));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: vi.fn(async () => false),
}));

import prisma from "@ws-model-proxy/db";
import type { CallerAuth } from "../contracts/auth-context";
import { contextFor, FULL_AGENT, PERSON, READ_AGENT } from "../nodes/lane-b-test-helpers";
import { profilesRouter } from "../routers/profiles";

const db = vi.mocked(prisma, true);
const CSRF_LESS: CallerAuth = {
  kind: "cookie_session",
  userId: "owner-1",
  sessionId: "s-1",
  csrfVerified: false,
};

const client = (auth: CallerAuth = PERSON, services?: Parameters<typeof contextFor>[1]) =>
  createRouterClient(profilesRouter, {
    context: contextFor(auth, services),
  });

const fullNode = (id: string, trust: "RELAY" | "FULL" = "FULL") => ({
  userId: "owner-1",
  id,
  slug: id,
  trust,
  trustLowerRequestedAt: null,
});

function planState(
  options: {
    resource?: RuntimeResource;
    nodeInfo?: unknown;
    trust?: "RELAY" | "FULL";
    personHold?: boolean;
    running?: boolean;
    /** The running instance's head runs outside the profile, on a node of this trust, and reserves "a". */
    reservingFrom?: "RELAY" | "FULL";
    accessRow?: Record<string, unknown>;
    outsideAccessRow?: Record<string, unknown>;
  } = {},
) {
  db.profileNode.findMany.mockResolvedValueOnce([{ nodeId: "a", hold: false, holdNote: null }]);
  db.profile.findFirst.mockResolvedValueOnce({
    id: "p-1",
    Nodes: [{ nodeId: "a", hold: false, holdNote: null }],
    Items: options.resource
      ? [{ id: "it-1", position: 0, runtimeId: "rt-1", versionId: "v-1", count: 1, nodeIds: ["a"] }]
      : [],
  } as never);
  db.node.findMany.mockResolvedValueOnce([
    {
      id: "a",
      slug: "a",
      connection: "ONLINE",
      trust: options.trust ?? "FULL",
      trustChangedAt: null,
      trustLowerRequestedAt: null,
      labels: [],
      holdAt: options.personHold ? new Date() : null,
      holdProfileId: null,
      portStart: 30000,
      portEnd: 30010,
      heldDefinitions: [],
      declaredResources: null,
      features: TEST_NODE_FEATURES,
      nodeInfo: options.nodeInfo ?? null,
      nodeMetrics: null,
      nodeMetricsAt: null,
      lastHeartbeatAt: null,
      protocolVersion: "4.0",
      rejectedProtocolVersion: null,
      rejectedAt: null,
      ...options.accessRow,
    },
  ] as never);
  db.runtimeVersion.findMany.mockResolvedValueOnce(
    options.resource
      ? ([
          {
            id: "v-1",
            runtimeId: "rt-1",
            Runtime: { slug: "model", currentVersionId: "v-1", origin: "SERVER" },
            spec: runtimeSpecSchema.parse({
              launch: {
                management: "process",
                groupSize: 1,
                resources: [options.resource],
                labels: [],
                commands: [{ start: "serve", status: "status" }],
                health: { intervalMs: 10000, failureThreshold: 3, successThreshold: 1 },
              },
            }),
          },
        ] as never)
      : [],
  );
  db.runtimeInstance.findMany.mockResolvedValueOnce(
    options.running
      ? ([
          {
            id: "i-1",
            runtimeId: "r-1",
            launchVersionId: "v-1",
            desiredState: "RUNNING",
            phase: "READY",
            Ranks: options.reservingFrom
              ? [
                  {
                    rank: 0,
                    nodeId: "outside",
                    claim: "HELD",
                    Node: {
                      ...fullNode("outside", options.reservingFrom),
                      ...options.outsideAccessRow,
                    },
                  },
                ]
              : [{ rank: 0, nodeId: "a", claim: "HELD", Node: fullNode("a") }],
            Reservations: options.reservingFrom
              ? [{ index: 0, nodeId: "a", supersededGeneration: null, Node: fullNode("a") }]
              : [],
          },
        ] as never)
      : [],
  );
  db.runtimeInstance.findMany.mockResolvedValueOnce([]); // claimants (placement)
  db.fabric.findMany.mockResolvedValueOnce([]);
}

beforeEach(() => {
  mockReset(db);
  db.$transaction.mockImplementation(((fn: (tx: typeof db) => unknown) => fn(db)) as never);
  // The apply transaction re-reads the owned nodes' holds; by default nobody holds them.
  db.node.findMany.mockResolvedValue([]);
  db.node.updateMany.mockResolvedValue({ count: 1 });
  // The definitions nodes require (`requiredDefinitionsByNode`): none unless a test says so.
  db.instanceRank.findMany.mockResolvedValue([]);
  db.instanceStep.findMany.mockResolvedValue([]);
});

describe("profiles.apply", () => {
  it("previews without writing anything", async () => {
    planState();
    const out = await client().apply({ profileId: "p-1", preview: true });
    expect(out.mode).toBe("preview");
    expect(db.runtimeOperation.create).not.toHaveBeenCalled();
  });

  it.each([
    [
      "unified GPU",
      { kind: "discrete", gpuCount: 1, vendor: "amd", vramGb: 70 },
      126136,
      63324,
      512,
      "Unified accelerator limit",
    ],
    [
      "unified entry",
      { kind: "unified", memoryGb: 70 },
      126136,
      63324,
      512,
      "Unified accelerator limit",
    ],
    ["UMA96 CPU", { kind: "cpu", ramGb: 100 }, 129922, 114113, 98304, "RAM-only limit"],
  ] as const)(
    "enforces the %s budget in profile preview and apply",
    async (_name, resource, total, pool, carveout, limit) => {
      const options = {
        resource,
        nodeInfo: {
          nodeKind: "unified",
          memoryTotalMiB: total,
          acceleratorMemoryMiB: pool,
          gpus: [{ vendor: "amd", index: 0, apu: true, vramTotalMiB: carveout }],
        },
      };
      planState(options);
      const out = await client().apply({ profileId: "p-1", preview: true });
      expect(out.mode).toBe("preview");
      if (out.mode !== "preview") throw new Error("expected preview");
      expect(out.preview.starts).toEqual([]);
      expect(out.preview.refusals).toEqual([
        expect.objectContaining({
          reason: "not_enough_memory",
          message: expect.stringContaining(limit),
        }),
      ]);
      planState(options);
      await expect(
        client().apply({ profileId: "p-1", fingerprint: out.preview.fingerprint }),
      ).rejects.toMatchObject({ data: { reason: "not_enough_memory" } });
      expect(db.runtimeOperation.create).not.toHaveBeenCalled();
      expect(db.runtimeInstance.create).not.toHaveBeenCalled();
    },
  );

  it("requires a person to echo the preview fingerprint", async () => {
    planState();
    await expect(client().apply({ profileId: "p-1" })).rejects.toMatchObject({
      data: { reason: "preview_required" },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a stale fingerprint", async () => {
    planState();
    await expect(
      client().apply({ profileId: "p-1", fingerprint: "0".repeat(64) }),
    ).rejects.toMatchObject({ data: { reason: "preview_stale" } });
  });

  it("applies exactly the confirmed preview for a person", async () => {
    planState();
    const preview = await client().apply({ profileId: "p-1", preview: true });
    if (preview.mode !== "preview") throw new Error("expected a preview");
    planState();
    db.runtimeOperation.create.mockResolvedValueOnce({
      id: "op-1",
      createdAt: new Date(),
    } as never);
    const profileApplied = vi.fn(async () => undefined);
    const out = await client(PERSON, { profileApplied }).apply({
      profileId: "p-1",
      fingerprint: preview.preview.fingerprint,
    });
    expect(out).toMatchObject({
      mode: "applied",
      operation: { id: "op-1", kind: "PROFILE_APPLY" },
    });
    // runtime_operation is a fenced graph table: the owner fence comes first.
    expect(fenceLog.held.some((fence) => fence.startsWith("00:owner:"))).toBe(true);
    expect(db.runtimeOperation.create.mock.calls[0]?.[0]?.data).toMatchObject({
      kind: "PROFILE_APPLY",
      actor: "USER",
      profileId: "p-1",
      fingerprint: preview.preview.fingerprint,
    });
    expect(profileApplied).toHaveBeenCalledWith("op-1");
    // The profile row and its owned node rows are locked before the holds are re-read.
    const locked = db.$queryRaw.mock.calls.map((call) =>
      (call[0] as TemplateStringsArray).join("?"),
    );
    expect(locked[0]).toContain('FROM profile WHERE id = ? AND "userId" = ? FOR UPDATE');
    expect(locked[1]).toContain('FROM node WHERE id = ? AND "userId" = ? FOR UPDATE');
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      db.profileNode.findMany.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("stops what the profile does not keep in the apply's own transaction", async () => {
    planState({ running: true });
    db.runtimeOperation.create.mockResolvedValueOnce({
      id: "op-3",
      createdAt: new Date(),
    } as never);
    db.runtimeInstance.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(client(FULL_AGENT).apply({ profileId: "p-1" })).resolves.toMatchObject({
      mode: "applied",
    });
    expect(db.runtimeInstance.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["i-1"] }, userId: "owner-1", desiredState: "RUNNING" },
      data: expect.objectContaining({
        desiredState: "STOPPED",
        phase: "STOPPING",
        phaseReason: "profile_apply",
        operationId: "op-3",
      }),
    });
    // The instance it stops is fenced too (its capacity view changes).
    expect(fenceLog.held.some((fence) => fence.includes("i-1"))).toBe(true);
  });

  it("stops an instance whose head is outside the profile but reserves an owned node; refuses an agent when that head is Relay only", async () => {
    planState({ running: true, reservingFrom: "FULL" });
    const preview = await client(PERSON).apply({ profileId: "p-1", preview: true });
    // Loaded by its reservation (not only by a rank on an owned node).
    expect(db.runtimeInstance.findMany.mock.calls[0]?.[0]?.where).toMatchObject({
      OR: expect.arrayContaining([
        expect.objectContaining({ Reservations: { some: { nodeId: { in: ["a"] } } } }),
      ]),
    });
    expect(preview).toMatchObject({
      mode: "preview",
      preview: { stops: [{ instanceId: "i-1", reason: "profile_owned_node" }], refusals: [] },
    });
    planState({ running: true, reservingFrom: "RELAY" });
    await expect(client(FULL_AGENT).apply({ profileId: "p-1" })).rejects.toMatchObject({
      data: { reason: "trust_relay", subjectId: "outside" },
    });
    expect(db.runtimeInstance.updateMany).not.toHaveBeenCalled();
  });

  it.each(UPDATE_ACCESS_CASES)(
    "external stop node access: $label",
    async ({ row, access, updateOnly }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(UPDATE_ACCESS_NOW);
      onTestFinished(() => vi.useRealTimers());
      planState({ running: true, reservingFrom: "FULL", outsideAccessRow: row });
      const result = client(PERSON, {
        relayAccess: (id) => (id === "outside" ? access : "full"),
      }).apply({ profileId: "p-1", preview: true });
      if (updateOnly)
        await expect(result).rejects.toMatchObject({
          data: { reason: "upgrade_wsmp", subjectId: "outside" },
        });
      else
        await expect(result).resolves.toMatchObject({
          mode: "preview",
          preview: { stops: [{ instanceId: "i-1" }] },
        });
      expect(db.runtimeOperation.create).not.toHaveBeenCalled();
      expect(db.runtimeInstance.updateMany).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "refuses an external update-only head before a stop (preview %s)",
    async (preview) => {
      planState({
        running: true,
        reservingFrom: "FULL",
        outsideAccessRow: {
          connection: "ONLINE",
          protocolVersion: "4.0",
          rejectedProtocolVersion: "4.0",
          rejectedAt: null,
        },
      });
      await expect(client(FULL_AGENT).apply({ profileId: "p-1", preview })).rejects.toMatchObject({
        data: { reason: "upgrade_wsmp", subjectId: "outside" },
      });
      expect(db.runtimeOperation.create).not.toHaveBeenCalled();
      expect(db.runtimeInstance.updateMany).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "refuses update-only retained launch cleanup nodes (preview %s)",
    async (preview) => {
      planState({ running: true });
      db.instanceStep.findFirst.mockResolvedValue({
        intent: {
          operationId: null,
          runtimeId: "r-1",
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
          reservations: [{ index: 0, nodeId: "cleanup", node: "cleanup" }],
        },
      } as never);
      db.node.findMany.mockResolvedValue([
        {
          ...fullNode("cleanup"),
          connection: "ONLINE",
          protocolVersion: "4.0",
          rejectedProtocolVersion: "4.0",
          rejectedAt: null,
        },
      ] as never);
      await expect(
        client(PERSON).apply({
          profileId: "p-1",
          preview,
          ...(preview ? {} : { fingerprint: "a".repeat(64) }),
        }),
      ).rejects.toMatchObject({ data: { reason: "upgrade_wsmp", subjectId: "cleanup" } });
      expect(db.runtimeOperation.create).not.toHaveBeenCalled();
      expect(db.runtimeInstance.updateMany).not.toHaveBeenCalled();
    },
  );

  it("refuses as stale when an instance it stops changed meanwhile", async () => {
    planState({ running: true });
    db.runtimeOperation.create.mockResolvedValueOnce({
      id: "op-4",
      createdAt: new Date(),
    } as never);
    db.runtimeInstance.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(client(FULL_AGENT).apply({ profileId: "p-1" })).rejects.toMatchObject({
      data: { reason: "preview_stale" },
    });
  });

  it("lets an agent apply without a fingerprint", async () => {
    planState();
    db.runtimeOperation.create.mockResolvedValueOnce({
      id: "op-2",
      createdAt: new Date(),
    } as never);
    await expect(client(FULL_AGENT).apply({ profileId: "p-1" })).resolves.toMatchObject({
      mode: "applied",
    });
    expect(db.runtimeOperation.create.mock.calls[0]?.[0]?.data).toMatchObject({
      actor: "AGENT",
      agentTokenId: "tok-1",
    });
  });

  for (const [label, auth] of [
    ["Full agent token", FULL_AGENT],
    ["cookie without CSRF (agent rules apply)", CSRF_LESS],
  ] as const) {
    it(`refuses a ${label} whole when an owned node is Relay only`, async () => {
      planState({ trust: "RELAY" });
      await expect(client(auth).apply({ profileId: "p-1" })).rejects.toMatchObject({
        data: { reason: "trust_relay" },
      });
      expect(db.runtimeOperation.create).not.toHaveBeenCalled();
    });

    it(`refuses a ${label} when a person holds an owned node`, async () => {
      planState({ personHold: true });
      await expect(client(auth).apply({ profileId: "p-1" })).rejects.toMatchObject({
        data: { reason: "node_held" },
      });
    });
  }

  it("refuses a read-only agent before planning", async () => {
    await expect(client(READ_AGENT).apply({ profileId: "p-1" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(db.profile.findFirst).not.toHaveBeenCalled();
  });
});

describe("profiles.save hold lines (people only)", () => {
  function saveState(existingHold: boolean) {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    db.profile.findFirst.mockResolvedValueOnce({
      id: "p-1",
      updatedAt: new Date("2026-10-06T09:00:00Z"),
      Nodes: [{ nodeId: "a", hold: existingHold, holdNote: null }],
      Items: [],
    } as never);
    db.runtime.findMany.mockResolvedValueOnce([]);
  }
  const base = { profileId: "p-1", slug: "evening", name: "Evening", nodeIds: ["a"], items: [] };

  for (const [label, auth] of [
    ["Full agent token", FULL_AGENT],
    ["cookie without CSRF", CSRF_LESS],
  ] as const) {
    it(`refuses a ${label} that adds a hold line`, async () => {
      saveState(false);
      await expect(client(auth).save({ ...base, holds: [{ nodeId: "a" }] })).rejects.toMatchObject(
        auth === CSRF_LESS
          ? { code: "FORBIDDEN" }
          : { code: "FORBIDDEN", data: { reason: "human_only" } },
      );
      expect(db.profile.updateMany).not.toHaveBeenCalled();
    });

    it(`refuses a ${label} that removes a hold line's node`, async () => {
      saveState(true);
      db.node.findMany.mockReset();
      db.node.findMany.mockResolvedValueOnce([{ id: "b" }] as never);
      await expect(client(auth).save({ ...base, nodeIds: ["b"] })).rejects.toMatchObject(
        auth === CSRF_LESS ? { code: "FORBIDDEN" } : { data: { reason: "human_only" } },
      );
    });
  }

  it("keeps existing hold lines when an agent omits them", async () => {
    saveState(true);
    db.profile.updateMany.mockResolvedValueOnce({ count: 1 });
    db.profile.findMany.mockResolvedValueOnce([]);
    await client(FULL_AGENT)
      .save(base)
      .catch(() => undefined);
    expect(db.profileNode.createMany.mock.calls[0]?.[0]?.data).toEqual([
      { profileId: "p-1", nodeId: "a", hold: true, holdNote: null },
    ]);
  });

  it("lets a person set hold lines", async () => {
    saveState(false);
    db.profile.updateMany.mockResolvedValueOnce({ count: 1 });
    db.profile.findMany.mockResolvedValueOnce([]);
    await client()
      .save({ ...base, holds: [{ nodeId: "a", note: "gaming" }] })
      .catch(() => undefined);
    expect(db.profileNode.createMany.mock.calls[0]?.[0]?.data).toEqual([
      { profileId: "p-1", nodeId: "a", hold: true, holdNote: "gaming" },
    ]);
  });

  it("refuses nodes the caller does not own", async () => {
    db.node.findMany.mockResolvedValueOnce([]);
    await expect(client().save(base)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(db.node.findMany.mock.calls[0]?.[0]?.where).toMatchObject({ userId: "owner-1" });
  });

  it("names the node it did not find by its id (never `Node undefined`)", async () => {
    // "a" is the caller's; "z" is not.
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    const error = await client()
      .save({ ...base, nodeIds: ["a", "z"] })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: "NOT_FOUND",
      message: "No node of yours has the id z.",
      data: { reason: "unknown_node", subjectId: "z" },
    });
    expect((error as Error).message).not.toContain("undefined");
    expect(db.profile.updateMany).not.toHaveBeenCalled();
  });
});

describe("profiles.save validation", () => {
  const base = { slug: "evening", name: "Evening", nodeIds: ["a"], items: [] };

  it("refuses an agent creating a profile with hold lines", async () => {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    db.runtime.findMany.mockResolvedValueOnce([]);
    await expect(
      client(FULL_AGENT).save({ ...base, holds: [{ nodeId: "a" }] }),
    ).rejects.toMatchObject({ data: { reason: "human_only" } });
    expect(db.profile.create).not.toHaveBeenCalled();
  });

  it("refuses an agent changing only a hold note", async () => {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    db.profile.findFirst.mockResolvedValueOnce({
      id: "p-1",
      Nodes: [{ nodeId: "a", hold: true, holdNote: "old" }],
      Items: [],
    } as never);
    await expect(
      client(FULL_AGENT).save({ ...base, profileId: "p-1", holds: [{ nodeId: "a", note: "new" }] }),
    ).rejects.toMatchObject({ data: { reason: "human_only" } });
  });

  it("refuses updatePins together with an explicit version", async () => {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    db.runtime.findMany.mockResolvedValueOnce([
      { id: "rt-1", kind: "STARTABLE", currentVersionId: "v-2" },
    ] as never);
    db.runtimeVersion.findMany.mockResolvedValueOnce([{ id: "v-1", runtimeId: "rt-1" }] as never);
    await expect(
      client().save({
        ...base,
        updatePins: true,
        items: [{ runtimeId: "rt-1", versionId: "v-1", count: 1 }],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("pins an older version of the caller's runtime and the item's own nodes", async () => {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }, { id: "b" }] as never);
    db.runtime.findMany.mockResolvedValueOnce([
      { id: "rt-1", kind: "STARTABLE", currentVersionId: "v-2" },
    ] as never);
    db.runtimeVersion.findMany.mockResolvedValueOnce([{ id: "v-1", runtimeId: "rt-1" }] as never);
    db.profile.create.mockResolvedValueOnce({ id: "p-new" } as never);
    db.profile.findMany.mockResolvedValueOnce([]);
    await client()
      .save({
        ...base,
        nodeIds: ["a", "b"],
        items: [{ runtimeId: "rt-1", versionId: "v-1", count: 1, nodeIds: ["b"] }],
      })
      .catch(() => undefined);
    // Owner-fenced: only a version of one of the caller's runtimes counts.
    expect(db.runtimeVersion.findMany.mock.calls[0]?.[0]?.where).toEqual({
      id: { in: ["v-1"] },
      Runtime: { userId: "owner-1" },
    });
    expect(db.profileItem.createMany.mock.calls[0]?.[0]?.data).toEqual([
      {
        profileId: "p-new",
        position: 0,
        runtimeId: "rt-1",
        versionId: "v-1",
        count: 1,
        nodeIds: ["b"],
      },
    ]);
  });

  it("refuses a version that is not one of that runtime's (someone else's included)", async () => {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    db.runtime.findMany.mockResolvedValueOnce([
      { id: "rt-1", kind: "STARTABLE", currentVersionId: "v-2" },
    ] as never);
    // The fenced lookup finds nothing for another owner's version.
    db.runtimeVersion.findMany.mockResolvedValueOnce([]);
    await expect(
      client().save({
        ...base,
        items: [{ runtimeId: "rt-1", versionId: "v-foreign", count: 1 }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(db.profileItem.createMany).not.toHaveBeenCalled();
  });

  it("refuses an item node the profile does not own", async () => {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    db.runtime.findMany.mockResolvedValueOnce([
      { id: "rt-1", kind: "STARTABLE", currentVersionId: "v-2" },
    ] as never);
    await expect(
      client().save({ ...base, items: [{ runtimeId: "rt-1", count: 1, nodeIds: ["b"] }] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(db.profileItem.createMany).not.toHaveBeenCalled();
  });

  it("refuses an always-on runtime as an item", async () => {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    db.runtime.findMany.mockResolvedValueOnce([
      { id: "rt-1", kind: "ALWAYS_ON", currentVersionId: "v-1" },
    ] as never);
    await expect(
      client().save({ ...base, items: [{ runtimeId: "rt-1", count: 1 }] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("releases holds this profile set on nodes it no longer owns", async () => {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    db.profile.findFirst.mockResolvedValueOnce({
      id: "p-1",
      updatedAt: new Date(),
      Nodes: [],
      Items: [],
    } as never);
    db.runtime.findMany.mockResolvedValueOnce([]);
    db.profile.updateMany.mockResolvedValueOnce({ count: 1 });
    db.profile.findMany.mockResolvedValueOnce([]);
    await client()
      .save({ ...base, profileId: "p-1" })
      .catch(() => undefined);
    expect(db.node.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { userId: "owner-1", holdProfileId: "p-1", id: { notIn: ["a"] } },
      data: { holdAt: null, holdProfileId: null },
    });
  });
});

describe("profiles.delete", () => {
  it("leaves the profile's holds to become a person's (FK SET NULL), never released", async () => {
    db.profile.findFirst.mockResolvedValueOnce({
      id: "p-1",
      Nodes: [{ nodeId: "a", hold: true, Node: { userId: "owner-1" } }],
    } as never);
    db.profile.deleteMany.mockResolvedValueOnce({ count: 1 });
    await client().delete({ profileId: "p-1" });
    expect(db.profile.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      id: "p-1",
      userId: "owner-1",
    });
    expect(db.profile.deleteMany).toHaveBeenCalled();
    expect(db.node.updateMany).not.toHaveBeenCalled();
  });

  for (const [label, auth] of [
    ["Full agent token", FULL_AGENT],
    ["cookie without CSRF", CSRF_LESS],
  ] as const) {
    it(`refuses a ${label} deleting a profile with hold lines`, async () => {
      db.profile.findFirst.mockResolvedValueOnce({
        id: "p-1",
        Nodes: [{ nodeId: "a", hold: true, Node: { userId: "owner-1" } }],
      } as never);
      db.node.count.mockResolvedValueOnce(0);
      await expect(client(auth).delete({ profileId: "p-1" })).rejects.toMatchObject({
        data: { reason: "human_only" },
      });
      expect(db.profile.deleteMany).not.toHaveBeenCalled();
    });

    it(`refuses a ${label} deleting a profile whose hold is still set`, async () => {
      db.profile.findFirst.mockResolvedValueOnce({ id: "p-1", Nodes: [] } as never);
      db.node.count.mockResolvedValueOnce(1);
      await expect(client(auth).delete({ profileId: "p-1" })).rejects.toMatchObject({
        data: { reason: "human_only" },
      });
    });
  }

  it("lets an agent delete a profile without holds", async () => {
    db.profile.findFirst.mockResolvedValueOnce({ id: "p-1", Nodes: [] } as never);
    db.node.count.mockResolvedValueOnce(0);
    await client(FULL_AGENT).delete({ profileId: "p-1" });
    expect(db.profile.deleteMany).toHaveBeenCalled();
    // A parent delete under fenceParentDelete (profile_node / profile_item cascade).
    expect(fenceLog.deletes.at(-1)).toMatchObject({ profileIds: ["p-1"] });
  });

  it("refuses a read-only agent", async () => {
    await expect(client(READ_AGENT).delete({ profileId: "p-1" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(db.profile.deleteMany).not.toHaveBeenCalled();
  });
});

describe("hold writes on apply", () => {
  function heldPlan(line: boolean, hold: { holdAt: Date | null; holdProfileId: string | null }) {
    db.profileNode.findMany.mockResolvedValueOnce([
      { nodeId: "a", hold: line, holdNote: line ? "games" : null },
    ]);
    db.profile.findFirst.mockResolvedValueOnce({
      id: "p-1",
      Nodes: [{ nodeId: "a", hold: line, holdNote: line ? "games" : null }],
      Items: [],
    } as never);
    db.node.findMany.mockResolvedValueOnce([
      {
        id: "a",
        slug: "a",
        connection: "ONLINE",
        trust: "FULL",
        trustChangedAt: null,
        trustLowerRequestedAt: null,
        labels: [],
        ...hold,
        portStart: 30000,
        portEnd: 30010,
        heldDefinitions: [],
        declaredResources: null,
        features: TEST_NODE_FEATURES,
        nodeInfo: null,
        nodeMetrics: null,
        nodeMetricsAt: null,
      },
    ] as never);
    db.runtimeVersion.findMany.mockResolvedValueOnce([]);
    db.runtimeInstance.findMany.mockResolvedValueOnce([]);
    db.runtimeInstance.findMany.mockResolvedValueOnce([]); // claimants (placement)
    db.fabric.findMany.mockResolvedValueOnce([]);
    db.runtimeOperation.create.mockResolvedValueOnce({
      id: "op-1",
      createdAt: new Date(),
    } as never);
  }
  const free = { holdAt: null, holdProfileId: null };
  const personHold = { holdAt: new Date(), holdProfileId: null };

  it("sets this profile's hold on a free hold-line node, only if it is still free or ours", async () => {
    heldPlan(true, free);
    db.node.findMany.mockResolvedValueOnce([{ id: "a", ...free }] as never);
    await client(FULL_AGENT).apply({ profileId: "p-1" });
    expect(db.node.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "a", userId: "owner-1", OR: [{ holdAt: null }, { holdProfileId: "p-1" }] },
      data: { holdNote: "games", holdProfileId: "p-1" },
    });
  });

  it("keeps a person's hold on a hold-line node as it is (never converted)", async () => {
    heldPlan(true, personHold);
    const preview = await client().apply({ profileId: "p-1", preview: true });
    if (preview.mode !== "preview") throw new Error("expected a preview");
    heldPlan(true, personHold);
    db.node.findMany.mockResolvedValueOnce([{ id: "a", ...personHold }] as never);
    await client().apply({ profileId: "p-1", fingerprint: preview.preview.fingerprint });
    expect(db.node.updateMany).not.toHaveBeenCalled();
  });

  for (const [label, auth] of [
    ["Full agent token", FULL_AGENT],
    ["cookie without CSRF", CSRF_LESS],
  ] as const)
    it(`refuses a ${label} when a person's hold lands after the plan`, async () => {
      heldPlan(false, free);
      db.node.findMany.mockResolvedValueOnce([{ id: "a", ...personHold }] as never);
      await expect(client(auth).apply({ profileId: "p-1" })).rejects.toMatchObject(
        auth === CSRF_LESS ? { code: "FORBIDDEN" } : { data: { reason: "node_held" } },
      );
      expect(db.node.updateMany).not.toHaveBeenCalled();
    });

  it("makes a person's preview stale when a hold changed since", async () => {
    heldPlan(false, free);
    const preview = await client().apply({ profileId: "p-1", preview: true });
    if (preview.mode !== "preview") throw new Error("expected a preview");
    heldPlan(false, free);
    db.node.findMany.mockResolvedValueOnce([{ id: "a", ...personHold }] as never);
    await expect(
      client().apply({ profileId: "p-1", fingerprint: preview.preview.fingerprint }),
    ).rejects.toMatchObject({ data: { reason: "preview_stale" } });
  });

  it("lets a person release another's hold on an owned node without a hold line", async () => {
    heldPlan(false, personHold);
    const preview = await client().apply({ profileId: "p-1", preview: true });
    if (preview.mode !== "preview") throw new Error("expected a preview");
    heldPlan(false, personHold);
    db.node.findMany.mockResolvedValueOnce([{ id: "a", ...personHold }] as never);
    await client().apply({ profileId: "p-1", fingerprint: preview.preview.fingerprint });
    expect(db.node.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "a", holdProfileId: null, holdAt: { not: null } },
      data: { holdAt: null },
    });
  });

  it("refuses a cookie without CSRF outright (it is neither a person nor an agent)", async () => {
    heldPlan(false, free);
    await expect(client(CSRF_LESS).apply({ profileId: "p-1" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(db.runtimeOperation.create).not.toHaveBeenCalled();
  });
});

describe("apply write checks", () => {
  it("refuses an agent when a planned hold write lands on nothing (node_held)", async () => {
    db.profileNode.findMany.mockResolvedValueOnce([{ nodeId: "a", hold: true, holdNote: null }]);
    db.profile.findFirst.mockResolvedValueOnce({
      id: "p-1",
      Nodes: [{ nodeId: "a", hold: true, holdNote: null }],
      Items: [],
    } as never);
    db.node.findMany.mockResolvedValueOnce([
      {
        id: "a",
        slug: "a",
        connection: "ONLINE",
        trust: "FULL",
        trustChangedAt: null,
        trustLowerRequestedAt: null,
        labels: [],
        holdAt: null,
        holdProfileId: null,
        portStart: 30000,
        portEnd: 30010,
        heldDefinitions: [],
        declaredResources: null,
        features: TEST_NODE_FEATURES,
        nodeInfo: null,
        nodeMetrics: null,
        nodeMetricsAt: null,
      },
    ] as never);
    db.runtimeVersion.findMany.mockResolvedValueOnce([]);
    db.runtimeInstance.findMany.mockResolvedValueOnce([]);
    db.runtimeInstance.findMany.mockResolvedValueOnce([]); // claimants (placement)
    db.fabric.findMany.mockResolvedValueOnce([]);
    db.runtimeOperation.create.mockResolvedValueOnce({
      id: "op-1",
      createdAt: new Date(),
    } as never);
    db.node.findMany.mockResolvedValueOnce([
      { id: "a", holdAt: null, holdProfileId: null },
    ] as never);
    db.node.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(client(FULL_AGENT).apply({ profileId: "p-1" })).rejects.toMatchObject({
      data: { reason: "node_held" },
    });
  });

  it("refuses as stale when the profile's lines changed after the plan (agents too)", async () => {
    planState();
    db.profileNode.findMany.mockReset();
    db.profileNode.findMany.mockResolvedValueOnce([{ nodeId: "a", hold: true, holdNote: null }]);
    db.runtimeOperation.create.mockResolvedValueOnce({
      id: "op-1",
      createdAt: new Date(),
    } as never);
    await expect(client(FULL_AGENT).apply({ profileId: "p-1" })).rejects.toMatchObject({
      data: { reason: "preview_stale" },
    });
    expect(db.node.updateMany).not.toHaveBeenCalled();
  });
});

describe("profiles.save races and empty hold lists", () => {
  for (const [label, auth] of [
    ["Full agent token", FULL_AGENT],
    ["cookie without CSRF", CSRF_LESS],
  ] as const)
    it(`refuses a ${label} sending holds: [] on a profile with a hold line`, async () => {
      db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
      db.profile.findFirst.mockResolvedValueOnce({
        id: "p-1",
        updatedAt: new Date(),
        Nodes: [{ nodeId: "a", hold: true, holdNote: null }],
        Items: [],
      } as never);
      await expect(
        client(auth).save({
          profileId: "p-1",
          slug: "evening",
          name: "Evening",
          nodeIds: ["a"],
          items: [],
          holds: [],
        }),
      ).rejects.toMatchObject(
        auth === CSRF_LESS ? { code: "FORBIDDEN" } : { data: { reason: "human_only" } },
      );
      expect(db.profileNode.deleteMany).not.toHaveBeenCalled();
      expect(db.profileNode.createMany).not.toHaveBeenCalled();
    });

  it("refuses a save that read an older profile (optimistic updatedAt)", async () => {
    db.node.findMany.mockResolvedValueOnce([{ id: "a" }] as never);
    db.profile.findFirst.mockResolvedValueOnce({
      id: "p-1",
      updatedAt: new Date(),
      Nodes: [{ nodeId: "a", hold: true, holdNote: null }],
      Items: [],
    } as never);
    db.runtime.findMany.mockResolvedValueOnce([]);
    db.profile.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      client(FULL_AGENT).save({
        profileId: "p-1",
        slug: "evening",
        name: "Evening",
        nodeIds: ["a"],
        items: [],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.profileNode.deleteMany).not.toHaveBeenCalled();
  });
});

describe("profile live counts with a node allowlist", () => {
  for (const kind of ["agent_token", "oauth_access_token"] as const) {
    for (const [label, nodeIds, expected] of [
      ["allowlisted", ["a"], 1],
      ["all nodes", null, 3],
      ["person", null, 3],
    ] as const) {
      it(`${kind} ${label}: runningNow excludes ranks and superseded reservations on hidden nodes`, async () => {
        const access = { scopes: ["read"] as const, nodeIds };
        const auth: CallerAuth =
          label === "person"
            ? PERSON
            : kind === "agent_token"
              ? { kind, userId: PERSON.userId, agentTokenId: "t", access }
              : { kind, userId: PERSON.userId, grantId: "g", access };
        db.node.findMany.mockResolvedValue([{ id: "a" }, { id: "hidden" }] as never);
        db.profile.findMany.mockResolvedValue([
          {
            id: "p-1",
            slug: "profile",
            name: "Profile",
            description: null,
            editor: "USER",
            editorUserId: PERSON.userId,
            updatedAt: new Date(),
            Nodes: [
              { nodeId: "a", hold: false, holdNote: null },
              { nodeId: "hidden", hold: false, holdNote: null },
            ],
            Items: [
              {
                id: "item-1",
                position: 0,
                runtimeId: "rt-1",
                versionId: "v-1",
                count: 3,
                nodeIds: [],
                Runtime: { slug: "rt", currentVersionId: "v-1" },
                Version: { version: 1 },
              },
            ],
            Operations: [],
          },
        ] as never);
        const base = {
          runtimeId: "rt-1",
          launchVersionId: "v-1",
          desiredState: "RUNNING",
          phase: "READY",
          Ranks: [{ rank: 0, nodeId: "a", claim: "HELD", Node: fullNode("a") }],
          Reservations: [],
        };
        db.runtimeInstance.findMany.mockResolvedValue([
          { ...base, id: "visible" },
          // A released historical rank is still hidden by runtimes.get's row predicate.
          {
            ...base,
            id: "hidden-rank",
            Ranks: [
              ...base.Ranks,
              { rank: 1, nodeId: "hidden", claim: "RELEASED", Node: fullNode("hidden") },
            ],
          },
          {
            ...base,
            id: "hidden-reservation",
            Reservations: [
              { index: 0, nodeId: "hidden", supersededGeneration: 1, Node: fullNode("hidden") },
            ],
          },
        ] as never);
        const profile = await client(auth).get({ profileId: "p-1" });
        // Rankless ALWAYS_ON instances bound to hidden nodes never enter profile counts.
        expect(db.runtimeInstance.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ Runtime: { kind: "STARTABLE" } }),
          }),
        );
        expect(profile.items[0]?.runningNow).toBe(expected);
        expect(profile.items[0]?.count).toBe(3);
        expect(profile.satisfied).toBe(expected === 3);
      });
    }
  }
});

it("refuses profile work on a live update-only node before any write", async () => {
  planState();
  await expect(
    client(PERSON, { relayAccess: () => "update_only" }).apply({ profileId: "p-1", preview: true }),
  ).rejects.toMatchObject({ data: { reason: "upgrade_wsmp" } });
  expect(db.runtimeOperation.create).not.toHaveBeenCalled();
  expect(db.node.updateMany).not.toHaveBeenCalled();
});

it.each([
  ["another process", {}, null, false],
  ["durable update-only", { rejectedProtocolVersion: "4.0" }, null, true],
  ["stale ONLINE", { rejectedProtocolVersion: "4.0", lastHeartbeatAt: new Date(0) }, null, false],
  ["refused duplicate", { rejectedProtocolVersion: "4.0", rejectedAt: new Date() }, null, false],
  ["local FULL", { rejectedProtocolVersion: "4.0" }, "full", false],
] as const)("profile apply/preview: %s", async (_label, accessRow, access, refused) => {
  planState({ running: true, accessRow });
  const result = client(PERSON, { relayAccess: () => access }).apply({
    profileId: "p-1",
    preview: true,
  });
  if (refused) await expect(result).rejects.toMatchObject({ data: { reason: "upgrade_wsmp" } });
  else await expect(result).resolves.toBeDefined();
  expect(db.runtimeOperation.create).not.toHaveBeenCalled();
});
