import { readdirSync, readFileSync } from "node:fs";
import { helloCoreSchema } from "./update-channel/v1.js";

const protocol = vi.hoisted(() => ({ version: "4.0", requireFutureHello: false }));
vi.mock("./update-channel/current-protocol.js", () => ({
  currentRelayProtocolVersion: () => protocol.version,
  currentRelaySubprotocol: () => `ws-model-proxy.relay.v${protocol.version.split(".")[0]}`,
}));

vi.mock("./frames.js", async (importOriginal) => {
  const current = await importOriginal<typeof import("./frames.js")>();
  return {
    ...current,
    serverToNodeControlFrameSchema: current.serverToNodeControlFrameSchema.refine(
      (frame) =>
        !protocol.requireFutureHello ||
        !["hello.ok", "hello.challenge", "protocol.error"].includes(frame.type) ||
        "futureRequired" in frame,
      "Future current hello.ok requires a field absent from v1.",
    ),
  };
});

import type { MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateTestHelloIdentity } from "./hello-identity.js";
import type { NodeIdentity } from "./node-credential-auth.js";
import { acceptanceRetryOf, type OperatorStep } from "./operator-step.js";

vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    BETTER_AUTH_URL: "https://proxy.example.com",
    WMP_TERMINAL_USER_LIMIT: 8,
    WMP_TERMINAL_CLI_LIMIT: 4,
  },
}));

vi.mock("@ws-model-proxy/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

const routing = vi.hoisted(() => ({
  disconnectNodeAtGeneration: vi.fn(async () => true),
  markTargetsDueAfterNodeReconnect: vi.fn(async () => 0),
}));
vi.mock("@ws-model-proxy/api/lib/pool-routing", () => routing);

vi.mock("../model-api/cache-affinity-observers.js", () => ({
  acknowledgeAffinityObservations: vi.fn(async () => undefined),
  discoverAffinityObservers: vi.fn(async () => undefined),
  observeAffinityReset: vi.fn(async () => []),
  recoverAffinityObservers: vi.fn(async () => undefined),
  registerAffinityObservers: vi.fn(async () => undefined),
  renewAffinityObservers: vi.fn(async () => undefined),
}));
vi.mock("../model-api/cache-affinity-generation.js", () => ({
  persistAffinityCounterEpoch: vi.fn(async () => undefined),
  readAffinityCounterEpoch: vi.fn(async () => null),
}));
vi.mock("../model-api/cache-affinity-residency.js", () => ({
  beginAffinityReset: vi.fn(() => () => undefined),
}));
vi.mock("../model-api/kv-eviction-feedback.js", () => ({
  resetKvEvictionForInstance: vi.fn(async () => undefined),
}));
vi.mock("./runtime-load-rollup.js", () => ({ observeRuntimeLoadRollup: vi.fn() }));
vi.mock("./node-metrics-rollup.js", () => ({ observeNodeMetricsRollup: vi.fn() }));

const { default: prisma } = await import("@ws-model-proxy/db");
const { RelaySessionManager, OPERATOR_ACCEPT_RETRIES, registerTerminalBridge } = await import(
  "./session-manager.js"
);
const { TERMINAL_PENDING_TTL_MS } = await import("./terminal-record.js");
const { onNodeEvent } = await import("@ws-model-proxy/api/lib/node-events");
type NodeEvent = import("@ws-model-proxy/api/lib/node-events").NodeEvent;
const { startsEndedBy } = await import("../runtimes/lifecycle.js");
const { observeRuntimeLoadRollup } = await import("./runtime-load-rollup.js");
const { observeNodeMetricsRollup } = await import("./node-metrics-rollup.js");

const db = prisma as unknown as {
  $transaction: MockInstance;
  $queryRaw: MockInstance;
  nodeCredential: {
    findUnique: MockInstance;
    findMany: MockInstance;
    update: MockInstance;
    updateMany: MockInstance;
  };
  node: {
    update: MockInstance;
    updateMany: MockInstance;
    findUnique: MockInstance;
    findMany: MockInstance;
  };
  runtimeInstance: { findMany: MockInstance; findFirst: MockInstance };
  executionTarget: { findMany: MockInstance };
};

/**
 * The stored node rows the trust path reads and writes (a hello's update, `node.state`'s
 * conditional update, the trust read): enough of the database for the session's trust to follow
 * what is stored.
 */
function storedNodes(userId: string) {
  const rows = new Map<string, Record<string, unknown>>();
  const row = (id: string) => {
    const found = rows.get(id) ?? {
      id,
      userId,
      trust: null,
      trustLowerRequestedAt: null,
      connectionGeneration: 0,
    };
    rows.set(id, found);
    return found;
  };
  const apply = (target: Record<string, unknown>, data: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && "increment" in value)
        target[key] = Number(target[key] ?? 0) + Number((value as { increment: number }).increment);
      else target[key] = value;
    }
  };
  const matches = (target: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) =>
      value !== null && typeof value === "object" && !(value instanceof Date)
        ? true
        : value instanceof Date
          ? target[key] instanceof Date && (target[key] as Date).getTime() === value.getTime()
          : target[key] === value,
    );
  return {
    rows,
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      const target = row(args.where.id);
      apply(target, args.data);
      return { ...target };
    },
    updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const id = String(args.where.id ?? "");
      const target = row(id);
      if (!matches(target, args.where)) return { count: 0 };
      apply(target, args.data);
      return { count: 1 };
    },
    findUnique: async (args: { where: { id: string } }) => ({ ...row(args.where.id) }),
  };
}

const testIdentity = generateTestHelloIdentity();

const SELF_UPDATE = { strategies: ["self-replace"], instancesSurvive: true, remote: "allowed" };
const STATE_FEATURES = {
  terminals: { supported: true, max: 4, approvalRequired: false },
  operatorTerminals: false,
  files: { roots: ["/home/me"], asRoot: false, source: "configured" },
  runtimeHosts: [],
  mediaExpand: false,
  liveStt: false,
  secrets: [],
  jobReservations: true,
  rankIdle: true,
  selfUpdate: SELF_UPDATE,
};
const identity: NodeIdentity = {
  credentialId: "cred-1",
  userId: "user-1",
  nodeId: "node-1",
  identityPublicKey: testIdentity.publicKey,
};
const ORIGIN = "https://proxy.example.com";
const TERMINAL_KEY = (() => {
  const bytes = Buffer.alloc(65, 9);
  bytes[0] = 0x04;
  return bytes.toString("base64url");
})();
let generation = 0;

class FakeSocket {
  protocol = "ws-model-proxy.relay.v4";
  readyState = 1;
  bufferedAmount = 0;
  sends: Array<string | ArrayBuffer> = [];
  closes: Array<{ code?: number; reason?: string }> = [];
  send(data: string | ArrayBuffer | Uint8Array) {
    this.sends.push(data instanceof Uint8Array ? data.slice().buffer : data);
  }
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closes.push({ code, reason });
  }
  json(): Array<Record<string, unknown>> {
    return this.sends
      .filter((send): send is string => typeof send === "string")
      .map((send) => JSON.parse(send) as Record<string, unknown>);
  }
  last(type: string) {
    return this.json().findLast((frame) => frame.type === type);
  }
}

function challenge(socket: FakeSocket): string {
  const frame = socket.json().find((message) => message.type === "hello.challenge");
  return String(frame?.nonce);
}

function heartbeat() {
  return JSON.stringify({ type: "heartbeat", id: "hb-1", sentAt: new Date().toISOString() });
}

function hello(
  socket: FakeSocket,
  overrides: {
    trust?: "full" | "relay";
    signature?: string;
    operatorTerminals?: boolean;
    shells?: string[];
  } = {},
) {
  const trust = overrides.trust ?? "full";
  return JSON.stringify({
    type: "hello",
    id: "hello-1",
    protocolVersion: "4.0",
    node: {
      slug: "box",
      version: "0.4.0",
      identityPublicKey: testIdentity.publicKey,
      identitySignature: overrides.signature ?? testIdentity.sign(challenge(socket), "box", ORIGIN),
      terminalPublicKey: TERMINAL_KEY,
      build: { commit: null, target: "x86_64-unknown-linux-gnu", installMethod: "script" },
    },
    trust: { value: trust, frozen: trust === "relay" },
    features: {
      terminals: {
        supported: true,
        max: 4,
        approvalRequired: false,
        ...(overrides.shells ? { shells: overrides.shells } : {}),
      },
      operatorTerminals: overrides.operatorTerminals ?? false,
      files: { roots: ["/home/me"], asRoot: false, source: "configured" },
      runtimeHosts: [],
      mediaExpand: false,
      liveStt: false,
      jobReservations: true,
      rankIdle: true,
      secrets: [],
      selfUpdate: SELF_UPDATE,
    },
    definitions: [],
    heldMetricCommandsHash: null,
    heldPortRange: null,
    heldFabricsHash: null,
  });
}

function credentialRow(overrides: Record<string, unknown> = {}) {
  return {
    revokedAt: null,
    identityPublicKey: testIdentity.publicKey,
    User: { banned: false, banExpires: null, deletionRequestedAt: null },
    Node: {
      id: "node-1",
      userId: "user-1",
      slug: "box",
      trust: "FULL",
      trustLowerRequestedAt: null,
    },
    ...overrides,
  };
}

describe("RelaySessionManager (relay 4.0)", () => {
  let manager: InstanceType<typeof RelaySessionManager>;
  let stored: ReturnType<typeof storedNodes>;
  /** A person's lowering as the API writes it (`nodes.lowerTrust`), then tells the manager. */
  const lowerTrust = (at = new Date()) => {
    stored.rows.set("node-1", {
      ...(stored.rows.get("node-1") ?? {
        id: "node-1",
        userId: "user-1",
        trust: null,
        connectionGeneration: 0,
      }),
      trustLowerRequestedAt: at,
    });
    return manager.requestTrustLower("node-1");
  };

  beforeEach(() => {
    protocol.version = "4.0";
    protocol.requireFutureHello = false;
    vi.clearAllMocks();
    manager = new RelaySessionManager();
    db.$transaction.mockImplementation(async (callback: (tx: typeof db) => unknown) =>
      callback(db),
    );
    db.nodeCredential.findUnique.mockResolvedValue(credentialRow());
    db.nodeCredential.findMany.mockResolvedValue([
      {
        id: identity.credentialId,
        nodeId: identity.nodeId,
        revokedAt: null,
        User: { banned: false, banExpires: null, deletionRequestedAt: null },
      },
    ]);
    db.nodeCredential.update.mockResolvedValue({});
    stored = storedNodes("user-1");
    db.node.update.mockImplementation(async (args: Parameters<typeof stored.update>[0]) => {
      const written = await stored.update(args);
      generation = Number(written.connectionGeneration);
      return written;
    });
    db.node.update.mockClear();
    db.node.updateMany.mockImplementation(stored.updateMany);
    db.node.findUnique.mockImplementation(stored.findUnique);
    db.node.findMany.mockImplementation(async (args?: { where?: { id?: { in?: string[] } } }) => {
      const ids = args?.where?.id?.in ?? [...stored.rows.keys()];
      return ids.map((id) => stored.rows.get(id)).filter(Boolean);
    });
    db.runtimeInstance.findMany.mockResolvedValue([]);
    db.runtimeInstance.findFirst.mockResolvedValue(null);
    db.executionTarget.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    manager.dispose();
  });

  async function connect(options: Parameters<typeof hello>[1] = {}) {
    const socket = new FakeSocket();
    expect(manager.acceptAuthenticatedSocket({ socket, identity })).toBe(true);
    await manager.handleTextFrame(socket, hello(socket, options));
    return socket;
  }

  function fixtureHello(socket: FakeSocket, override: Record<string, unknown> = {}) {
    const fixture = helloCoreSchema.parse(
      JSON.parse(
        readFileSync(
          new URL(
            "../../../cli/tests/fixtures/update-channel-v1/node-to-server/hello-self-update.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
    return JSON.stringify({
      ...fixture,
      node: {
        ...fixture.node,
        slug: "box",
        identityPublicKey: testIdentity.publicKey,
        identitySignature: testIdentity.sign(challenge(socket), "box", ORIGIN),
        terminalIdentity: undefined,
      },
      ...override,
    });
  }

  it.each(["4.1", "5.0"])(
    "keeps full access for a current %s node when the release reader advances",
    async (version) => {
      protocol.version = version;
      const socket = new FakeSocket();
      socket.protocol = `ws-model-proxy.relay.v${version.split(".")[0]}`;
      manager.acceptAuthenticatedSocket({ socket, identity });
      const frame = JSON.parse(hello(socket)) as Record<string, unknown>;
      await manager.handleTextFrame(socket, JSON.stringify({ ...frame, protocolVersion: version }));
      expect(socket.last("hello.ok")).toMatchObject({ protocolVersion: version });
      expect(socket.last("hello.ok")).not.toHaveProperty("access");
      expect(manager.nodeSession("node-1")?.relayAccess).toBe("full");
      expect(manager.getOnlineNodeIds()).toEqual(["node-1"]);
    },
  );

  it.each([
    ["5.0", "4.0", "5.0", "upgrade_server"],
    ["5.0", "5.0", "4.0", "upgrade_cli"],
    ["6.0", "4.0", "5.0", "upgrade_server"],
  ])("binds hello %s / accepted %s / claimed %s", async (server, accepted, claimed, code) => {
    protocol.version = server;
    const socket = new FakeSocket();
    socket.protocol = `ws-model-proxy.relay.v${accepted.split(".")[0]}`;
    manager.acceptAuthenticatedSocket({ socket, identity });
    const frame = JSON.parse(hello(socket)) as Record<string, unknown>;
    await manager.handleTextFrame(socket, JSON.stringify({ ...frame, protocolVersion: claimed }));
    expect(socket.last("protocol.error")).toMatchObject({ code });
    expect(socket.last("hello.ok")).toBeUndefined();
    expect(manager.relayAccess("node-1")).toBeNull();
    expect(db.node.update).not.toHaveBeenCalled();
  });

  it("blocks placement and STOP while an update-only registration waits for trust sync", async () => {
    const { createNodeRelayServices } = await import("./node-services.js");
    const { placementNodeOf } = await import("../../../../packages/api/src/lib/placement-load");
    const { stopInstancesOnNode } = await import(
      "../../../../packages/api/src/routers/runtime-lifecycle"
    );
    protocol.version = "5.0";
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    let resume: () => void = () => undefined;
    let reached: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const findUnique = stored.findUnique;
    db.node.findUnique.mockImplementation(async (args: Parameters<typeof findUnique>[0]) => {
      if (manager.relayAccess("node-1") !== null) {
        reached();
        await gate;
      }
      return findUnique(args);
    });
    const registering = manager.handleTextFrame(socket, fixtureHello(socket));
    await paused;
    try {
      expect(stored.rows.get("node-1")?.connection).toBe("ONLINE");
      expect(socket.last("hello.ok")).toBeUndefined();
      expect(manager.nodeSession("node-1")).toBeNull();
      const { services } = createNodeRelayServices({
        relayAccess: manager.relayAccess.bind(manager),
        nodeSession: manager.nodeSession.bind(manager),
        sendToNode: manager.sendToNode.bind(manager),
        requestTrustLower: manager.requestTrustLower.bind(manager),
        closeSessionsForNodes: manager.closeSessionsForNodes.bind(manager),
      });
      expect(services.relayAccess?.("node-1")).toBe("update_only");
      const row = {
        id: "node-1",
        slug: "box",
        connection: "ONLINE" as const,
        protocolVersion: "4.0",
        rejectedProtocolVersion: "4.0",
        rejectedAt: null,
        trust: "FULL" as const,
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
        features: STATE_FEATURES,
        nodeMetrics: null,
        nodeMetricsAt: null,
      };
      const placement = placementNodeOf(
        row,
        new Date(),
        new Set(),
        services.relayAccess?.("node-1"),
      );
      expect(placement.needsUpdate).toBe(true);
      db.runtimeInstance.findMany.mockResolvedValue([
        {
          id: "inst-1",
          Ranks: [{ claim: "HELD", Node: { id: "node-1", connection: "ONLINE" } }],
          Reservations: [],
        },
      ]);
      await expect(
        stopInstancesOnNode(
          {
            auth: {
              kind: "cookie_session",
              userId: "user-1",
              sessionId: "session",
              csrfVerified: true,
            },
            session: { user: { id: "user-1" }, session: {} } as never,
            services: { nodes: services },
          },
          "user-1",
          "node-1",
        ),
      ).rejects.toMatchObject({ data: { reason: "upgrade_wsmp" } });
    } finally {
      resume();
      await registering;
    }
    expect(manager.relayAccess("node-1")).toBe("update_only");
    await manager.removeSession(socket);
    expect(manager.relayAccess("node-1")).toBeNull();
  });

  it("encodes v1 hello and update independently of a changed current 5.0 schema", async () => {
    protocol.version = "5.0";
    protocol.requireFutureHello = true;
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    await manager.handleTextFrame(socket, fixtureHello(socket));
    expect(socket.last("hello.ok")).toMatchObject({
      access: "update_only",
      protocolVersion: "4.0",
      serverProtocolVersion: "5.0",
    });
    const frame = JSON.parse(
      readFileSync(
        new URL(
          "../../../cli/tests/fixtures/update-channel-v1/server-to-node/agent.update.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(manager.sendToNode("node-1", frame)).toBe(true);
    expect(socket.last("agent.update")).toEqual(frame);
  });

  it("preserves non-core declarations and inventory on update-only hello and state", async () => {
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    await manager.handleTextFrame(socket, hello(socket));
    const row = stored.rows.get("node-1");
    if (!row) throw new Error("missing node");
    const retained = {
      features: {
        ...STATE_FEATURES,
        runtimeHosts: ["10.0.0.1"],
        secrets: [{ name: "WSMP_SECRET_KEEP", updatedAt: "2026-10-01T00:00:00Z" }],
        future: { keep: true },
      },
      environment: { wsl: true },
      heldDefinitions: [{ versionId: "kept" }],
      heldMetricCommandsHash: "metrics",
      heldFabricsHash: "fabrics",
      detectedServers: [{ name: "inventory" }],
    };
    Object.assign(row, retained);
    protocol.version = "5.0";
    const old = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket: old, identity });
    await manager.handleTextFrame(old, fixtureHello(old));
    expect(row).toMatchObject(retained);
    await manager.handleTextFrame(
      old,
      JSON.stringify({
        type: "node.state",
        trust: { value: "full", frozen: false },
        features: { selfUpdate: { ...SELF_UPDATE, remote: "off" } },
      }),
    );
    expect(row).toMatchObject({
      ...retained,
      features: { ...retained.features, selfUpdate: { ...SELF_UPDATE, remote: "off" } },
    });
    protocol.version = "4.0";
    protocol.requireFutureHello = false;
    const full = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket: full, identity });
    await manager.handleTextFrame(full, hello(full));
    expect(manager.nodeSession("node-1")?.relayAccess).toBe("full");
  });

  it.each(["04.0", "4.00"])("refuses noncanonical %s through upgrade_cli", async (version) => {
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    const frame = JSON.parse(hello(socket));
    await manager.handleTextFrame(socket, JSON.stringify({ ...frame, protocolVersion: version }));
    expect(socket.last("protocol.error")).toMatchObject({ code: "upgrade_cli" });
    expect(manager.nodeSession("node-1")).toBeNull();
  });

  it("keeps full access after a refused duplicate writes a display marker", async () => {
    const full = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket: full, identity });
    await manager.handleTextFrame(full, hello(full));
    const duplicate = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket: duplicate, identity });
    const frame = JSON.parse(hello(duplicate));
    await manager.handleTextFrame(duplicate, JSON.stringify({ ...frame, protocolVersion: "3.0" }));
    expect(duplicate.last("protocol.error")).toMatchObject({ code: "upgrade_cli" });
    expect(stored.rows.get("node-1")?.rejectedProtocolVersion).toBe("3.0");
    expect(manager.nodeSession("node-1")?.relayAccess).toBe("full");
    expect(manager.getOnlineNodeIds()).toEqual(["node-1"]);
    expect(manager.sendToNode("node-1", { type: "runtime.detect", id: "still-working" })).toBe(
      true,
    );
  });

  it("silently drops every non-channel inbound frame, including future types and binary", async () => {
    protocol.version = "5.0";
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    const route = vi.fn();
    const ready = vi.fn();
    const definitionSync = vi.fn(async () => "expect" as const);
    manager.setNodeFrameHandlers({
      "runtime.detected": route,
      "runtime.job.result": route,
      nodeReady: ready,
      trustRaised: ready,
      definitionSync,
    });
    await manager.handleTextFrame(
      socket,
      fixtureHello(socket, { obsolete: "ignored", definitions: "ignored" }),
    );
    expect(ready).not.toHaveBeenCalled();
    expect(definitionSync).not.toHaveBeenCalled();
    db.node.updateMany.mockClear();
    const before = socket.sends.length;
    const root = new URL(
      "../../../cli/tests/fixtures/relay-4.0/frames/node-to-server/",
      import.meta.url,
    );
    for (const file of readdirSync(root)) {
      const frame = JSON.parse(readFileSync(new URL(file, root), "utf8")) as { type: string };
      if (!["hello", "heartbeat", "node.state", "agent.update.progress"].includes(frame.type))
        await manager.handleTextFrame(socket, JSON.stringify(frame));
    }
    await manager.handleTextFrame(
      socket,
      JSON.stringify({ type: "future.frame", inventory: "never stored" }),
    );
    await manager.handleTextFrame(socket, fixtureHello(socket));
    manager.handleBinaryFrame(socket, new Uint8Array([0, 0, 0, 0]).buffer);
    expect(socket.closes).toEqual([]);
    expect(socket.sends).toHaveLength(before);
    expect(route).not.toHaveBeenCalled();
    expect(db.node.updateMany).not.toHaveBeenCalled();
    expect(manager.getOnlineNodeIds()).toEqual([]);
    expect(manager.getLiveNodeTelemetry(["node-1"]).size).toBe(0);
    expect(manager.nodeSession("node-1")).toMatchObject({
      relayAccess: "update_only",
      selfUpdate: SELF_UPDATE,
      browserTerminals: false,
      operatorTerminals: false,
    });
    await manager.handleTextFrame(socket, heartbeat());
    expect(socket.last("heartbeat.pong")).toBeDefined();
    // The update-only session's heartbeat re-stamps its durable marker (fenced by generation).
    expect(db.node.updateMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ id: "node-1", connection: "ONLINE" }),
      data: expect.objectContaining({ rejectedProtocolVersion: "4.0", rejectedAt: null }),
    });
  });

  it("refuses every outbound non-channel frame at sendToNode and the direct relay path", async () => {
    protocol.version = "4.1";
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    await manager.handleTextFrame(socket, fixtureHello(socket));
    const { serverToNodeControlFrameSchema } = await import("./frames.js");
    const root = new URL(
      "../../../cli/tests/fixtures/relay-4.0/frames/server-to-node/",
      import.meta.url,
    );
    const before = socket.sends.length;
    for (const file of readdirSync(root)) {
      const candidate = JSON.parse(readFileSync(new URL(file, root), "utf8")) as { type: string };
      if (
        ![
          "hello.challenge",
          "hello.ok",
          "protocol.error",
          "heartbeat.pong",
          "trust.lower",
          "agent.update",
          "agent.update.ack",
        ].includes(candidate.type)
      ) {
        const frame = serverToNodeControlFrameSchema.parse(candidate);
        expect(manager.sendToNode("node-1", frame), frame.type).toBe(false);
      }
    }
    expect(() =>
      manager.sendRelayRequest({
        nodeId: "node-1",
        handle: "model",
        requestId: "r",
        family: "chat.completions",
        method: "POST",
        path: "/v1/chat/completions",
        headers: {},
        timeoutMs: 1000,
      }),
    ).toThrow("needs an update");
    const speech = JSON.parse(
      readFileSync(
        new URL("../../../cli/tests/fixtures/relay-4.0/stt/stt-frames.json", import.meta.url),
        "utf8",
      ),
    ) as { frames: { openVllm: string } };
    expect(
      manager.sendToNode(
        "node-1",
        serverToNodeControlFrameSchema.parse(JSON.parse(speech.frames.openVllm)),
      ),
    ).toBe(false);
    const opId = Buffer.alloc(16, 4).toString("base64url");
    const tracked = {
      opId,
      nodeId: "node-1",
      userId: "user-1",
      op: "read" as const,
      markResult: vi.fn(),
      markData: vi.fn(),
      markRejected: vi.fn(),
      markMalformed: vi.fn(),
      markLost: vi.fn(),
    };
    expect(
      manager.dispatchFileOp(tracked, {
        type: "file.op",
        opId,
        op: "read",
        args: { path: "/home/me/a" },
      }),
    ).toBe(false);
    expect(socket.sends).toHaveLength(before);
  });

  it("keeps the owner, generation, Full control and remote-update gates in update-only mode", async () => {
    protocol.version = "5.0";
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    await manager.handleTextFrame(socket, fixtureHello(socket));
    const { createAgentUpdates } = await import("./agent-updates.js");
    const { agentUpdateFrameSchema } = await import("./update-channel/v1.js");
    const updates = createAgentUpdates(manager);
    const frame = agentUpdateFrameSchema.parse(
      JSON.parse(
        readFileSync(
          new URL(
            "../../../cli/tests/fixtures/update-channel-v1/server-to-node/agent.update.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
    const guard = {
      userId: "user-1",
      connectionGeneration: manager.nodeSession("node-1")?.connectionGeneration ?? 0,
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(updates.port.send("node-1", frame, { ...guard, userId: "another-owner" })).toBe(false);
    warn.mockRestore();
    expect(
      updates.port.send("node-1", frame, {
        ...guard,
        connectionGeneration: guard.connectionGeneration + 1,
      }),
    ).toBe(false);
    expect(updates.port.send("node-1", frame, guard)).toBe(true);
    await manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "node.state",
        trust: { value: "full", frozen: false },
        features: { selfUpdate: { ...SELF_UPDATE, remote: "off" } },
      }),
    );
    expect(updates.port.send("node-1", frame, guard)).toBe(false);
    await manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "node.state",
        trust: { value: "full", frozen: false },
        features: { selfUpdate: SELF_UPDATE },
      }),
    );
    await lowerTrust();
    expect(updates.port.send("node-1", frame, guard)).toBe(false);
    await updates.stop();
  });

  it("keeps trust lowering and self-update state while ignoring other node.state features", async () => {
    protocol.version = "5.0";
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    await manager.handleTextFrame(socket, fixtureHello(socket));
    await lowerTrust();
    expect(socket.last("trust.lower")).toBeDefined();
    await manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "node.state",
        trust: { value: "relay", frozen: true },
        features: {
          selfUpdate: { ...SELF_UPDATE, remote: "off" },
          terminals: "ignored",
          secrets: "ignored",
        },
      }),
    );
    expect(manager.nodeSession("node-1")).toMatchObject({
      trust: "relay",
      selfUpdate: { remote: "off" },
      browserTerminals: false,
    });
    expect(stored.rows.get("node-1")?.features).toMatchObject({
      selfUpdate: { remote: "off" },
    });
  });

  it.each(["signature", "binding", "revoked"])(
    "keeps the %s authentication check for update-only hello",
    async (failure) => {
      protocol.version = "5.0";
      const socket = new FakeSocket();
      manager.acceptAuthenticatedSocket({ socket, identity });
      const frame = JSON.parse(fixtureHello(socket));
      if (failure === "signature") frame.node.identitySignature = "A".repeat(86);
      if (failure === "binding")
        db.nodeCredential.findUnique.mockResolvedValue(
          credentialRow({ Node: { id: "another-node", userId: "user-1", slug: "box" } }),
        );
      if (failure === "revoked")
        db.nodeCredential.findUnique.mockResolvedValue(credentialRow({ revokedAt: new Date() }));
      await manager.handleTextFrame(socket, JSON.stringify(frame));
      expect(socket.last("hello.ok")).toBeUndefined();
      expect(socket.closes.length).toBeGreaterThan(0);
    },
  );

  describe("agent.update and a successor hello (F-FA-1, P5)", () => {
    /** The update rows `startAgentUpdate` writes, in memory (Prisma stays mocked). */
    function updateRows() {
      const rows: Array<Record<string, unknown>> = [];
      const matching = (where: Record<string, unknown> = {}) =>
        rows.filter((row) => Object.entries(where).every(([key, value]) => row[key] === value));
      Object.assign(prisma.nodeAgentUpdate, {
        findFirst: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
          const [found] = matching(where);
          return found ? { ...found } : null;
        }),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          rows.push({ endedAt: null, createdAt: new Date(), ...data });
          return { id: data.id };
        }),
        deleteMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
          const gone = matching(where);
          for (const row of gone) rows.splice(rows.indexOf(row), 1);
          return { count: gone.length };
        }),
        updateMany: vi.fn(
          async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            const found = matching(where);
            for (const row of found) Object.assign(row, data);
            return { count: found.length };
          },
        ),
      });
      return rows;
    }

    async function setUp(frozen = false) {
      const { startAgentUpdate } = await import("@ws-model-proxy/api/lib/agent-updates");
      const { createAgentUpdates } = await import("./agent-updates.js");
      const updates = createAgentUpdates(manager);
      const rows = updateRows();
      const first = frozen ? new FakeSocket() : await connect();
      if (frozen) {
        manager.acceptAuthenticatedSocket({ socket: first, identity });
        await manager.handleTextFrame(first, fixtureHello(first));
      }
      Object.assign(stored.rows.get("node-1") ?? {}, {
        agentUpdatePolicy: "ALLOWED",
        cliVersion: "0.4.0",
        cliBuild: { commit: null, installMethod: "script", target: "x86_64-unknown-linux-gnu" },
      });
      (db.node as unknown as { findFirst: MockInstance }).findFirst.mockImplementation(
        async () => ({ ...stored.rows.get("node-1") }),
      );
      // The node's authority lock reads the stored row; the update's row lock reads `rows`.
      db.$queryRaw.mockImplementation(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (sql.includes("FROM node_agent_update WHERE"))
            return rows
              .filter((row) => row.id === values[0])
              .map((row) => ({ phase: row.phase, endedAt: row.endedAt, force: row.force }));
          if (sql.includes("FROM node WHERE")) return [{ ...stored.rows.get("node-1") }];
          return [{ acquired: true }];
        },
      );
      const port = {
        ...updates.port,
        server: async () => ({
          version: "0.4.3",
          commit: null,
          sourceBuild: false,
          cargoInstall: "test",
          windowsUpdates: false,
        }),
        release: async () => ({
          kind: "release" as const,
          version: "0.4.3",
          commit: null,
          releaseUrl: "https://r.example/v0.4.3",
          artifacts: {
            "x86_64-unknown-linux-gnu": {
              url: "https://r.example/a.tar.xz",
              sha256: "a".repeat(64),
            },
          },
        }),
      };
      const start = () =>
        startAgentUpdate(port, {
          userId: "user-1",
          nodeId: "node-1",
          force: false,
          origin: "https://proxy.example.com",
        });
      const successor = () => {
        const socket = new FakeSocket();
        expect(manager.acceptAuthenticatedSocket({ socket, identity })).toBe(true);
        const frame = JSON.parse(hello(socket));
        frame.node.version = "0.4.0";
        frame.node.build = {
          commit: null,
          installMethod: "script",
          target: "x86_64-unknown-linux-gnu",
        };
        return { socket, frame: JSON.stringify(frame) };
      };
      return { updates, rows, first, start, successor };
    }

    it.each(["4.1", "5.0"])(
      "updates a frozen 4.0 node through confirmed against relay %s",
      async (version) => {
        protocol.version = version;
        const { updates, rows, first, start } = await setUp(true);
        manager.setNodeFrameHandlers(updates.handlers);
        expect(first.last("hello.ok")).toMatchObject({
          access: "update_only",
          serverProtocolVersion: version,
          protocolVersion: "4.0",
          definitionSync: "none",
        });
        const started = await start();
        expect(started).toMatchObject({ kind: "started" });
        const updateId = String(first.last("agent.update")?.updateId);
        for (const phase of ["downloading", "verifying", "armed", "swapped", "restarting"]) {
          await manager.handleTextFrame(
            first,
            JSON.stringify({ type: "agent.update.progress", updateId, phase }),
          );
        }
        const successor = new FakeSocket();
        manager.acceptAuthenticatedSocket({ socket: successor, identity });
        await manager.handleTextFrame(successor, fixtureHello(successor));
        await manager.handleTextFrame(
          successor,
          JSON.stringify({ type: "agent.update.progress", updateId, phase: "confirmed" }),
        );
        expect(rows[0]).toMatchObject({ phase: "CONFIRMED" });
        expect(successor.last("agent.update.ack")).toMatchObject({ updateId });
        await updates.stop();
      },
    );

    it("P5: a successor hello that committed its generation refuses agent.update on the previous socket", async () => {
      const { updates, rows, first, start, successor } = await setUp();
      let started: unknown;
      db.$transaction.mockImplementationOnce(async (callback: (tx: typeof db) => unknown) => {
        const registered = await callback(db);
        // Registration committed generation 2; the session map still holds generation 1.
        expect(stored.rows.get("node-1")?.connectionGeneration).toBe(2);
        expect(manager.nodeSession("node-1")?.connectionGeneration).toBe(1);
        started = await start();
        return registered;
      });
      const second = successor();
      await manager.handleTextFrame(second.socket, second.frame);
      expect(started).toMatchObject({ kind: "refused", reason: "node_offline" });
      expect(first.last("agent.update")).toBeUndefined();
      expect(second.socket.last("agent.update")).toBeUndefined();
      // Nothing was claimed for the node to answer.
      expect(rows).toEqual([]);
      await updates.stop();
    });

    it("P5 control: once the successor is installed, the update goes to it", async () => {
      const { updates, first, start, successor } = await setUp();
      const second = successor();
      await manager.handleTextFrame(second.socket, second.frame);
      expect(await start()).toMatchObject({ kind: "started", connectionGeneration: 2 });
      expect(first.last("agent.update")).toBeUndefined();
      expect(second.socket.last("agent.update")).toMatchObject({
        type: "agent.update",
        version: "0.4.3",
      });
      await updates.stop();
    });
  });

  it("registers a signed 4.0 hello and answers hello.ok with the node id", async () => {
    const socket = await connect();
    expect(socket.last("hello.ok")).toEqual({
      type: "hello.ok",
      id: "hello-1",
      protocolVersion: "4.0",
      nodeId: "node-1",
      definitionSync: "none",
    });
    expect(manager.getOnlineNodeIds()).toEqual(["node-1"]);
    expect(manager.getLiveNodeState("node-1")).toMatchObject({ trust: "full", slug: "box" });
    expect(routing.markTargetsDueAfterNodeReconnect).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: "node-1" }),
    );
  });

  it("a lowering while a reconnect's registration runs keeps the new session Relay", async () => {
    // The node's previous session is installed; its reconnect registers Full, and before the
    // registration resumes a person lowers trust (on the installed session).
    const first = await connect();
    let resume: (value: unknown) => void = () => undefined;
    db.$transaction.mockImplementationOnce(
      (callback: (tx: typeof db) => unknown) =>
        new Promise((resolve) => {
          resume = () => resolve(callback(db));
        }),
    );
    const socket = new FakeSocket();
    expect(manager.acceptAuthenticatedSocket({ socket, identity })).toBe(true);
    const pending = manager.handleTextFrame(socket, hello(socket));
    await new Promise((resolve) => setTimeout(resolve, 0));
    lowerTrust();
    resume(undefined);
    await pending;
    expect(first.closes.length).toBeGreaterThan(0);
    expect(manager.getLiveNodeState("node-1")).toMatchObject({ trust: "relay" });
    // And the node is asked to lower.
    expect(socket.last("trust.lower")).toMatchObject({ type: "trust.lower" });
  });

  it("a lowering while hello finishes still reaches the node once the hello is acknowledged", async () => {
    let resume: (value: number) => void = () => undefined;
    routing.markTargetsDueAfterNodeReconnect.mockImplementationOnce(
      () => new Promise<number>((resolve) => (resume = resolve)),
    );
    const socket = new FakeSocket();
    expect(manager.acceptAuthenticatedSocket({ socket, identity })).toBe(true);
    const pending = manager.handleTextFrame(socket, hello(socket));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Installed, not acknowledged yet: the lowering cannot be sent now.
    lowerTrust();
    resume(0);
    await pending;
    expect(manager.getLiveNodeState("node-1")).toMatchObject({ trust: "relay" });
    expect(socket.last("hello.ok")).toBeDefined();
    expect(socket.last("trust.lower")).toMatchObject({ type: "trust.lower" });
  });

  it("refuses a hello whose identity proof does not verify", async () => {
    const socket = await connect({ signature: Buffer.alloc(64, 1).toString("base64url") });
    expect(socket.last("protocol.error")).toMatchObject({ code: "malformed" });
    expect(socket.closes).toHaveLength(1);
    expect(manager.getOnlineNodeIds()).toEqual([]);
    expect(db.node.update).not.toHaveBeenCalled();
  });

  it("answers heartbeat before starting a blocked database write", async () => {
    const socket = await connect();
    let finish: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    db.node.updateMany.mockImplementationOnce(async () => {
      expect(socket.last("heartbeat.pong")).toMatchObject({ id: "hb-1" });
      await blocked;
      return { count: 1 };
    });
    const pending = manager.handleTextFrame(socket, heartbeat());
    try {
      expect(socket.last("heartbeat.pong")).toMatchObject({ id: "hb-1" });
    } finally {
      finish();
      await pending;
    }
  });

  it("keeps a sent heartbeat pong when the database write fails and logs the failure", async () => {
    const socket = await connect();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.node.updateMany.mockRejectedValueOnce(new Error("database unavailable"));
    try {
      await manager.handleTextFrame(socket, heartbeat());
      expect(socket.last("heartbeat.pong")).toMatchObject({ id: "hb-1" });
      expect(errors).toHaveBeenCalledWith("[relay] heartbeat write failed", "Error");
    } finally {
      errors.mockRestore();
    }
  });

  it.each([
    ["5.0", "upgrade_server"],
    ["3.0", "upgrade_cli"],
  ])("refuses protocol %s with %s and remembers it", async (protocolVersion, code) => {
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    await manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "hello",
        id: "h",
        protocolVersion,
        node: { version: "2.0.0" },
      }),
    );
    expect(socket.last("protocol.error")).toMatchObject({
      code,
      supportedVersions: ["4.0"],
      message: expect.stringContaining(
        code === "upgrade_server" ? "Upgrade the WS Model Proxy server" : "Upgrade wsmp",
      ),
    });
    expect(db.node.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          rejectedProtocolVersion: protocolVersion,
          rejectedCliVersion: "2.0.0",
        }),
      }),
    );
  });

  it("refuses a 4.0 hello from an older wsmp build with an upgrade message and remembers it", async () => {
    const socket = new FakeSocket();
    manager.acceptAuthenticatedSocket({ socket, identity });
    // Same protocol, but missing fields this server requires (e.g. features.files.source).
    await manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "hello",
        id: "h",
        protocolVersion: "4.0",
        node: { version: "0.4.0" },
      }),
    );
    expect(socket.last("protocol.error")).toMatchObject({ code: "upgrade_cli" });
    expect(socket.closes).toHaveLength(1);
    expect(manager.getOnlineNodeIds()).toEqual([]);
    expect(db.node.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          rejectedProtocolVersion: "4.0",
          rejectedCliVersion: "0.4.0",
        }),
      }),
    );
  });

  it("refuses an identity key other than the enrolled one", async () => {
    db.nodeCredential.findUnique.mockResolvedValue(credentialRow({ identityPublicKey: "other" }));
    const socket = await connect();
    expect(socket.last("protocol.error")).toMatchObject({ code: "identity_mismatch" });
    expect(db.nodeCredential.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastRefusedReason: "identity_mismatch" }),
      }),
    );
    expect(manager.getOnlineNodeIds()).toEqual([]);
  });

  it("sends trust.lower when a person's lowering is still unconfirmed, and applies Relay", async () => {
    const requestedAt = new Date("2026-10-01T00:00:00.000Z");
    stored.rows.set("node-1", {
      id: "node-1",
      userId: "user-1",
      trust: "FULL",
      trustLowerRequestedAt: requestedAt,
      connectionGeneration: 0,
    });
    db.nodeCredential.findUnique.mockResolvedValue(
      credentialRow({
        Node: {
          id: "node-1",
          userId: "user-1",
          slug: "box",
          trust: "FULL",
          trustLowerRequestedAt: requestedAt,
        },
      }),
    );
    const socket = await connect();
    expect(socket.last("trust.lower")).toMatchObject({ requestedAt: requestedAt.toISOString() });
    expect(manager.getLiveNodeState("node-1")?.trust).toBe("relay");
  });

  it("declares the exact body length so the node never sends a chunked body", async () => {
    const socket = await connect();
    const body = new TextEncoder().encode('{"model":"m","messages":[]}');
    manager.sendRelayRequest({
      nodeId: "node-1",
      handle: "llama",
      requestId: "req-len",
      family: "chat.completions",
      method: "POST",
      path: "/v1/chat/completions",
      headers: { "content-type": "application/json" },
      bodyChunks: [body.subarray(0, 5), body.subarray(5)],
      timeoutMs: 60_000,
    });
    expect(socket.last("relay.request")).toMatchObject({
      expectBody: true,
      bodyBytes: body.byteLength,
    });
  });

  it("sends relay requests by handle and routes the answer only from the owning node", async () => {
    const socket = await connect();
    const onComplete = vi.fn();
    manager.registerRelayResponseHandlers({
      nodeId: "node-1",
      requestId: "req-1",
      handlers: {
        onHeaders: vi.fn(),
        onBody: vi.fn(),
        onComplete,
        onError: vi.fn(),
        onCancelled: vi.fn(),
      },
    });
    manager.sendRelayRequest({
      nodeId: "node-1",
      handle: "llama",
      requestId: "req-1",
      family: "chat.completions",
      method: "POST",
      path: "/v1/chat/completions",
      headers: { "content-type": "application/json" },
      timeoutMs: 60_000,
    });
    expect(socket.last("relay.request")).toMatchObject({ handle: "llama", expectBody: false });
    expect(socket.last("relay.request")).not.toHaveProperty("bodyBytes");
    await manager.handleTextFrame(
      socket,
      JSON.stringify({ type: "relay.complete", requestId: "req-1" }),
    );
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(() =>
      manager.sendRelayRequest({
        nodeId: "node-2",
        handle: "llama",
        requestId: "req-2",
        family: "chat.completions",
        method: "POST",
        path: "/v1/chat/completions",
        headers: {},
        timeoutMs: 60_000,
      }),
    ).toThrow("disconnected");
  });

  it("keeps a handle served when the lifecycle finds its record stale (T6, DCR-P4)", async () => {
    const socket = await connect();
    // The lifecycle reports the stopped record as about an earlier run (or from before this
    // run's launch): what the session served for that handle stays as it was.
    const stale: string[] = [];
    const handler = vi.fn(async () => ({ ok: true as const, stale: [...stale] }));
    manager.setNodeFrameHandlers({ runtimeInventory: handler });
    const record = {
      instanceId: "inst-1",
      launchVersionId: "ver-1",
      launchHash: "b".repeat(64),
      rank: 0,
      intentHash: "c".repeat(64),
      phase: "ready",
      unitName: "wsmp-i-0123456789ab-r0",
      port: 8000,
      handle: "i-0123456789ab",
      models: ["m"],
      stepId: "current-readiness",
    };
    const frame = (snapshotId: string, instances: unknown[]) =>
      JSON.stringify({
        type: "runtime.inventory",
        snapshotId,
        chunkIndex: 0,
        final: true,
        alwaysOn: [],
        instances,
      });
    await manager.handleTextFrame(socket, frame("a".repeat(32), [record]));
    expect(manager.getLiveNodeState("node-1")?.servedHandles).toContain(record.handle);
    stale.push(record.handle);
    await manager.handleTextFrame(
      socket,
      frame("d".repeat(32), [{ ...record, phase: "stopped", stepId: "old-leading-stop" }]),
    );
    expect(handler).toHaveBeenCalledTimes(2);
    expect(manager.getLiveNodeState("node-1")?.servedHandles).toContain(record.handle);
    // A stale ready record does not start serving a handle that was not served.
    stale.push("i-ffffffffffff");
    await manager.handleTextFrame(
      socket,
      frame("e".repeat(32), [
        { ...record, phase: "stopped", stepId: "old-leading-stop" },
        { ...record, handle: "i-ffffffffffff", unitName: "wsmp-i-ffffffffffff-r0" },
      ]),
    );
    expect(manager.getLiveNodeState("node-1")?.servedHandles).toContain(record.handle);
    expect(manager.getLiveNodeState("node-1")?.servedHandles).not.toContain("i-ffffffffffff");
    // Control: the same stopped record, not stale, withdraws the handle.
    stale.length = 0;
    await manager.handleTextFrame(
      socket,
      frame("f".repeat(32), [{ ...record, phase: "stopped", stepId: "current-stop" }]),
    );
    expect(manager.getLiveNodeState("node-1")?.servedHandles).not.toContain(record.handle);
  });

  it("applies one node's inventory snapshots one at a time, in the order they completed", async () => {
    // A completes first and is still being applied (its handler awaits) when B completes: B's
    // handler runs only once A's finished, so what B reports is decided last (an older snapshot
    // never removes or overwrites what a newer one restored).
    const socket = await connect();
    const aResume = Promise.withResolvers<void>();
    const aEntered = Promise.withResolvers<void>();
    const order: string[] = [];
    manager.setNodeFrameHandlers({
      runtimeInventory: async (_ref, snapshot) => {
        const name = snapshot.snapshotId.slice(0, 1);
        order.push(`${name} start`);
        if (name === "a") {
          aEntered.resolve();
          await aResume.promise;
        }
        order.push(`${name} end`);
        return { ok: true as const, stale: [] };
      },
    });
    const handle = "i-0123456789ab";
    const frame = (snapshotId: string, phase: string) =>
      JSON.stringify({
        type: "runtime.inventory",
        snapshotId,
        chunkIndex: 0,
        final: true,
        alwaysOn: [],
        instances: [
          {
            instanceId: "inst-1",
            launchVersionId: "ver-1",
            launchHash: "b".repeat(64),
            rank: 0,
            intentHash: "c".repeat(64),
            phase,
            unitName: "wsmp-i-0123456789ab-r0",
            port: 8000,
            handle,
            models: ["m"],
            stepId: `${phase}-step`,
          },
        ],
      });
    const older = manager.handleTextFrame(socket, frame("a".repeat(32), "stopped"));
    await aEntered.promise;
    const newer = manager.handleTextFrame(socket, frame("d".repeat(32), "ready"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(["a start"]);
    aResume.resolve();
    await Promise.all([older, newer]);
    expect(order).toEqual(["a start", "a end", "d start", "d end"]);
    // The newest report is what the session serves.
    expect(manager.getLiveNodeState("node-1")?.servedHandles).toContain(handle);
  });

  it("a refused inventory keeps what was served", async () => {
    const socket = await connect();
    manager.setNodeFrameHandlers({
      runtimeInventory: async (_ref, snapshot) =>
        snapshot.snapshotId === "d".repeat(32)
          ? { ok: false as const, message: "could not classify" }
          : { ok: true as const, stale: [] },
    });
    const handle = "i-0123456789ab";
    const frame = (snapshotId: string, phase: string) =>
      JSON.stringify({
        type: "runtime.inventory",
        snapshotId,
        chunkIndex: 0,
        final: true,
        alwaysOn: [],
        instances: [
          {
            instanceId: "inst-1",
            launchVersionId: "ver-1",
            launchHash: "b".repeat(64),
            rank: 0,
            intentHash: "c".repeat(64),
            phase,
            unitName: "wsmp-i-0123456789ab-r0",
            port: 8000,
            handle,
            models: ["m"],
            stepId: "readiness",
          },
        ],
      });
    await manager.handleTextFrame(socket, frame("e".repeat(32), "ready"));
    expect(manager.getLiveNodeState("node-1")?.servedHandles).toContain(handle);
    await manager.handleTextFrame(socket, frame("d".repeat(32), "stopped"));
    expect(manager.getLiveNodeState("node-1")?.servedHandles).toContain(handle);
    expect(socket.last("runtime.inventory.error")).toMatchObject({ snapshotId: "d".repeat(32) });
  });

  it("assembles chunked inventory, hands it to its handler and acknowledges it", async () => {
    const socket = await connect();
    const runtimeInventory = vi.fn(async () => ({ ok: true as const }));
    manager.setNodeFrameHandlers({ runtimeInventory });
    const snapshotId = "a".repeat(32);
    const chunk = (chunkIndex: number, final: boolean) =>
      JSON.stringify({
        type: "runtime.inventory",
        snapshotId,
        chunkIndex,
        final,
        alwaysOn: [],
        instances:
          chunkIndex === 0
            ? []
            : [
                {
                  instanceId: "inst-1",
                  launchVersionId: "ver-1",
                  launchHash: "b".repeat(64),
                  rank: 0,
                  intentHash: "c".repeat(64),
                  stepId: "current-readiness",
                  phase: "ready",
                  unitName: "wsmp-i-0123456789ab-r0",
                  port: 8000,
                  handle: "i-0123456789ab",
                  models: ["m"],
                },
              ],
      });
    await manager.handleTextFrame(socket, chunk(0, false));
    expect(socket.last("runtime.inventory.ok")).toBeUndefined();
    await manager.handleTextFrame(socket, chunk(1, true));
    expect(runtimeInventory).toHaveBeenCalledTimes(1);
    expect(socket.last("runtime.inventory.ok")).toEqual({
      type: "runtime.inventory.ok",
      snapshotId,
    });
    expect(manager.getLiveNodeState("node-1")?.servedHandles).toEqual(["i-0123456789ab"]);

    await manager.handleTextFrame(socket, chunk(1, true));
    expect(socket.last("runtime.inventory.error")).toMatchObject({ snapshotId });
  });

  it("routes lane frames to their handler and sends lane frames to the live node", async () => {
    const socket = await connect();
    const secretResult = vi.fn();
    manager.setNodeFrameHandlers({ "secret.result": secretResult });
    await manager.handleTextFrame(
      socket,
      JSON.stringify({ type: "secret.result", id: "s1", name: "WSMP_SECRET_X", status: "deleted" }),
    );
    expect(secretResult).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: "node-1", userId: "user-1" }),
      expect.objectContaining({ id: "s1" }),
    );
    expect(manager.sendToNode("node-1", { type: "runtime.detect", id: "d1" })).toBe(true);
    expect(socket.last("runtime.detect")).toEqual({ type: "runtime.detect", id: "d1" });
    expect(manager.sendToNode("node-2", { type: "runtime.detect", id: "d1" })).toBe(false);
  });

  it("routes self-update progress to its handler, and drops one it cannot read", async () => {
    const socket = await connect();
    const progress = vi.fn();
    manager.setNodeFrameHandlers({ "agent.update.progress": progress });
    const frame = {
      type: "agent.update.progress",
      updateId: "AAAAAAAAAAAAAAAAAAAAAA",
      phase: "downloading",
    };
    await manager.handleTextFrame(socket, JSON.stringify(frame));
    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: "node-1", userId: "user-1" }),
      frame,
    );
    // A malformed report (an unknown reason from a newer CLI) costs the node nothing.
    await manager.handleTextFrame(
      socket,
      JSON.stringify({ ...frame, phase: "failed", reason: "brand_new_reason" }),
    );
    expect(progress).toHaveBeenCalledTimes(1);
    expect(manager.getOnlineNodeIds()).toEqual(["node-1"]);
    expect(socket.last("protocol.error")).toBeUndefined();
  });

  it("pins lane sends to the live session and its Full control", async () => {
    await connect();
    const session = manager.nodeSession("node-1");
    expect(session).toEqual({
      relayAccess: "full",
      userId: "user-1",
      connectionGeneration: generation,
      trust: "full",
      operatorTerminals: false,
      browserTerminals: true,
      terminalShells: [],
      selfUpdate: SELF_UPDATE,
    });
    const frame = { type: "runtime.detect" as const, id: "d2" };
    expect(manager.sendToNode("node-1", frame, { connectionGeneration: generation + 1 })).toBe(
      false,
    );
    expect(
      manager.sendToNode("node-1", frame, {
        connectionGeneration: generation,
        requireFullTrust: true,
      }),
    ).toBe(true);
    void manager.requestTrustLower("node-1");
    expect(manager.sendToNode("node-1", frame, { requireFullTrust: true })).toBe(false);
    expect(manager.nodeSession("node-1")?.trust).toBe("relay");
  });

  it("never delivers a stop, status or health job of a run older than a start it sent", async () => {
    const socket = await connect();
    const job = (
      phase: "start" | "stop" | "status" | "health" | "readiness",
      generation: number,
    ) => ({
      type: "runtime.job" as const,
      stepId: `step-${phase}-${generation}`,
      instanceId: "inst-1",
      runtimeId: "rt-1",
      launchVersionId: "v-1",
      launchHash: "b".repeat(64),
      generation,
      rank: 0,
      nnodes: 1,
      phase,
      handle: "i-abcdefabcdef",
      unitName: "wsmp-i-abcdefabcdef-r0",
      placeholders: { port: 30_000 },
      timeoutMs: 60_000,
      ownerEpoch: "e1:1",
      intentHash: "a".repeat(64),
    });
    // Run 1 starts; its health and stop go out while it is the latest started run.
    expect(manager.sendToNode("node-1", job("start", 1))).toBe(true);
    expect(manager.sendToNode("node-1", job("health", 1))).toBe(true);
    // Run 2's leading stop (same run number) and start go out.
    expect(manager.sendToNode("node-1", job("stop", 2))).toBe(true);
    expect(manager.sendToNode("node-1", job("start", 2))).toBe(true);
    const sent = socket.json().filter((frame) => frame.type === "runtime.job").length;
    // A stop, status probe or health probe of run 1 claimed before run 2 began is not sent now.
    for (const phase of ["stop", "status", "health"] as const)
      expect(manager.sendToNode("node-1", job(phase, 1))).toBe(false);
    expect(socket.json().filter((frame) => frame.type === "runtime.job")).toHaveLength(sent);
    // Run 2's own jobs, and another rank's or instance's, still go.
    expect(manager.sendToNode("node-1", job("stop", 2))).toBe(true);
    expect(
      manager.sendToNode("node-1", {
        ...job("stop", 1),
        rank: 1,
        unitName: "wsmp-i-abcdefabcdef-r1",
        nnodes: 2,
        fabricId: "fab_1",
        placeholders: { port: 30_000, head_addr: "10.0.0.1" },
      }),
    ).toBe(true);
    expect(manager.sendToNode("node-1", { ...job("stop", 1), instanceId: "inst-2" })).toBe(true);
    // A new session (reconnect) starts fresh: the lifecycle's run gate covers it.
    await connect();
    expect(manager.sendToNode("node-1", job("stop", 1))).toBe(true);
  });

  it("never delivers a start-phase job after its run's ending stop, or after a later run's start", async () => {
    await connect();
    const job = (phase: "prepare" | "start" | "readiness" | "stop", generation: number) => ({
      type: "runtime.job" as const,
      stepId: `step-${phase}-${generation}`,
      instanceId: "inst-1",
      runtimeId: "rt-1",
      launchVersionId: "v-1",
      launchHash: "b".repeat(64),
      generation,
      rank: 0,
      nnodes: 1,
      phase,
      handle: "i-abcdefabcdef",
      unitName: "wsmp-i-abcdefabcdef-r0",
      placeholders: { port: 30_000 },
      timeoutMs: 60_000,
      ownerEpoch: "e1:1",
      intentHash: "a".repeat(64),
    });
    // Run 2's leading stop ends run 1 but not run 2: a start of run 1 delayed past it is not
    // delivered (its proof may let run 2 release the claim before run 2 launches), run 2's goes.
    expect(manager.sendToNode("node-1", job("stop", 2), { stopsStartsThrough: 1 })).toBe(true);
    expect(manager.sendToNode("node-1", job("start", 1))).toBe(false);
    expect(manager.sendToNode("node-1", job("prepare", 2))).toBe(true);
    // Run 2's gang stop ends it: a start (or readiness) of run 2 claimed before, delayed past
    // the stop, is not delivered (the stop's proof may already have released the claim).
    expect(manager.sendToNode("node-1", job("stop", 2), { stopsStartsThrough: 2 })).toBe(true);
    for (const phase of ["prepare", "start", "readiness"] as const)
      expect(manager.sendToNode("node-1", job(phase, 2))).toBe(false);
    // Nor of an earlier run.
    expect(manager.sendToNode("node-1", job("start", 1))).toBe(false);
    // The next run starts.
    expect(manager.sendToNode("node-1", job("start", 3))).toBe(true);
    // A fence without a send (before an inventory record may release the claim) ends runs the
    // same way: run 3's starts claimed earlier are not delivered after it, run 4's are.
    manager.fenceRunStarts("node-1", "inst-1", 0, 3);
    expect(manager.sendToNode("node-1", job("readiness", 3))).toBe(false);
    expect(manager.sendToNode("node-1", job("start", 4))).toBe(true);
    // A start of an older run after a later run's start is not delivered either.
    expect(manager.sendToNode("node-1", { ...job("start", 2), instanceId: "inst-2" })).toBe(true);
    expect(manager.sendToNode("node-1", { ...job("start", 3), instanceId: "inst-2" })).toBe(true);
    expect(manager.sendToNode("node-1", { ...job("readiness", 2), instanceId: "inst-2" })).toBe(
      false,
    );
  });

  it("sends nothing pinned to another owner, and logs the class only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const socket = await connect();
      const frame = { type: "runtime.detect" as const, id: "d3" };
      expect(manager.sendToNode("node-1", frame, { userId: "user-2" })).toBe(false);
      expect(
        manager.sendToNode("node-1", frame, { userId: "user-2", ownerCheck: "runtime_step" }),
      ).toBe(false);
      expect(socket.last("runtime.detect")).toBeUndefined();
      expect(warn.mock.calls).toEqual([
        ["[relay] refused a send to a node of another owner", "frame"],
        ["[relay] refused a send to a node of another owner", "runtime_step"],
      ]);
      // A guard naming no owner (a slip upstream) is refused too, not skipped.
      expect(manager.sendToNode("node-1", frame, { userId: undefined })).toBe(false);
      expect(socket.last("runtime.detect")).toBeUndefined();
      // The owner's own frame goes out.
      expect(manager.sendToNode("node-1", frame, { userId: "user-1" })).toBe(true);
      expect(socket.last("runtime.detect")).toEqual(frame);
    } finally {
      warn.mockRestore();
    }
  });

  it("sends a file op only to the owner's live Full session and routes its answer back", async () => {
    const socket = await connect();
    const opId = Buffer.alloc(16, 7).toString("base64url");
    const tracked = (userId: string) => ({
      opId,
      nodeId: "node-1",
      userId,
      op: "read" as const,
      markResult: vi.fn(),
      markData: vi.fn(),
      markRejected: vi.fn(),
      markMalformed: vi.fn(),
      markLost: vi.fn(),
    });
    const frame = {
      type: "file.op" as const,
      opId,
      op: "read" as const,
      args: { path: "/home/me/a.txt" },
    };
    // Another owner's op never reaches this node's session.
    const foreign = tracked("user-2");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(manager.dispatchFileOp(foreign, frame)).toBe(false);
    warn.mockRestore();
    expect(socket.last("file.op")).toBeUndefined();

    const own = tracked("user-1");
    expect(manager.dispatchFileOp(own, frame)).toBe(true);
    expect(socket.last("file.op")).toEqual(frame);
    await manager.handleTextFrame(
      socket,
      JSON.stringify({ type: "file.rejected", opId, reason: "path_denied" }),
    );
    expect(own.markRejected).toHaveBeenCalledWith("path_denied", undefined);
    expect(foreign.markRejected).not.toHaveBeenCalled();

    // At Relay only nothing is sent.
    manager.forgetFileOp("node-1", opId);
    void manager.requestTrustLower("node-1");
    expect(manager.dispatchFileOp(tracked("user-1"), frame)).toBe(false);
  });

  it("sends no lane frame before hello.ok", async () => {
    let during: { session: unknown; sent: boolean } | null = null;
    manager.setNodeFrameHandlers({
      definitionSync: async () => {
        during = {
          session: manager.nodeSession("node-1"),
          sent: manager.sendToNode("node-1", { type: "runtime.detect", id: "early" }),
        };
        return "none";
      },
    });
    const socket = await connect();
    expect(during).toEqual({ session: null, sent: false });
    expect(socket.last("hello.ok")).toBeDefined();
    expect(manager.nodeSession("node-1")).not.toBeNull();
  });

  it("after a proof may release a run, no start of it or an earlier run is delivered", async () => {
    // Every release of a rank's claim rests on a node's answer to something sent first (a gang
    // stop or a status probe of the run, a leading stop for the runs before it) or on a fence
    // set before an inventory record releases it. Under any interleaving of start sends (claimed
    // earlier, delayed), those sends and fences, and releases, a start of a run a release
    // covers never goes out after it. The sends' guards are the dispatch's own rule.
    await connect();
    const violations: string[] = [];
    for (let seed = 1; seed <= 400; seed++) {
      let state = seed;
      const rand = (n: number) => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
        // The high bits: an LCG's low bits cycle with a short period.
        return (state >>> 16) % n;
      };
      const instanceId = `inst-${seed}`;
      const frame = (phase: string, generation: number) => ({
        type: "runtime.job" as const,
        stepId: `s-${seed}-${phase}-${generation}-${rand(1_000)}`,
        instanceId,
        runtimeId: "rt-1",
        launchVersionId: "v-1",
        launchHash: "b".repeat(64),
        generation,
        rank: 0,
        nnodes: 1,
        phase,
        handle: "i-abcdefabcdef",
        unitName: "wsmp-i-abcdefabcdef-r0",
        placeholders: { port: 30_000 },
        timeoutMs: 60_000,
        ownerEpoch: "e1:1",
        intentHash: "a".repeat(64),
      });
      // The highest run a sent stop or probe, or a fence, may prove stopped; the highest run a
      // release covered.
      let provable = 0;
      let released = 0;
      const trace: string[] = [];
      for (let step = 0; step < 24; step++) {
        const generation = 1 + rand(4);
        const op = rand(6);
        if (op <= 1) {
          const phase = ["prepare", "start", "after_join", "readiness"][rand(4)] as string;
          const sent = manager.sendToNode(
            "node-1",
            frame(phase, generation) as Parameters<typeof manager.sendToNode>[1],
          );
          trace.push(`${phase}(${generation})=${sent}`);
          if (sent && generation <= released)
            violations.push(`seed ${seed}: ${trace.join(" ")} after a release through ${released}`);
        } else if (op === 2 || op === 3) {
          const phase = op === 2 ? "stop" : "status";
          const leading = phase === "stop" && rand(2) === 0;
          const through = startsEndedBy({ phase, generation }, leading);
          const sent = manager.sendToNode(
            "node-1",
            frame(phase, generation) as Parameters<typeof manager.sendToNode>[1],
            through === undefined ? {} : { stopsStartsThrough: through },
          );
          trace.push(`${leading ? "leading-" : ""}${phase}(${generation})=${sent}`);
          // What its answer may prove (claim-release, the lifecycle's leading stop): a gang stop
          // or a probe its run, a leading stop the runs before it. Not read from its guard.
          if (sent) provable = Math.max(provable, leading ? generation - 1 : generation);
        } else if (op === 4) {
          manager.fenceRunStarts("node-1", instanceId, 0, generation);
          trace.push(`fence(${generation})`);
          provable = Math.max(provable, generation);
        } else if (provable > released) {
          released = provable;
          trace.push(`release(${released})`);
        }
      }
    }
    expect(violations.slice(0, 3)).toEqual([]);
  });

  it("a trust read from before a lowering never raises trust after it", async () => {
    const socket = await connect({ trust: "relay" });
    // The node raises itself to Full; the sync after its write reads the row, but the answer
    // is held until a person has lowered trust meanwhile.
    let release: () => void = () => undefined;
    const read = stored.findUnique;
    let held = false;
    db.node.findUnique.mockImplementation(async (args: Parameters<typeof read>[0]) => {
      const row = await read(args);
      if (held || row.trust !== "FULL") return row;
      held = true;
      await new Promise<void>((resolve) => (release = resolve));
      return row; // as read: Full, no lowering
    });
    const raised = manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "node.state",
        trust: { value: "full", frozen: false },
        features: STATE_FEATURES,
      }),
    );
    while (!held) await new Promise((resolve) => setImmediate(resolve));
    lowerTrust();
    release();
    await raised;
    // As that sync applies its read (before the next one reads again): still Relay.
    expect(manager.getLiveNodeState("node-1")?.trust).toBe("relay");
    await new Promise((resolve) => setImmediate(resolve));
    expect(manager.getLiveNodeState("node-1")?.trust).toBe("relay");
  });

  it("trust follows what is stored under any ordering of reports and lowerings", async () => {
    // Seeded: every database read and write of the trust path answers after a random number of
    // scheduler ticks, and reports and lowerings start at random ticks, overlapping.
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    for (let seed = 1; seed <= 60; seed++) {
      let state = seed;
      const rand = (n: number) => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
        // The high bits: an LCG's low bits cycle with a short period.
        return (state >>> 16) % n;
      };
      const socket = await connect();
      const violations: string[] = [];
      const check = (when: string) => {
        const row = stored.rows.get("node-1");
        const live = manager.getLiveNodeState("node-1");
        if (row?.trustLowerRequestedAt && live?.trust === "full")
          violations.push(`seed ${seed} ${when}: Full while a lowering is pending`);
      };
      const slow =
        <A extends unknown[], R>(op: (...args: A) => Promise<R>) =>
        async (...args: A) => {
          for (let i = rand(4); i > 0; i--) await tick();
          check("before a database op");
          const out = await op(...args);
          for (let i = rand(4); i > 0; i--) await tick();
          check("after a database op");
          return out;
        };
      db.node.findUnique.mockImplementation(slow(stored.findUnique));
      db.node.updateMany.mockImplementation(slow(stored.updateMany));
      // Checked on every scheduler tick, not only around database operations.
      let watching = true;
      const watcher = (async () => {
        while (watching) {
          check("on a tick");
          await tick();
        }
      })();
      const events: Array<Promise<unknown>> = [];
      let reported: "full" | "relay" = "full";
      for (let step = 0; step < 6; step++) {
        for (let i = rand(3); i > 0; i--) await tick();
        if (rand(3) === 0) {
          lowerTrust(new Date(Date.UTC(2026, 9, 1, 0, 0, seed * 10 + step)));
          check("after a lowering");
        } else {
          const value = rand(2) === 0 ? "full" : "relay";
          reported = value;
          events.push(
            manager.handleTextFrame(
              socket,
              JSON.stringify({
                type: "node.state",
                trust: { value, frozen: value === "relay" },
                features: STATE_FEATURES,
              }),
            ),
          );
        }
      }
      await Promise.all(events);
      for (let i = 0; i < 20; i++) await tick();
      watching = false;
      await watcher;
      check("settled");
      // Converged: what is stored and last reported.
      const row = stored.rows.get("node-1");
      const full =
        row?.trust === "FULL" && reported === "full" && row?.trustLowerRequestedAt === null;
      expect(manager.getLiveNodeState("node-1")?.trust, `seed ${seed}`).toBe(
        full ? "full" : "relay",
      );
      // A lowering still pending for a node that reports Full was sent to it.
      if (row?.trustLowerRequestedAt && reported === "full")
        expect(socket.last("trust.lower"), `seed ${seed}`).toMatchObject({
          requestedAt: (row.trustLowerRequestedAt as Date).toISOString(),
        });
      expect(violations).toEqual([]);
      manager.dispose();
      manager = new RelaySessionManager();
      stored = storedNodes("user-1");
      db.node.findUnique.mockImplementation(stored.findUnique);
      db.node.update.mockClear();
      db.node.updateMany.mockImplementation(stored.updateMany);
    }
  });

  it("tells the handlers when the node raises itself back to Full control", async () => {
    const socket = await connect({ trust: "relay" });
    const trustRaised = vi.fn();
    manager.setNodeFrameHandlers({ trustRaised });
    const state = (value: "full" | "relay") =>
      manager.handleTextFrame(
        socket,
        JSON.stringify({
          type: "node.state",
          trust: { value, frozen: value === "relay" },
          features: STATE_FEATURES,
        }),
      );
    db.$queryRaw.mockClear();
    await state("full");
    expect(trustRaised).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "node-1" }));
    expect(manager.getLiveNodeState("node-1")?.trust).toBe("full");
    // The change waited for the owner's fence (admission and agent authorization read trust
    // under it).
    expect(JSON.stringify(db.$queryRaw.mock.calls)).toContain("owner:user-1");
    // Unchanged trust takes no fence, and raises nothing again.
    trustRaised.mockClear();
    db.$queryRaw.mockClear();
    await state("full");
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(trustRaised).not.toHaveBeenCalled();
    // A person's lowering still pending (the node has not applied it) keeps the node Relay:
    // the node reporting Full raises nothing.
    lowerTrust();
    await state("full");
    expect(trustRaised).not.toHaveBeenCalled();
    expect(manager.getLiveNodeState("node-1")?.trust).toBe("relay");
  });

  it("sends one lowering once, however many syncs follow it", async () => {
    const socket = await connect();
    await lowerTrust();
    await manager.handleTextFrame(socket, heartbeat());
    await manager.handleTextFrame(socket, heartbeat());
    await new Promise((resolve) => setImmediate(resolve));
    expect(socket.json().filter((frame) => frame.type === "trust.lower")).toHaveLength(1);
  });

  it("a lowering whose send failed is sent again at the next heartbeat", async () => {
    const socket = await connect();
    const send = socket.send.bind(socket);
    let failNext = true;
    socket.send = (data) => {
      if (failNext && typeof data === "string" && data.includes('"trust.lower"')) {
        failNext = false;
        throw new Error("write failed");
      }
      send(data);
    };
    await lowerTrust();
    expect(socket.last("trust.lower")).toBeUndefined();
    await manager.handleTextFrame(socket, heartbeat());
    await new Promise((resolve) => setImmediate(resolve));
    expect(socket.json().filter((frame) => frame.type === "trust.lower")).toHaveLength(1);
  });

  it("a lowering another server process stored reaches the session at the next heartbeat", async () => {
    const socket = await connect();
    expect(manager.getLiveNodeState("node-1")?.trust).toBe("full");
    const row = stored.rows.get("node-1");
    if (!row) throw new Error("no stored node");
    // Written as the API writes it, without telling this manager.
    stored.rows.set("node-1", { ...row, trustLowerRequestedAt: new Date() });
    await manager.handleTextFrame(socket, heartbeat());
    await new Promise((resolve) => setImmediate(resolve));
    expect(manager.getLiveNodeState("node-1")?.trust).toBe("relay");
    expect(socket.last("trust.lower")).toMatchObject({ type: "trust.lower" });
  });

  it("an unchanged report written after a trust change committed takes the owner's fence", async () => {
    const socket = await connect({ trust: "relay" });
    db.node.findUnique.mockResolvedValue({
      userId: "user-1",
      trust: "RELAY",
      trustLowerRequestedAt: null,
      connectionGeneration: generation,
    });
    // Read RELAY, but by the write the columns changed: the conditional write matches nothing.
    db.node.updateMany.mockResolvedValueOnce({ count: 0 });
    db.$queryRaw.mockClear();
    await manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "node.state",
        trust: { value: "relay", frozen: true },
        features: STATE_FEATURES,
      }),
    );
    // The first write was conditional on the columns as read.
    expect(db.node.updateMany.mock.calls.at(-2)?.[0]).toMatchObject({
      where: { trust: "RELAY", trustLowerRequestedAt: null },
    });
    expect(JSON.stringify(db.$queryRaw.mock.calls)).toContain("owner:user-1");
  });

  it("a person's lowering during a node.state write is never undone by it", async () => {
    const socket = await connect({ trust: "relay" });
    const trustRaised = vi.fn();
    manager.setNodeFrameHandlers({ trustRaised });
    let release: (value: unknown) => void = () => undefined;
    db.node.findUnique.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              userId: "user-1",
              trust: "RELAY",
              trustLowerRequestedAt: null,
              connectionGeneration: generation,
            });
        }),
    );
    db.node.findUnique.mockResolvedValue({
      userId: "user-1",
      trust: "RELAY",
      trustLowerRequestedAt: null,
      connectionGeneration: generation,
    });
    const pending = manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "node.state",
        trust: { value: "full", frozen: false },
        features: STATE_FEATURES,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    void manager.requestTrustLower("node-1");
    release(undefined);
    await pending;
    expect(manager.nodeSession("node-1")?.trust).toBe("relay");
    expect(trustRaised).not.toHaveBeenCalled();
  });

  it("reports browser terminals off while the node.state that says so is still being written", async () => {
    const socket = await connect();
    expect(manager.nodeSession("node-1")?.browserTerminals).toBe(true);
    let release: () => void = () => undefined;
    db.node.findUnique.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              userId: "user-1",
              trust: "FULL",
              trustLowerRequestedAt: null,
              connectionGeneration: generation,
            });
        }),
    );
    const pending = manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "node.state",
        trust: { value: "full", frozen: false },
        features: {
          ...STATE_FEATURES,
          terminals: { ...STATE_FEATURES.terminals, supported: false },
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(manager.nodeSession("node-1")?.browserTerminals).toBe(false);
    release();
    await pending;
    expect(manager.nodeSession("node-1")?.browserTerminals ?? false).toBe(false);
  });

  it("drops runtime.load for a handle that names no instance on the node", async () => {
    const socket = await connect();
    const load = JSON.stringify({
      type: "runtime.load",
      handle: "llama",
      running: 1,
      waiting: 0,
      counterEpoch: 0,
      source: "builtin",
      ts: new Date().toISOString(),
    });
    await manager.handleTextFrame(socket, load);
    expect(observeRuntimeLoadRollup).not.toHaveBeenCalled();
    db.runtimeInstance.findFirst.mockResolvedValue({
      id: "inst-2",
      runtimeId: "rt-1",
      versionId: "v-1",
    });
    // The miss is cached briefly; a fresh manager reads again.
    manager.dispose();
    manager = new RelaySessionManager();
    const second = await connect();
    await manager.handleTextFrame(second, load);
    expect(observeRuntimeLoadRollup).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: "inst-2", nodeId: "node-1", running: 1, full: false }),
    );
    expect(manager.getLiveNodeTelemetry(["node-1"]).get("node-1")?.runtimeLoad).toEqual([
      expect.objectContaining({ endpointSlug: "llama", instanceId: "inst-2" }),
    ]);
  });

  it("answers an instance's live load from its readings, and nothing for unknown or stale ones", async () => {
    db.runtimeInstance.findFirst.mockResolvedValue({
      id: "inst-5",
      runtimeId: "rt-1",
      versionId: "v-1",
      engineSlots: null,
      loadSignals: [],
      Version: { engine: "VLLM", kvFullThreshold: null },
    });
    const socket = await connect();
    await manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "runtime.load",
        handle: "vllm",
        running: 3,
        waiting: 2,
        kvUsage: 0.5,
        counterEpoch: 0,
        source: "builtin",
        ts: new Date().toISOString(),
      }),
    );
    const live = manager.getInstanceLiveLoad(["inst-5", "inst-other"]);
    expect([...live.keys()]).toEqual(["inst-5"]);
    expect(live.get("inst-5")).toMatchObject({ running: 3, waiting: 2, kvUsage: 0.5 });
    // Past the staleness window the reading no longer counts.
    expect(manager.getInstanceLiveLoad(["inst-5"], Date.now() + 60_000).size).toBe(0);
  });

  it("marks a runtime.load sample FULL for the history as the live verdict judges its engine", async () => {
    db.runtimeInstance.findFirst.mockResolvedValue({
      id: "inst-3",
      runtimeId: "rt-1",
      versionId: "v-1",
      engineSlots: null,
      loadSignals: [],
      Version: { engine: "VLLM", kvFullThreshold: null },
    });
    const socket = await connect();
    await manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "runtime.load",
        handle: "vllm",
        running: 4,
        waiting: 0,
        kvUsage: 0.97,
        counterEpoch: 0,
        source: "builtin",
        ts: new Date().toISOString(),
      }),
    );
    expect(observeRuntimeLoadRollup).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: "inst-3", full: true }),
    );
    // llama.cpp: KV is not its signal; busy slots are.
    db.runtimeInstance.findFirst.mockResolvedValue({
      id: "inst-4",
      runtimeId: "rt-2",
      versionId: "v-2",
      engineSlots: 4,
      loadSignals: [],
      Version: { engine: "LLAMA_CPP", kvFullThreshold: null },
    });
    const frame = (handle: string, slotsBusy: number) =>
      JSON.stringify({
        type: "runtime.load",
        handle,
        running: 4,
        waiting: 0,
        kvUsage: 0.99,
        slotsBusy,
        counterEpoch: 0,
        source: "builtin",
        ts: new Date().toISOString(),
      });
    await manager.handleTextFrame(socket, frame("llama-a", 2));
    expect(observeRuntimeLoadRollup).toHaveBeenLastCalledWith(
      expect.objectContaining({ instanceId: "inst-4", full: false }),
    );
    await manager.handleTextFrame(socket, frame("llama-b", 4));
    expect(observeRuntimeLoadRollup).toHaveBeenLastCalledWith(
      expect.objectContaining({ instanceId: "inst-4", full: true }),
    );
  });

  it("rolls up free VRAM and the node metric command values of node.metrics", async () => {
    const socket = await connect();
    await manager.handleTextFrame(
      socket,
      JSON.stringify({
        type: "node.metrics",
        ts: new Date().toISOString(),
        gpus: [
          { index: 0, vramUsedMiB: 1_000, vramTotalMiB: 24_000 },
          { index: 1, vramUsedMiB: 4_000, vramTotalMiB: 24_000 },
          { index: 2, vramUsedMiB: null, vramTotalMiB: 24_000 },
        ],
        custom: [
          { name: "gpu_power", labels: { gpu: "0" }, value: 210, ts: new Date().toISOString() },
        ],
      }),
    );
    expect(observeNodeMetricsRollup).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node-1",
        acceleratorFreeMiB: 43_000,
        custom: [expect.objectContaining({ name: "gpu_power", value: 210 })],
      }),
    );
  });

  it("persists the disconnect fenced by the session's generation", async () => {
    const socket = await connect();
    await manager.removeSession(socket as never);
    expect(manager.getOnlineNodeIds()).toEqual([]);
    expect(routing.disconnectNodeAtGeneration).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node-1",
        generation,
        failureClass: "WEBSOCKET_DISCONNECTED",
      }),
    );
  });

  it("runs the disconnect hook even when the socket-close write rejects", async () => {
    const disconnected = vi.fn();
    manager.setNodeFrameHandlers({ nodeDisconnected: disconnected });
    const socket = await connect();
    const failure = new Error("disconnect unavailable");
    routing.disconnectNodeAtGeneration.mockRejectedValueOnce(failure);
    await expect(manager.removeSession(socket)).rejects.toBe(failure);
    expect(disconnected).toHaveBeenCalledWith(
      expect.objectContaining({ connectionGeneration: generation }),
    );
    expect(manager.getOnlineNodeIds()).toEqual([]);
  });

  it("detaches every stale session before independently settling failed disconnect writes", async () => {
    const disconnected = vi.fn();
    manager.setNodeFrameHandlers({ nodeDisconnected: disconnected });
    const first = await connect();
    const second = new FakeSocket();
    db.nodeCredential.findUnique.mockResolvedValue(
      credentialRow({
        Node: { ...credentialRow().Node, id: "node-2" },
      }),
    );
    expect(
      manager.acceptAuthenticatedSocket({
        socket: second,
        identity: { ...identity, credentialId: "cred-2", nodeId: "node-2" },
      }),
    ).toBe(true);
    await manager.handleTextFrame(second, hello(second));
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    routing.disconnectNodeAtGeneration.mockImplementationOnce(async () => {
      await blocked;
      throw new Error("disconnect unavailable");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const sweep = manager.checkStaleSessions(new Date(Date.now() + 120_000));
      expect(first.closes).toEqual([{ code: 1001, reason: "stale" }]);
      expect(second.closes).toEqual([{ code: 1001, reason: "stale" }]);
      expect(manager.getOnlineNodeIds()).toEqual([]);
      expect(routing.disconnectNodeAtGeneration).toHaveBeenCalledTimes(2);
      release();
      await expect(sweep).resolves.toBeUndefined();
      expect(disconnected.mock.calls.map(([node]) => node.nodeId).sort()).toEqual([
        "node-1",
        "node-2",
      ]);
      expect(error).toHaveBeenCalledWith("[relay] stale session disconnect failed", "Error");
    } finally {
      release();
      error.mockRestore();
    }
  });

  it("retires an older owner after a detached hello commits a newer generation", async () => {
    const disconnected = vi.fn();
    manager.setNodeFrameHandlers({ nodeDisconnected: disconnected });
    const owner = await connect();
    const oldGeneration = generation;
    let resume: () => void = () => undefined;
    db.$transaction.mockImplementationOnce(
      (callback: (tx: typeof db) => unknown) =>
        new Promise((resolve) => {
          resume = () => resolve(callback(db));
        }),
    );
    const socket = new FakeSocket();
    expect(manager.acceptAuthenticatedSocket({ socket, identity })).toBe(true);
    const registering = manager.handleTextFrame(socket, hello(socket));
    await new Promise((resolve) => setImmediate(resolve));
    await manager.removeSession(socket);
    resume();
    await registering;
    expect(generation).toBe(oldGeneration + 1);
    expect(owner.closes).toEqual([{ code: 1000, reason: "replaced" }]);
    expect(manager.getOnlineNodeIds()).toEqual([]);
    expect(routing.disconnectNodeAtGeneration).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node-1",
        generation: oldGeneration + 1,
      }),
    );
    expect(disconnected).toHaveBeenCalledWith(
      expect.objectContaining({ connectionGeneration: oldGeneration + 1 }),
    );
    const replacement = await connect();
    expect(replacement.last("hello.ok")).toBeDefined();
    expect(manager.nodeSession("node-1")?.connectionGeneration).toBe(oldGeneration + 2);
  });

  it("keeps a newer owner when an older detached hello finishes late", async () => {
    await connect();
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    db.node.update.mockImplementationOnce(async (args: Parameters<typeof stored.update>[0]) => {
      const written = await stored.update(args);
      generation = Number(written.connectionGeneration);
      await blocked;
      return written;
    });
    const socket = new FakeSocket();
    expect(manager.acceptAuthenticatedSocket({ socket, identity })).toBe(true);
    const registering = manager.handleTextFrame(socket, hello(socket));
    await new Promise((resolve) => setImmediate(resolve));
    await manager.removeSession(socket);
    const newer = await connect();
    const newerGeneration = generation;
    release();
    await registering;
    expect(newer.closes).toEqual([]);
    expect(manager.nodeSession("node-1")?.connectionGeneration).toBe(newerGeneration);
    expect(routing.disconnectNodeAtGeneration).not.toHaveBeenCalled();
  });

  it("fences a delayed node.info write against the replacement generation", async () => {
    const old = await connect();
    const oldGeneration = generation;
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    db.node.updateMany.mockImplementationOnce(
      async (args: Parameters<typeof stored.updateMany>[0]) => {
        await blocked;
        return stored.updateMany(args);
      },
    );
    const write = manager.handleTextFrame(
      old,
      JSON.stringify({ type: "node.info", memoryTotalMiB: 100 }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(db.node.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "node-1", connectionGeneration: oldGeneration },
        data: expect.objectContaining({ nodeInfo: { memoryTotalMiB: 100 } }),
      }),
    );
    const replacement = await connect();
    await manager.handleTextFrame(
      replacement,
      JSON.stringify({ type: "node.info", memoryTotalMiB: 200 }),
    );
    release();
    await write;
    expect(stored.rows.get("node-1")?.nodeInfo).toEqual({ memoryTotalMiB: 200 });
  });

  describe("node events for the browser (#255)", () => {
    let events: NodeEvent[];
    let unsubscribe: () => void;
    beforeEach(() => {
      events = [];
      unsubscribe = onNodeEvent((event) => events.push(event));
    });
    afterEach(() => unsubscribe());

    const connections = () => events.filter((event) => event.type === "node.connection");

    it("publishes ONLINE once per accepted hello, and nothing for the replaced session", async () => {
      await connect();
      expect(connections()).toEqual([
        {
          type: "node.connection",
          userId: "user-1",
          nodeId: "node-1",
          connection: "ONLINE",
          generation,
        },
      ]);
      const first = generation;
      const replaced = await connect();
      await new Promise((resolve) => setImmediate(resolve));
      expect(
        connections().map((event) => event.type === "node.connection" && event.connection),
      ).toEqual(["ONLINE", "ONLINE"]);
      expect(connections()[1]).toMatchObject({ generation });
      expect(generation).toBeGreaterThan(first);
      expect(manager.getOnlineNodeIds()).toEqual(["node-1"]);
      expect(replaced.closes).toEqual([]);
    });

    it("publishes OFFLINE after the fenced disconnect write", async () => {
      const socket = await connect();
      events.length = 0;
      let seenAtWrite: number | null = null;
      routing.disconnectNodeAtGeneration.mockImplementationOnce(async () => {
        seenAtWrite = events.length;
        return true;
      });
      await manager.removeSession(socket as never);
      expect(seenAtWrite).toBe(0);
      expect(events).toEqual([
        {
          type: "node.connection",
          userId: "user-1",
          nodeId: "node-1",
          connection: "OFFLINE",
          generation,
        },
      ]);
    });

    it("publishes OFFLINE even when the disconnect write fails", async () => {
      const socket = await connect();
      events.length = 0;
      routing.disconnectNodeAtGeneration.mockRejectedValueOnce(new Error("db down"));
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await manager.removeSession(socket as never).catch(() => undefined);
      error.mockRestore();
      expect(events).toMatchObject([{ type: "node.connection", connection: "OFFLINE" }]);
    });

    it("publishes OFFLINE when a revoked credential closes the session", async () => {
      await connect();
      events.length = 0;
      await manager.closeSessionsForRevokedCredentials({ ids: ["cred-1"] });
      expect(events).toMatchObject([{ type: "node.connection", connection: "OFFLINE" }]);
    });

    it("publishes node.trust when the node's report is written", async () => {
      const socket = await connect({ trust: "relay" });
      events.length = 0;
      await manager.handleTextFrame(
        socket,
        JSON.stringify({
          type: "node.state",
          trust: { value: "relay", frozen: true },
          features: STATE_FEATURES,
        }),
      );
      expect(events).toEqual([{ type: "node.trust", userId: "user-1", nodeId: "node-1" }]);
    });

    it("publishes node.trust when the node lowers itself from Full control", async () => {
      const socket = await connect();
      events.length = 0;
      await manager.handleTextFrame(
        socket,
        JSON.stringify({
          type: "node.state",
          trust: { value: "relay", frozen: true },
          features: STATE_FEATURES,
        }),
      );
      expect(manager.getLiveNodeState("node-1")?.trust).toBe("relay");
      // Its write and the effective trust change each say so; the browser coalesces them.
      expect(events.length).toBeGreaterThan(0);
      expect(events).toEqual(
        events.map(() => ({ type: "node.trust", userId: "user-1", nodeId: "node-1" })),
      );
    });
  });

  it("closes sessions of a revoked credential", async () => {
    const socket = await connect();
    await manager.closeSessionsForRevokedCredentials({ ids: ["cred-1"] });
    expect(socket.closes).toEqual([{ code: 1008, reason: "access_denied" }]);
    expect(manager.getOnlineNodeIds()).toEqual([]);
  });

  it("never opens a browser shell for a user on another owner's node", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const socket = await connect();
      expect(
        manager.startTerminal({
          terminalId: Buffer.alloc(16, 1).toString("base64url"),
          userId: "user-2",
          nodeId: "node-1",
          cols: 80,
          rows: 24,
          browserPublicKey: TERMINAL_KEY,
          browserNonce: Buffer.alloc(16, 2).toString("base64url"),
          connId: "conn-1",
        }),
      ).toBe(false);
      expect(socket.last("term.open")).toBeUndefined();
      expect(warn.mock.calls).toEqual([
        ["[relay] refused a send to a node of another owner", "terminal_open"],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("never sends a file op of another owner's to the node", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const socket = await connect();
      const opId = "aI2y1_whRmuQtdr_JElukw";
      const tracked = (userId: string) => ({
        opId,
        nodeId: "node-1",
        userId,
        op: "read" as const,
        markResult: vi.fn(),
        markData: vi.fn(),
        markRejected: vi.fn(),
        markMalformed: vi.fn(),
        markLost: vi.fn(),
      });
      const frame = {
        type: "file.op" as const,
        opId,
        op: "read" as const,
        args: { path: "/home/me/a.txt", maxLines: 20 },
      };
      expect(manager.dispatchFileOp(tracked("user-2"), frame)).toBe(false);
      expect(socket.last("file.op")).toBeUndefined();
      expect(warn.mock.calls).toEqual([
        ["[relay] refused a send to a node of another owner", "file_op"],
      ]);
      expect(manager.dispatchFileOp(tracked("user-1"), frame)).toBe(true);
      expect(socket.last("file.op")).toMatchObject({ opId });
    } finally {
      warn.mockRestore();
    }
  });

  it("names a shell in term.open only to a node that advertised it", async () => {
    const open = (id: number, shell?: string) =>
      manager.startTerminal({
        terminalId: Buffer.alloc(16, id).toString("base64url"),
        userId: "user-1",
        nodeId: "node-1",
        cols: 80,
        rows: 24,
        browserPublicKey: TERMINAL_KEY,
        browserNonce: Buffer.alloc(16, 2).toString("base64url"),
        connId: "conn-1",
        ...(shell ? { shell } : {}),
      });
    const unix = await connect();
    // A node that advertised no shells never sees the field (it would refuse the frame).
    expect(open(1, "cmd")).toBe(false);
    expect(open(2)).toBe(true);
    expect(unix.last("term.open")).not.toHaveProperty("shell");
    await manager.removeSession(unix as never);

    const windows = await connect({ shells: ["pwsh", "cmd"] });
    expect(open(3, "wsl:Ubuntu")).toBe(false);
    expect(open(4, "cmd")).toBe(true);
    expect(windows.last("term.open")).toMatchObject({ shell: "cmd" });
  });

  it("refuses browser shells on a node at Relay only", async () => {
    await connect({ trust: "relay" });
    expect(
      manager.startTerminal({
        terminalId: Buffer.alloc(16, 1).toString("base64url"),
        userId: "user-1",
        nodeId: "node-1",
        cols: 80,
        rows: 24,
        browserPublicKey: TERMINAL_KEY,
        browserNonce: Buffer.alloc(16, 2).toString("base64url"),
        connId: "conn-1",
      }),
    ).toBe(false);
  });

  describe("operator terminals (interactive steps)", () => {
    const terminalId = Buffer.alloc(16, 5).toString("base64url");
    const step = {
      stepId: "step-1",
      instanceId: "inst-1",
      rank: 0,
      intentHash: "a".repeat(64),
      ownerEpoch: "e1:1",
    };
    const job = (id = terminalId) => ({
      type: "runtime.job" as const,
      ...step,
      runtimeId: "rt-1",
      launchVersionId: "v-1",
      launchHash: "b".repeat(64),
      generation: 1,
      nnodes: 1,
      phase: "start" as const,
      handle: "i-abcdefabcdef",
      unitName: "wsmp-i-abcdefabcdef-r0",
      placeholders: { port: 30_000 },
      timeoutMs: 60_000,
      operator: { terminalId: id, commandAuthor: "user" as const },
    });
    const result = (
      status: "awaiting_operator" | "operator_running" | "operator_closed" | "succeeded",
      extra: Record<string, unknown> = {},
    ) =>
      JSON.stringify({
        type: "runtime.job.result",
        ...step,
        status,
        stopped: false,
        terminalId,
        ...extra,
      });
    const attach = {
      terminalId,
      stepId: "step-1",
      userId: "user-1",
      connId: "conn-1",
      browserPublicKey: TERMINAL_KEY,
      browserNonce: Buffer.alloc(16, 2).toString("base64url"),
    };

    it("never sends an interactive job to a node without operator terminals", async () => {
      await connect();
      expect(manager.nodeSession("node-1")?.operatorTerminals).toBe(false);
      expect(manager.sendToNode("node-1", job())).toBe(false);
    });

    it("tracks the step's terminal and attaches people by step, also at Relay only", async () => {
      const socket = await connect({ trust: "relay", operatorTerminals: true });
      const handler = vi.fn();
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      expect(manager.nodeSession("node-1")?.operatorTerminals).toBe(true);
      expect(manager.sendToNode("node-1", job())).toBe(true);
      expect(socket.last("runtime.job")).toMatchObject({ operator: { terminalId } });
      // Not attachable before the node shows its screen.
      expect(manager.operatorStepTerminal("step-1", "user-1")).toBeNull();
      expect(manager.attachOperatorTerminal(attach)).toEqual({ ok: false, error: "not_found" });

      await manager.handleTextFrame(socket, result("awaiting_operator"));
      expect(handler).toHaveBeenCalledTimes(1);
      expect(manager.operatorStepTerminal("step-1", "user-1")).toEqual({
        nodeId: "node-1",
        terminalId,
        state: "awaiting",
      });
      expect(manager.operatorStepTerminal("step-1", "user-2")).toBeNull();
      // Never a browser shell: not listed, not counted, not attachable without its step.
      expect(manager.listTerminalsForUser("user-1")).toEqual([]);
      expect(manager.terminalCounts("user-1", "node-1")).toEqual({ user: 0, node: 0 });
      expect(
        manager.attachTerminal({
          terminalId,
          userId: "user-1",
          connId: "conn-1",
          browserPublicKey: TERMINAL_KEY,
          browserNonce: attach.browserNonce,
        }),
      ).toEqual({ ok: false, error: "not_found" });
      expect(manager.closeTerminalFromBrowser(terminalId, "user-1")).toBe(false);
      expect(manager.attachOperatorTerminal({ ...attach, stepId: "step-2" })).toEqual({
        ok: false,
        error: "not_found",
      });
      const attached = manager.attachOperatorTerminal(attach);
      expect(attached.ok).toBe(true);
      expect(socket.last("term.attach")).toMatchObject({ terminalId });

      // A person pressed Enter: the run is never cut off.
      await manager.handleTextFrame(socket, result("operator_running"));
      expect(manager.closeOperatorStep("step-1", { keepRunning: true })).toBe("running");
      await manager.handleTextFrame(socket, result("operator_closed", { exitCode: 1 }));
      expect(handler).toHaveBeenCalledTimes(3);
      expect(manager.operatorStepTerminal("step-1", "user-1")).toBeNull();
      expect(manager.hasTerminal(terminalId)).toBe(false);
    });

    it("R5-B-1: delivers a failed operator_running again until the engine records it", async () => {
      const socket = await connect({ operatorTerminals: true });
      let failures = 2;
      const handler = vi.fn(async (_ref: unknown, frame: { status: string }) => {
        if (frame.status === "operator_running" && failures-- > 0)
          throw new Error("one failed persistence write");
      });
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        await manager.handleTextFrame(socket, result("operator_running"));
        expect(error).toHaveBeenCalledWith(
          "[relay] node frame handler failed",
          "runtime.job.result",
          "Error",
        );
        // The node's run goes on: never cut off, still attachable.
        expect(manager.closeOperatorStep("step-1", { keepRunning: true })).toBe("running");
        expect(manager.hasTerminal(terminalId)).toBe(true);
        expect(handler).toHaveBeenCalledTimes(2);
        // Delivered again after 1 s (fails), then after 2 s (recorded): no further retry.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(handler).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(handler).toHaveBeenCalledTimes(4);
        expect(handler.mock.calls.at(-1)?.[1]).toMatchObject({
          status: "operator_running",
          stepId: "step-1",
          terminalId,
        });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(handler).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
        error.mockRestore();
      }
    });

    it("R5-B-1: stops delivering an acceptance once its run is no longer tracked, and after the retries", async () => {
      const socket = await connect({ operatorTerminals: true });
      const handler = vi.fn(async (_ref: unknown, frame: { status: string }) => {
        if (frame.status === "operator_running") throw new Error("database down");
      });
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        await manager.handleTextFrame(socket, result("operator_running"));
        // Every retry fails: six more deliveries (1 + 2 + ... + 32 s), then a class-only log.
        await vi.advanceTimersByTimeAsync(63_000);
        expect(handler).toHaveBeenCalledTimes(2 + OPERATOR_ACCEPT_RETRIES);
        expect(error).toHaveBeenCalledWith(
          "[relay] operator acceptance not recorded after retries",
        );
        await vi.advanceTimersByTimeAsync(600_000);
        expect(handler).toHaveBeenCalledTimes(2 + OPERATOR_ACCEPT_RETRIES);

        // A run that ended (operator_closed) before its retry is not delivered again.
        handler.mockClear();
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        await manager.handleTextFrame(socket, result("operator_running"));
        await manager.handleTextFrame(socket, result("operator_closed", { exitCode: 0 }));
        const calls = handler.mock.calls.length;
        await vi.advanceTimersByTimeAsync(63_000);
        expect(handler).toHaveBeenCalledTimes(calls);
      } finally {
        vi.useRealTimers();
        error.mockRestore();
      }
    });

    it("R6-C-1: repeated failed acceptances share one retry chain, cancelled on session close", async () => {
      const socket = await connect({ operatorTerminals: true });
      const handler = vi.fn(async (_ref: unknown, frame: { status: string }) => {
        if (frame.status === "operator_running") throw new Error("database down");
      });
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        const base = vi.getTimerCount();
        for (let i = 0; i < 128; i++)
          await manager.handleTextFrame(socket, result("operator_running"));
        // 128 failed duplicates: one pending retry timer, not 128.
        expect(vi.getTimerCount() - base).toBe(1);
        expect(handler).toHaveBeenCalledTimes(129);
        await manager.removeSession(socket);
        // The session's retry timer is gone with it; nothing is delivered later.
        expect(vi.getTimerCount()).toBeLessThanOrEqual(base);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(handler).toHaveBeenCalledTimes(129);
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
        error.mockRestore();
      }
    });

    it("R6-C-1: a genuine failure still retries once per step and reconciles; duplicates join it", async () => {
      const socket = await connect({ operatorTerminals: true });
      let failures = 3;
      const handler = vi.fn(async (_ref: unknown, frame: { status: string }) => {
        if (frame.status === "operator_running" && failures-- > 0)
          throw new Error("one failed persistence write");
      });
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        await manager.handleTextFrame(socket, result("operator_running"));
        await manager.handleTextFrame(socket, result("operator_running"));
        // Two failed deliveries, one chain: its first retry (after 1 s) fails, the next
        // (after 2 s) is recorded, and nothing follows.
        expect(handler).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(handler).toHaveBeenCalledTimes(4);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(handler).toHaveBeenCalledTimes(5);
        expect(handler.mock.calls.at(-1)?.[1]).toMatchObject({
          status: "operator_running",
          terminalId,
        });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(handler).toHaveBeenCalledTimes(5);

        // A repeat the engine records ends a pending chain at once.
        handler.mockClear();
        failures = 1;
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("operator_running"));
        await manager.handleTextFrame(socket, result("operator_running"));
        expect(handler).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(handler).toHaveBeenCalledTimes(2);
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
        error.mockRestore();
      }
    });

    it("R6-C-1: dispose cancels pending acceptance retries", async () => {
      const socket = await connect({ operatorTerminals: true });
      const handler = vi.fn(async (_ref: unknown, frame: { status: string }) => {
        if (frame.status === "operator_running") throw new Error("database down");
      });
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        await manager.handleTextFrame(socket, result("operator_running"));
        const calls = handler.mock.calls.length;
        manager.dispose();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(handler).toHaveBeenCalledTimes(calls);
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
        error.mockRestore();
      }
    });

    /** The session's acceptance retry chains and step trackers (white-box resource counts). */
    const retryState = (socket: FakeSocket) => {
      const sessions = Reflect.get(manager, "sessionsBySocket") as Map<
        FakeSocket,
        { operatorSteps: Map<string, OperatorStep> }
      >;
      const state = sessions.get(socket);
      if (state === undefined) throw new Error("no session for this socket");
      const { operatorSteps } = state;
      return {
        operatorSteps,
        /** Each retry chain lives in its step's `running` stage. */
        acceptanceRetries: {
          get size() {
            return [...operatorSteps.values()].filter((step) => acceptanceRetryOf(step) !== null)
              .length;
          },
        },
      };
    };

    /**
     * Counts acceptance retry timers armed from now on (by their caller), so the audit flush and
     * the fake clock's own timers cannot blur the count.
     */
    const countRetrySchedules = () => {
      const armTimer = globalThis.setTimeout;
      let armed = 0;
      const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        ...args: Parameters<typeof setTimeout>
      ) => {
        if (new Error().stack?.includes("scheduleOperatorAcceptance")) armed++;
        return armTimer(...args);
      }) as typeof setTimeout);
      return { count: () => armed, restore: () => spy.mockRestore() };
    };

    /**
     * The acceptance retry timers armed from now on (attributed by their caller), each live
     * until it fires or is cleared. Other module timers (the audit flush) are not counted.
     */
    const trackAcceptanceTimers = () => {
      const armTimer = globalThis.setTimeout;
      const disarmTimer = globalThis.clearTimeout;
      const live = new Set<unknown>();
      let armed = 0;
      const arm = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        ...args: Parameters<typeof setTimeout>
      ) => {
        if (!new Error().stack?.includes("scheduleOperatorAcceptance")) return armTimer(...args);
        armed++;
        const [callback, delay, ...rest] = args;
        const handle = armTimer(
          (...callbackArgs: unknown[]) => {
            live.delete(handle);
            (callback as (...callbackArgs: unknown[]) => void)(...callbackArgs);
          },
          delay,
          ...rest,
        );
        live.add(handle);
        return handle;
      }) as typeof setTimeout);
      const disarm = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
        handle?: Parameters<typeof clearTimeout>[0],
      ) => {
        live.delete(handle);
        disarmTimer(handle);
      }) as typeof clearTimeout);
      return {
        armed: () => armed,
        live: () => live.size,
        restore: () => {
          arm.mockRestore();
          disarm.mockRestore();
        },
      };
    };

    /** A real child process whose stdout read stays pending until `release`. */
    const pendingRead = async () => {
      const { spawn } = await import("node:child_process");
      const { once } = await import("node:events");
      const child = spawn("/bin/cat", [], { stdio: ["pipe", "pipe", "pipe"] });
      const exited = once(child, "exit");
      await once(child, "spawn");
      const read = once(child.stdout, "data");
      return {
        read,
        pending: () => child.exitCode === null,
        release: async () => {
          child.stdin.end("release\n");
          await read;
        },
        stop: async () => {
          child.stdin.end();
          if (child.exitCode === null) child.kill();
          await exited;
        },
      };
    };

    it.each([
      "operator_closed",
      "succeeded",
      "failed",
      "replace",
      "closeStep",
      "closeTerminal",
      "cancelUser",
    ] as const)(
      "R6-C-1: ending the run (%s) releases its acceptance retry at once",
      async (exit) => {
        const socket = await connect({ operatorTerminals: true });
        const handler = vi.fn(async (_ref: unknown, frame: { status: string }) => {
          if (frame.status === "operator_running") throw new Error("database down");
        });
        manager.setNodeFrameHandlers({ "runtime.job.result": handler });
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.useFakeTimers();
        try {
          expect(manager.sendToNode("node-1", job())).toBe(true);
          await manager.handleTextFrame(socket, result("awaiting_operator"));
          const base = vi.getTimerCount();
          await manager.handleTextFrame(socket, result("operator_running"));
          const state = retryState(socket);
          expect(state.acceptanceRetries.size).toBe(1);
          expect(vi.getTimerCount() - base).toBe(1);
          if (exit === "replace")
            expect(
              manager.sendToNode("node-1", job(Buffer.alloc(16, 43).toString("base64url"))),
            ).toBe(true);
          else if (exit === "closeStep") expect(manager.closeOperatorStep("step-1")).toBe("closed");
          else if (exit === "closeTerminal") manager.closeOperatorTerminal("node-1", terminalId);
          else if (exit === "cancelUser") manager.cancelOperatorTerminalsForUser("user-1");
          else if (exit === "failed")
            await manager.handleTextFrame(
              socket,
              result("succeeded", { status: "failed", error: "command_failed" }),
            );
          else await manager.handleTextFrame(socket, result(exit));
          expect(socket.last("protocol.error")).toBeUndefined();
          // Released now, not when the next timer would notice.
          expect(state.acceptanceRetries.size).toBe(0);
          expect(vi.getTimerCount() - base).toBe(0);
          const calls = handler.mock.calls.length;
          await vi.advanceTimersByTimeAsync(120_000);
          expect(handler).toHaveBeenCalledTimes(calls);
        } finally {
          vi.clearAllTimers();
          vi.useRealTimers();
          error.mockRestore();
        }
      },
    );

    it("R6-C-1: finished dispatches cannot pile up retries beyond the live trackers", async () => {
      const socket = await connect({ operatorTerminals: true });
      const handler = vi.fn(async (_ref: unknown, frame: { status: string }) => {
        if (frame.status === "operator_running") throw new Error("database down");
      });
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      // After the fake clock: it replaces the globals this wraps.
      const timers = trackAcceptanceTimers();
      try {
        const state = retryState(socket);
        for (let i = 0; i < 128; i++) {
          const id = Buffer.alloc(16);
          id.writeUInt32LE(i);
          const ids = { stepId: `churn-step-${i}`, terminalId: id.toString("base64url") };
          expect(manager.sendToNode("node-1", { ...job(ids.terminalId), stepId: ids.stepId })).toBe(
            true,
          );
          await manager.handleTextFrame(socket, result("awaiting_operator", ids));
          await manager.handleTextFrame(socket, result("operator_running", ids));
          // Each failed acceptance armed exactly its own retry timer...
          expect(timers.armed()).toBe(i + 1);
          expect(timers.live()).toBe(1);
          expect(state.acceptanceRetries.size).toBe(1);
          await manager.handleTextFrame(socket, result("succeeded", ids));
          // ...which its final clears at once, with the chain.
          expect(timers.live()).toBe(0);
          expect(state.acceptanceRetries.size).toBe(0);
        }
        expect(socket.last("protocol.error")).toBeUndefined();
        expect(state.operatorSteps.size).toBe(0);
        expect(state.acceptanceRetries.size).toBe(0);
        expect(timers.armed()).toBe(128);
        expect(timers.live()).toBe(0);
        expect(manager.operatorRoom("node-1")).toBe(true);
        const calls = handler.mock.calls.length;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(handler).toHaveBeenCalledTimes(calls);
        expect(timers.armed()).toBe(128);
      } finally {
        timers.restore();
        vi.clearAllTimers();
        vi.useRealTimers();
        error.mockRestore();
      }
    });

    it("R6-C-1: a final releases the retry while its redelivery still awaits real I/O; the late failure does not reschedule", async () => {
      const io = await pendingRead();
      let retrySchedules: ReturnType<typeof countRetrySchedules> | undefined;
      const socket = await connect({ operatorTerminals: true });
      let calls = 0;
      const handler = vi.fn(async (_ref: unknown, frame: { status: string }) => {
        if (frame.status !== "operator_running") return;
        calls++;
        if (calls === 1) throw new Error("initial failure");
        await io.read;
        throw new Error("late retry failure");
      });
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        retrySchedules = countRetrySchedules();
        await manager.handleTextFrame(socket, result("operator_running"));
        expect(retrySchedules.count()).toBe(1);
        await vi.advanceTimersByTimeAsync(1_000);
        // The retry is in flight (no timer), blocked on the pending read.
        expect(calls).toBe(2);
        expect(io.pending()).toBe(true);
        const state = retryState(socket);
        expect(state.acceptanceRetries.size).toBe(1);
        await manager.handleTextFrame(socket, result("succeeded"));
        expect(state.operatorSteps.size).toBe(0);
        expect(state.acceptanceRetries.size).toBe(0);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(io.pending()).toBe(true);
        await io.release();
        await vi.advanceTimersByTimeAsync(0);
        // The late failure finds its chain gone: no new entry, no new retry timer.
        expect(state.acceptanceRetries.size).toBe(0);
        expect(retrySchedules.count()).toBe(1);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(calls).toBe(2);
      } finally {
        // No late callback of this manager may outlive the test.
        manager.dispose();
        retrySchedules?.restore();
        vi.clearAllTimers();
        vi.useRealTimers();
        error.mockRestore();
        await io.stop();
      }
    }, 10_000);

    it("R6-C-1: an initial delivery that fails after its run ended starts no retry", async () => {
      const io = await pendingRead();
      let retrySchedules: ReturnType<typeof countRetrySchedules> | undefined;
      const socket = await connect({ operatorTerminals: true });
      const handler = vi.fn(async (_ref: unknown, frame: { status: string }) => {
        if (frame.status !== "operator_running") return;
        await io.read;
        throw new Error("late initial failure");
      });
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        retrySchedules = countRetrySchedules();
        const initial = manager.handleTextFrame(socket, result("operator_running"));
        await manager.handleTextFrame(socket, result("succeeded"));
        const state = retryState(socket);
        expect(state.operatorSteps.size).toBe(0);
        await io.release();
        await initial;
        expect(state.acceptanceRetries.size).toBe(0);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(retrySchedules.count()).toBe(0);
        expect(handler).toHaveBeenCalledTimes(3);
      } finally {
        // No late callback of this manager may outlive the test.
        manager.dispose();
        retrySchedules?.restore();
        vi.clearAllTimers();
        vi.useRealTimers();
        error.mockRestore();
        await io.stop();
      }
    }, 10_000);

    it("R8-I1: through the composed handlers, a failed acceptance is still redelivered and later parts still run", async () => {
      const { composeNodeFrameHandlers } = await import("./node-frame-handlers.js");
      const socket = await connect({ operatorTerminals: true });
      let failures = 1;
      const failing = vi.fn(async (_ref: unknown, frame: { status: string }) => {
        if (frame.status === "operator_running" && failures-- > 0)
          throw new Error("injected persistence failure");
      });
      const later = vi.fn();
      manager.setNodeFrameHandlers(
        composeNodeFrameHandlers(
          { "runtime.job.result": failing },
          { "runtime.job.result": later },
        ),
      );
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      const running = (mock: typeof failing | typeof later) =>
        mock.mock.calls.filter(
          ([, frame]) => (frame as { status: string }).status === "operator_running",
        );
      try {
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        await manager.handleTextFrame(socket, result("operator_running"));
        expect(socket.last("protocol.error")).toBeUndefined();
        // The failing part did not starve the next one.
        expect(running(later)).toHaveLength(1);
        const state = retryState(socket);
        expect(state.operatorSteps.size).toBe(1);
        expect(state.acceptanceRetries.size).toBe(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(running(failing)).toHaveLength(2);
        expect(running(later)).toHaveLength(2);
        expect(state.acceptanceRetries.size).toBe(0);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(running(failing)).toHaveLength(2);
      } finally {
        manager.dispose();
        vi.clearAllTimers();
        vi.useRealTimers();
        error.mockRestore();
      }
    });

    it("R8-I1: the installed node wiring redelivers an acceptance the lifecycle failed to record", async () => {
      const wiring = await import("./node-wiring.js");
      const { relaySessionManager } = await import("./session-manager.js");
      // The handlers production installs, handed to this test's manager.
      const install = vi
        .spyOn(relaySessionManager, "setNodeFrameHandlers")
        .mockImplementation((handlers) => manager.setNodeFrameHandlers(handlers));
      let failures = 1;
      const record = vi
        .spyOn(wiring.runtimeLifecycle, "handleJobResult")
        .mockImplementation(async (_ref, frame) => {
          if (frame.status === "operator_running" && failures-- > 0)
            throw new Error("injected persistence failure");
        });
      const socket = await connect({ operatorTerminals: true });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      const running = () =>
        record.mock.calls.filter(([, frame]) => frame.status === "operator_running");
      try {
        wiring.installNodeFrameHandlers();
        expect(install).toHaveBeenCalledTimes(1);
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        await manager.handleTextFrame(socket, result("operator_running"));
        expect(socket.last("protocol.error")).toBeUndefined();
        const state = retryState(socket);
        expect(state.acceptanceRetries.size).toBe(1);
        expect(running()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(running()).toHaveLength(2);
        expect(state.acceptanceRetries.size).toBe(0);
      } finally {
        manager.dispose();
        vi.clearAllTimers();
        vi.useRealTimers();
        error.mockRestore();
        record.mockRestore();
        install.mockRestore();
      }
    });

    it("drops progress for a terminal it did not send, and closes it on the node", async () => {
      const socket = await connect({ operatorTerminals: true });
      const handler = vi.fn();
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      const stray = Buffer.alloc(16, 6).toString("base64url");
      await manager.handleTextFrame(socket, result("awaiting_operator", { terminalId: stray }));
      expect(handler).not.toHaveBeenCalled();
      expect(socket.last("term.close")).toEqual({ type: "term.close", terminalId: stray });
      // A final always goes on (the engine checks the stored terminal id).
      await manager.handleTextFrame(socket, result("succeeded", { terminalId: stray }));
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("keeps operator terminals when trust lowers; a server close ends them", async () => {
      const socket = await connect({ operatorTerminals: true });
      const handler = vi.fn();
      manager.setNodeFrameHandlers({ "runtime.job.result": handler });
      expect(manager.sendToNode("node-1", job())).toBe(true);
      await manager.handleTextFrame(socket, result("awaiting_operator"));
      void manager.requestTrustLower("node-1");
      expect(manager.operatorStepTerminal("step-1", "user-1")).not.toBeNull();
      // Ids are never reused, and one step has one terminal.
      expect(manager.sendToNode("node-1", { ...job(), stepId: "step-9" })).toBe(false);

      expect(manager.closeOperatorStep("step-1", { keepRunning: true })).toBe("closed");
      expect(socket.last("term.close")).toEqual({ type: "term.close", terminalId });
      expect(manager.operatorStepTerminal("step-1", "user-1")).toBeNull();
      expect(manager.closeOperatorStep("step-1")).toBe("absent");
      // The node's answer to the close still reaches the engine; a late screen does not.
      await manager.handleTextFrame(socket, result("awaiting_operator"));
      expect(handler).toHaveBeenCalledTimes(1);
      await manager.handleTextFrame(socket, result("operator_closed"));
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it("says a terminal closed before its screen came up was unopened", async () => {
      await connect({ operatorTerminals: true });
      expect(manager.sendToNode("node-1", job())).toBe(true);
      // No awaiting_operator yet: nobody could attach, so nothing ran.
      expect(manager.closeOperatorStep("step-1", { keepRunning: true })).toBe("unopened");
      expect(manager.closeOperatorStep("step-1")).toBe("absent");
    });

    it("closes a replaced terminal on the node, and terminals no step owns", async () => {
      const socket = await connect({ operatorTerminals: true });
      expect(manager.sendToNode("node-1", job())).toBe(true);
      await manager.handleTextFrame(socket, result("awaiting_operator"));
      // The step's next dispatch names a fresh terminal: the old one is closed on the node.
      const fresh = Buffer.alloc(16, 7).toString("base64url");
      expect(manager.sendToNode("node-1", job(fresh))).toBe(true);
      expect(socket.json().filter((frame) => frame.type === "term.close")).toEqual([
        { type: "term.close", terminalId },
      ]);
      // A live terminal id is never sent for another step.
      expect(manager.sendToNode("node-1", { ...job(fresh), stepId: "step-2" })).toBe(false);
      // The engine dropped an answer naming the fresh terminal: it is closed too.
      manager.closeOperatorTerminal("node-1", fresh);
      expect(socket.last("term.close")).toEqual({ type: "term.close", terminalId: fresh });
      expect(manager.operatorStepTerminal("step-1", "user-1")).toBeNull();
      // One nothing tracks is closed on the node directly.
      const stray = Buffer.alloc(16, 8).toString("base64url");
      manager.closeOperatorTerminal("node-1", stray);
      expect(socket.last("term.close")).toEqual({ type: "term.close", terminalId: stray });
    });

    it("attaches nobody when the session holding the terminal is another owner's", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const socket = await connect({ operatorTerminals: true });
        expect(manager.sendToNode("node-1", job())).toBe(true);
        await manager.handleTextFrame(socket, result("awaiting_operator"));
        expect(manager.operatorStepTerminal("step-1", "user-1")).not.toBeNull();
        // A slip elsewhere left user-1's step and terminal on a session of user-2's.
        const sessions = (
          manager as unknown as {
            sessionsByNodeId: Map<string, { identity: NodeIdentity }>;
          }
        ).sessionsByNodeId;
        const live = sessions.get("node-1");
        if (!live) throw new Error("no session");
        live.identity = { ...live.identity, userId: "user-2" };
        const sendsBefore = socket.sends.length;
        expect(manager.operatorStepTerminal("step-1", "user-1")).toBeNull();
        expect(manager.attachOperatorTerminal(attach)).toEqual({ ok: false, error: "not_found" });
        expect(socket.sends.length).toBe(sendsBefore);
        expect(warn.mock.calls).toEqual([
          ["[relay] refused a send to a node of another owner", "operator_attach"],
          ["[relay] refused a send to a node of another owner", "terminal_attach"],
        ]);
      } finally {
        warn.mockRestore();
      }
    });

    it("closes the user's operator terminals on a ban", async () => {
      const socket = await connect({ operatorTerminals: true });
      expect(manager.sendToNode("node-1", job())).toBe(true);
      await manager.handleTextFrame(socket, result("awaiting_operator"));
      manager.cancelOperatorTerminalsForUser("user-1");
      expect(socket.last("term.close")).toEqual({ type: "term.close", terminalId });
      expect(manager.operatorStepTerminal("step-1", "user-1")).toBeNull();
    });
  });

  describe("explicit state machines", () => {
    const open = (id: number, connId = "conn-1") =>
      manager.startTerminal({
        terminalId: Buffer.alloc(16, id).toString("base64url"),
        userId: "user-1",
        nodeId: "node-1",
        cols: 80,
        rows: 24,
        browserPublicKey: TERMINAL_KEY,
        browserNonce: Buffer.alloc(16, 2).toString("base64url"),
        connId,
      });

    it("refuses a second hello sent while the first one's registration runs, and undoes the late registration", async () => {
      let resume: (value: unknown) => void = () => undefined;
      db.$transaction.mockImplementationOnce(
        (callback: (tx: typeof db) => unknown) =>
          new Promise((resolve) => {
            resume = () => resolve(callback(db));
          }),
      );
      const socket = new FakeSocket();
      expect(manager.acceptAuthenticatedSocket({ socket, identity })).toBe(true);
      const first = manager.handleTextFrame(socket, hello(socket));
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Registering: the nonce is spent, and the second hello is a repeat, not a new proof.
      await manager.handleTextFrame(socket, hello(socket));
      expect(socket.last("protocol.error")).toMatchObject({
        code: "malformed",
        message: "Hello was already received.",
      });
      expect(socket.closes).toHaveLength(1);
      resume(undefined);
      await first;
      // The registration committed for a session that is gone: it is put back, never installed.
      expect(manager.getOnlineNodeIds()).toEqual([]);
      expect(socket.last("hello.ok")).toBeUndefined();
      expect(routing.disconnectNodeAtGeneration).toHaveBeenCalledWith(
        expect.objectContaining({ nodeId: "node-1", generation: 1 }),
      );
    });

    it("refuses node frames before registration and a hello after hello.ok", async () => {
      const early = new FakeSocket();
      expect(manager.acceptAuthenticatedSocket({ socket: early, identity })).toBe(true);
      await manager.handleTextFrame(early, heartbeat());
      expect(early.last("protocol.error")).toMatchObject({
        message: "Registration is required before relay messages.",
      });
      const socket = await connect();
      await manager.handleTextFrame(socket, hello(socket));
      expect(socket.last("protocol.error")).toMatchObject({
        message: "Hello was already received.",
      });
      expect(manager.getOnlineNodeIds()).toEqual([]);
    });

    it("between registration and hello.ok, model work reaches the node but lane frames do not", async () => {
      let during: Record<string, unknown> | null = null;
      manager.setNodeFrameHandlers({
        definitionSync: async () => {
          during = {
            online: manager.getOnlineNodeIds(),
            live: manager.getLiveNodeState("node-1") !== null,
            countContext: manager.supportsCountContext("node-1"),
            nodeSession: manager.nodeSession("node-1"),
            lane: manager.sendToNode("node-1", { type: "runtime.detect", id: "early" }),
          };
          return "none";
        },
      });
      await connect();
      // Preserved: wsmp answers relay.request / stt / file / term frames from registration on.
      expect(during).toEqual({
        online: ["node-1"],
        live: true,
        countContext: true,
        nodeSession: null,
        lane: false,
      });
      expect(manager.nodeSession("node-1")).not.toBeNull();
    });

    it("an open the node never answers expires and frees its limit slot", async () => {
      const events: Array<{ type: string; reason?: string }> = [];
      registerTerminalBridge({ onTerminalEvent: (event) => events.push(event) });
      const socket = await connect();
      const startedAt = Date.now();
      expect(open(1)).toBe(true);
      const terminalId = Buffer.alloc(16, 1).toString("base64url");
      expect(manager.terminalCounts("user-1", "node-1")).toEqual({ user: 1, node: 1 });
      manager.sweepExpiredPendingTerminals(startedAt + TERMINAL_PENDING_TTL_MS - 1_000);
      expect(manager.hasTerminal(terminalId)).toBe(true);
      // The node never sent term.opened or term.rejected.
      manager.sweepExpiredPendingTerminals(Date.now() + TERMINAL_PENDING_TTL_MS);
      expect(manager.hasTerminal(terminalId)).toBe(false);
      expect(manager.terminalCounts("user-1", "node-1")).toEqual({ user: 0, node: 0 });
      expect(socket.last("term.close")).toEqual({ type: "term.close", terminalId });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "rejected",
          terminalId,
          connId: "conn-1",
          reason: "expired",
        }),
      );
    });

    it("the limit slots an unanswered open held come back for new terminals", async () => {
      await connect();
      // WMP_TERMINAL_CLI_LIMIT is 4.
      for (let id = 1; id <= 4; id++) expect(open(id)).toBe(true);
      expect(open(5)).toBe(false);
      manager.sweepExpiredPendingTerminals(Date.now() + TERMINAL_PENDING_TTL_MS);
      expect(open(5)).toBe(true);
    });

    it("an opened terminal has no open deadline; its unanswered attachments still expire", async () => {
      const socket = await connect();
      expect(open(1)).toBe(true);
      const terminalId = Buffer.alloc(16, 1).toString("base64url");
      const viewerId = String(socket.last("term.open")?.viewerId);
      await manager.handleTextFrame(
        socket,
        JSON.stringify({
          type: "term.opened",
          terminalId,
          viewerId,
          cliNonce: Buffer.alloc(16, 3).toString("base64url"),
        }),
      );
      expect(manager.listTerminalsForUser("user-1", "conn-1")).toEqual([
        expect.objectContaining({ terminalId, viewerCount: 1, attachedHere: true }),
      ]);
      const attached = manager.attachTerminal({
        terminalId,
        userId: "user-1",
        connId: "conn-2",
        browserPublicKey: TERMINAL_KEY,
        browserNonce: Buffer.alloc(16, 2).toString("base64url"),
      });
      expect(attached).toMatchObject({ ok: true });
      manager.sweepExpiredPendingTerminals(Date.now() + 10 * TERMINAL_PENDING_TTL_MS);
      expect(manager.hasTerminal(terminalId)).toBe(true);
      expect(manager.terminalCounts("user-1", "node-1")).toEqual({ user: 1, node: 1 });
      // conn-2's attachment was never answered: dropped, conn-1 still views it.
      expect(socket.last("term.detach")).toMatchObject({ terminalId });
      expect(manager.listTerminalsForUser("user-1", "conn-2")).toEqual([
        expect.objectContaining({ terminalId, viewerCount: 1, attachedHere: false }),
      ]);
    });

    it("a disposed manager is draining and accepts no socket", async () => {
      expect(manager.isDraining()).toBe(false);
      manager.dispose();
      expect(manager.isDraining()).toBe(true);
      // One-way: a later drain does not move it back.
      manager.beginDrain();
      expect(manager.isDraining()).toBe(true);
      const socket = new FakeSocket();
      expect(manager.acceptAuthenticatedSocket({ socket, identity })).toBe(false);
      expect(socket.closes).toEqual([{ code: 1001, reason: "shutdown" }]);
      expect(socket.last("hello.challenge")).toBeUndefined();
    });

    it("a hello that never arrives closes the socket at the registration deadline", async () => {
      vi.useFakeTimers();
      try {
        const socket = new FakeSocket();
        expect(manager.acceptAuthenticatedSocket({ socket, identity })).toBe(true);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(socket.last("protocol.error")).toMatchObject({
          message: "Registration was not received in time.",
        });
        // A registered session is not closed by it.
        const registered = await connect();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(registered.closes).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
    it("tears down a superseded session fail-closed when node.state loses generation authority (agy SM-07)", async () => {
      const socket = await connect({ trust: "full" });
      expect(manager.getLiveNodeState("node-1")?.trust).toBe("full");

      // Simulate another replica registering generation G+1 between read and write.
      const originalUpdateMany = db.node.updateMany.getMockImplementation();
      db.node.updateMany.mockImplementation(async () => ({ count: 0 }));
      try {
        await manager.handleTextFrame(
          socket,
          JSON.stringify({
            type: "node.state",
            trust: { value: "full", frozen: false },
            features: STATE_FEATURES,
          }),
        );
      } finally {
        if (originalUpdateMany) db.node.updateMany.mockImplementation(originalUpdateMany);
      }

      expect(socket.closes).toContainEqual({ code: 1001, reason: "superseded" });
      expect(manager.getLiveNodeState("node-1")).toBeNull();
    });

    it("closes a live session on heartbeat when its credential was revoked on another replica (agy SM-08)", async () => {
      const socket = await connect({ trust: "full" });
      expect(manager.getLiveNodeState("node-1")?.trust).toBe("full");

      db.nodeCredential.findUnique.mockResolvedValueOnce(
        credentialRow({ revokedAt: new Date("2026-12-06T00:00:00Z") }),
      );
      await manager.handleTextFrame(socket, heartbeat());

      expect(socket.last("protocol.error")).toMatchObject({ code: "access_denied" });
      expect(socket.closes).toContainEqual({ code: 1008, reason: "access_denied" });
      expect(manager.getLiveNodeState("node-1")).toBeNull();
    });

    it("closes a live session during checkStaleSessions when cross-replica revocation occurred (agy SM-08)", async () => {
      const socket = await connect({ trust: "full" });
      expect(manager.getLiveNodeState("node-1")?.trust).toBe("full");

      db.nodeCredential.findMany.mockResolvedValueOnce([
        {
          id: identity.credentialId,
          nodeId: identity.nodeId,
          revokedAt: new Date("2026-12-06T00:00:00Z"),
          User: { banned: false, banExpires: null, deletionRequestedAt: null },
        },
      ]);
      await manager.checkStaleSessions(new Date());

      expect(socket.last("protocol.error")).toMatchObject({ code: "access_denied" });
      expect(socket.closes).toContainEqual({ code: 1008, reason: "access_denied" });
      expect(manager.getLiveNodeState("node-1")).toBeNull();
    });

    it("does not close a replacement session when an earlier syncTrust read returns a stale generation", async () => {
      const firstSocket = await connect({ trust: "full" });
      expect(manager.getLiveNodeState("node-1")?.trust).toBe("full");

      // Pause the trust read for the first session while a replacement session installs.
      let releaseFirstRead!: (row: {
        trust: "FULL";
        trustLowerRequestedAt: null;
        connectionGeneration: number;
      }) => void;
      const firstReadPending = new Promise<{
        trust: "FULL";
        trustLowerRequestedAt: null;
        connectionGeneration: number;
      }>((resolve) => {
        releaseFirstRead = resolve;
      });
      const origFindUnique = db.node.findUnique.getMockImplementation();
      let intercepted = false;
      db.node.findUnique.mockImplementation(((args: unknown) => {
        const select = (args as { select?: Record<string, unknown> })?.select;
        if (!intercepted && select && "trustLowerRequestedAt" in select) {
          intercepted = true;
          return firstReadPending;
        }
        return origFindUnique ? origFindUnique(args as never) : null;
      }) as never);

      try {
        const pendingSync = manager.requestTrustLower("node-1");
        // Start replacement connection concurrently (its hello awaits syncTrust queued behind
        // pendingSync, so it installs the new session and then waits for pendingSync).
        const secondConnect = connect({ trust: "full" });
        // Wait for the replacement session to supersede firstSocket before releasing the stale read.
        for (let i = 0; i < 50 && firstSocket.closes.length === 0; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(firstSocket.closes.length).toBeGreaterThan(0);

        // Release the stale generation-1 read for the first session.
        releaseFirstRead({
          trust: "FULL",
          trustLowerRequestedAt: null,
          connectionGeneration: 1,
        });
        await pendingSync;
        const secondSocket = await secondConnect;

        // Replacement session MUST remain live and unclosed!
        expect(secondSocket.closes).toEqual([]);
        expect(manager.getLiveNodeState("node-1")).not.toBeNull();
      } finally {
        if (origFindUnique) db.node.findUnique.mockImplementation(origFindUnique);
      }
    });

    it("closes the live session when syncNodeTrust sees the node row was deleted", async () => {
      const socket = await connect({ trust: "full" });
      const origFindUnique = db.node.findUnique.getMockImplementation();
      db.node.findUnique.mockImplementation(((args: unknown) => {
        const select = (args as { select?: Record<string, unknown> })?.select;
        if (select && "trustLowerRequestedAt" in select) {
          return Promise.resolve(null);
        }
        return origFindUnique ? origFindUnique(args as never) : null;
      }) as never);
      try {
        await manager.requestTrustLower("node-1");
      } finally {
        if (origFindUnique) db.node.findUnique.mockImplementation(origFindUnique);
      }
      expect(socket.closes).toContainEqual({ code: 1001, reason: "superseded" });
      expect(manager.getLiveNodeState("node-1")).toBeNull();
    });
  });
});
