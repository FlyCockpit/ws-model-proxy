import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const tx = {
    nodeCommand: { updateMany: vi.fn(async () => ({ count: 1 })) },
    nodeAuditEvent: { create: vi.fn(async () => ({})) },
  };
  return {
    tx,
    client: {
      $transaction: vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => run(tx)),
      nodeCommand: {
        findFirst: vi.fn(async (): Promise<unknown> => null),
        findUnique: vi.fn(async (): Promise<unknown> => null),
        findMany: vi.fn(async (): Promise<unknown[]> => []),
        updateMany: vi.fn(async (): Promise<{ count: number }> => ({ count: 1 })),
      },
      agentToken: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
      node: { findFirst: vi.fn(async (): Promise<unknown> => null) },
      mcpGrant: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
      user: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
    },
  };
});
vi.mock("@ws-model-proxy/db", () => ({ default: db.client }));
const policy = vi.hoisted(() => ({
  env: { BETTER_AUTH_SECRET: "x".repeat(32), WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY: true as boolean },
}));
vi.mock("@ws-model-proxy/env/server", () => ({ env: policy.env }));

const { createNodeOperatorServices, NodeCommandStartError } = await import(
  "./node-operator-services.js"
);
const {
  NodeCommandTracker,
  NODE_COMMAND_SWEEP_PAGE,
  NODE_COMMAND_RECOVERY_PAGE,
  NODE_COMMAND_TRACK_GRACE_MS,
} = await import("./node-command-tracker.js");
const { TerminalTicketStore } = await import("./terminal-tickets.js");
const { PRODUCT_CREDENTIAL_PREFIXES, generateProductCredentialSecret } = await import(
  "@ws-model-proxy/db/node-security"
);
const { CLI_OUTPUT_CREDENTIAL_PREFIXES } = await import(
  "@ws-model-proxy/config/cli-command-output"
);

import type { ServerToNodeControlFrame } from "./frames.js";
import type { NodeSessionRef, SendGuard } from "./session-manager.js";

const COMMAND = Buffer.alloc(16, 7).toString("base64url");

const ref = (overrides: Partial<NodeSessionRef> = {}): NodeSessionRef => ({
  nodeId: "node-1",
  userId: "user-1",
  slug: "desk",
  connectionGeneration: 3,
  trust: "full",
  ...overrides,
});

/** Owners of nodes other than node-1 (one live session each, like node-1's). */
const otherOwners: Record<string, string> = { "node-banned": "user-banned" };

function relay() {
  const sent: Array<{ nodeId: string; frame: ServerToNodeControlFrame; guard?: SendGuard }> = [];
  const session: {
    online: boolean;
    userId: string;
    connectionGeneration: number;
    trust: "full" | "relay";
    browserTerminals: boolean;
    terminalShells: string[];
  } = {
    online: true,
    userId: "user-1",
    connectionGeneration: 3,
    trust: "full",
    browserTerminals: true,
    terminalShells: [],
  };
  const port = {
    sendToNode: vi.fn((nodeId: string, frame: ServerToNodeControlFrame, guard?: SendGuard) => {
      if (!session.online) return false;
      if (guard?.requireFullTrust && session.trust !== "full") return false;
      // Another node's owner (a node of the tests' other users), or this session's.
      const owner = otherOwners[nodeId] ?? session.userId;
      if (guard?.userId !== undefined && guard.userId !== owner) return false;
      if (
        guard?.connectionGeneration !== undefined &&
        guard.connectionGeneration !== session.connectionGeneration
      )
        return false;
      sent.push({ nodeId, frame, ...(guard ? { guard } : {}) });
      return true;
    }),
    nodeSession: vi.fn(() =>
      session.online
        ? {
            userId: session.userId,
            connectionGeneration: session.connectionGeneration,
            trust: session.trust,
            browserTerminals: session.browserTerminals,
            terminalShells: session.terminalShells,
          }
        : null,
    ),
  };
  return { sent, session, port, types: () => sent.map((entry) => entry.frame.type) };
}

function setup(options: { startTimeoutMs?: number; pollAnswerTimeoutMs?: number } = {}) {
  const r = relay();
  const tracker = new NodeCommandTracker(r.port);
  const tickets = new TerminalTicketStore();
  const operator = createNodeOperatorServices(r.port, { tickets, tracker, ...options });
  return { ...r, tracker, tickets, ...operator };
}

const startArgs = {
  userId: "user-1",
  nodeId: "node-1",
  commandId: COMMAND,
  command: "nvidia-smi",
  timeoutMs: 60_000,
};

function status(state: "running" | "succeeded" | "cancelled", tail?: string) {
  return {
    type: "exec.status" as const,
    commandId: COMMAND,
    state,
    ...(state === "succeeded" ? { exitCode: 0 } : {}),
    ...(state === "running" ? {} : { finishedAt: "2026-01-01T00:00:05.000Z" }),
    ...(tail !== undefined ? { tail } : {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("node operator services: commands", () => {
  it("starts on the live session at Full control and resolves on its exec.started", async () => {
    const s = setup();
    const started = s.services.startCommand(startArgs);
    expect(s.sent[0]).toMatchObject({
      frame: { type: "exec.start", commandId: COMMAND, command: "nvidia-smi", timeoutMs: 60_000 },
      guard: { connectionGeneration: 3, requireFullTrust: true },
    });
    expect(s.tracker.commandsOnNode("node-1").map((entry) => entry.commandId)).toEqual([COMMAND]);
    const frame = {
      type: "exec.started" as const,
      commandId: COMMAND,
      startedAt: "2026-01-01T00:00:00.000Z",
      endsBy: "2026-01-01T00:01:00.000Z",
    };
    // Another node, an older session or another user's session cannot answer it.
    await s.handlers["exec.started"]?.(ref({ nodeId: "node-2" }), frame);
    await s.handlers["exec.started"]?.(ref({ connectionGeneration: 2 }), frame);
    await s.handlers["exec.started"]?.(ref({ userId: "user-2" }), frame);
    await s.handlers["exec.started"]?.(ref(), frame);
    await expect(started).resolves.toEqual({
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      endsBy: new Date("2026-01-01T00:01:00.000Z"),
    });
    expect(s.tracker.get(COMMAND)?.endsBy).toBe(Date.parse("2026-01-01T00:01:00.000Z"));
    // A released wsmp says nothing about how it ran: nothing is written.
    expect(db.client.nodeCommand.updateMany).not.toHaveBeenCalled();
  });

  it("records how the command ran on its own running row, once", async () => {
    const s = setup();
    const started = s.services.startCommand(startArgs);
    await s.handlers["exec.started"]?.(ref(), {
      type: "exec.started",
      commandId: COMMAND,
      startedAt: "2026-01-01T00:00:00.000Z",
      endsBy: "2026-01-01T00:01:00.000Z",
      ranWith: { shell: "pwsh", mode: "shell" },
    });
    await expect(started).resolves.toEqual({
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      endsBy: new Date("2026-01-01T00:01:00.000Z"),
      ranWith: { shell: "pwsh", mode: "shell" },
    });
    expect(db.client.nodeCommand.updateMany).toHaveBeenCalledWith({
      where: { id: COMMAND, nodeId: "node-1", userId: "user-1", ranMode: null },
      data: { ranMode: "shell", ranShell: "pwsh" },
    });
  });

  it("answers without ranWith when it could not be recorded", async () => {
    const s = setup();
    db.client.nodeCommand.updateMany.mockResolvedValueOnce({ count: 0 });
    const started = s.services.startCommand(startArgs);
    await s.handlers["exec.started"]?.(ref(), {
      type: "exec.started",
      commandId: COMMAND,
      startedAt: "2026-01-01T00:00:00.000Z",
      endsBy: "2026-01-01T00:01:00.000Z",
      ranWith: { shell: null, mode: "direct" },
    });
    await expect(started).resolves.toEqual({
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      endsBy: new Date("2026-01-01T00:01:00.000Z"),
    });
  });

  it("preserves the exec.rejected reason with a fixed message, including offline or Relay nodes", async () => {
    const s = setup();
    const started = s.services.startCommand(startArgs);
    await s.handlers["exec.rejected"]?.(ref(), {
      type: "exec.rejected",
      commandId: COMMAND,
      reason: "bad_cwd",
    });
    await expect(started).rejects.toMatchObject({
      code: "rejected",
      nodeReason: "bad_cwd",
      message: "The node did not start the command (rejected).",
    });
    expect(s.tracker.size).toBe(0);

    s.session.trust = "relay";
    await expect(s.services.startCommand(startArgs)).rejects.toBeInstanceOf(NodeCommandStartError);
    s.session.online = false;
    await expect(s.services.startCommand(startArgs)).rejects.toMatchObject({
      code: "not_delivered",
    });
    expect(s.types()).toEqual(["exec.start"]);
  });

  it("times out without an answer and cancels a start that may land late", async () => {
    vi.useFakeTimers();
    const s = setup({ startTimeoutMs: 15_000 });
    const started = s.services.startCommand(startArgs);
    const failed = expect(started).rejects.toMatchObject({ code: "no_answer" });
    await vi.advanceTimersByTimeAsync(15_000);
    await failed;
    expect(s.types()).toEqual(["exec.start", "exec.cancel"]);
    // A late answer resolves nothing, and the cancel goes out again: the node only now
    // knows the command (its first cancel was ignored there).
    await s.handlers["exec.started"]?.(ref(), {
      type: "exec.started",
      commandId: COMMAND,
      startedAt: "2026-01-01T00:00:00.000Z",
      endsBy: "2026-01-01T00:01:00.000Z",
    });
    expect(s.types()).toEqual(["exec.start", "exec.cancel", "exec.cancel"]);
  });

  it("fails a start on its own session's disconnect only", async () => {
    const s = setup();
    const started = s.services.startCommand(startArgs);
    let settled = false;
    started.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    // A late notice about an earlier session.
    s.handlers.nodeDisconnected?.(ref({ connectionGeneration: 2 }));
    await Promise.resolve();
    expect(settled).toBe(false);
    s.handlers.nodeDisconnected?.(ref());
    await expect(started).rejects.toMatchObject({ code: "disconnected" });
    // The node may have started it: the cancel goes out when it is back.
    expect(s.tracker.get(COMMAND)?.cancelRequested).toBe(true);
    s.sent.length = 0;
    await s.handlers.nodeReady?.(ref({ connectionGeneration: 4 }));
    expect(s.types()).toEqual(["exec.cancel"]);
  });

  it("answers null for an offline node without sending anything", async () => {
    const s = setup();
    s.session.online = false;
    await expect(
      s.services.pollCommand({ ...startArgs, waitMs: 0, cancel: false }),
    ).resolves.toBeNull();
    expect(s.sent).toHaveLength(0);
  });

  it("polls once and maps the node's status (output is the tail, '' when absent)", async () => {
    const s = setup();
    const polled = s.services.pollCommand({ ...startArgs, waitMs: 0, cancel: false });
    expect(s.sent[0]).toMatchObject({
      frame: { type: "exec.poll", commandId: COMMAND, tailBytes: 64 * 1024 },
      guard: { connectionGeneration: 3 },
    });
    expect(s.sent[0]?.guard?.requireFullTrust).toBeUndefined();
    // An older session's answer is not this poll's.
    await s.handlers["exec.status"]?.(ref({ connectionGeneration: 2 }), status("running", "old"));
    await s.handlers["exec.status"]?.(ref(), status("running"));
    await expect(polled).resolves.toEqual({ state: "RUNNING", output: "" });
  });

  it("removes product credentials and terminal sequences from the output", async () => {
    const nodeCredential = generateProductCredentialSecret("nodeCredential");
    const apiKey = generateProductCredentialSecret("apiKey");
    const s = setup();
    const polled = s.services.pollCommand({ ...startArgs, waitMs: 0, cancel: false });
    await s.handlers["exec.status"]?.(
      ref(),
      status("running", `\u001b[1mcred=${nodeCredential}\u001b[0m\nAuthorization: ${apiKey} ok\n`),
    );
    const answer = await polled;
    expect(answer?.output).toBe("cred=[redacted]\nAuthorization: [redacted] ok\n");
    expect(answer?.output).not.toContain(nodeCredential);
    expect(answer?.output).not.toContain(apiKey);
  });

  it("waits for the end, answering at once when it arrives before waitMs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T12:00:00.000Z"));
    const s = setup();
    const polled = s.services.pollCommand({ ...startArgs, waitMs: 30_000, cancel: false });
    await s.handlers["exec.status"]?.(ref(), status("running", "1"));
    await vi.advanceTimersByTimeAsync(10_000);
    await s.handlers["exec.status"]?.(ref(), status("succeeded", "done\n"));
    await expect(polled).resolves.toEqual({
      state: "SUCCEEDED",
      exitCode: 0,
      output: "done\n",
      // When the end reached the server, not the node's own clock.
      finishedAt: new Date("2026-03-01T12:00:10.000Z"),
    });
    // The handler records the end too, outside the poll's request: that request may already
    // be aborted (a narrowed or revoked credential), and its fenced write would be refused.
    expect(db.client.nodeCommand.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: expect.any(String), state: "RUNNING" }),
      }),
    );
  });

  it("polls again at waitMs for a command still running and answers its latest output", async () => {
    vi.useFakeTimers();
    const s = setup();
    const polled = s.services.pollCommand({ ...startArgs, waitMs: 2_000, cancel: false });
    await s.handlers["exec.status"]?.(ref(), status("running", "a"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.types()).toEqual(["exec.poll", "exec.poll"]);
    await s.handlers["exec.status"]?.(ref(), status("running", "ab"));
    await expect(polled).resolves.toMatchObject({ state: "RUNNING", output: "ab" });
  });

  it("answers the latest status (or null) when the node does not answer a poll", async () => {
    vi.useFakeTimers();
    const s = setup({ pollAnswerTimeoutMs: 5_000 });
    const silent = s.services.pollCommand({ ...startArgs, waitMs: 0, cancel: false });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(silent).resolves.toBeNull();
  });

  it("cancels: exec.cancel then exec.poll, answered by the command's end", async () => {
    const s = setup();
    const cancelled = s.services.pollCommand({ ...startArgs, waitMs: 0, cancel: true });
    expect(s.types()).toEqual(["exec.cancel", "exec.poll"]);
    await s.handlers["exec.status"]?.(ref(), status("cancelled", "partial"));
    await expect(cancelled).resolves.toMatchObject({ state: "CANCELLED", output: "partial" });
  });

  it("keeps a cancel asked while the node is offline and sends it when the node is back", async () => {
    const s = setup();
    s.session.online = false;
    await expect(
      s.services.pollCommand({
        ...startArgs,
        waitMs: 0,
        cancel: true,
        endsBy: new Date(Date.now() + 60_000),
      }),
    ).resolves.toBeNull();
    expect(s.tracker.get(COMMAND)).toMatchObject({ nodeId: "node-1", cancelRequested: true });
    s.session.online = true;
    s.session.connectionGeneration = 4;
    await s.handlers.nodeReady?.(ref({ connectionGeneration: 4 }));
    expect(s.sent.map((entry) => entry.frame)).toEqual([
      { type: "exec.cancel", commandId: COMMAND },
    ]);
  });

  it("sends a cancel again once the node starts a command it reached before exec.start", async () => {
    const s = setup();
    // A revocation found the row and cancelled before the start went out (the node ignored it).
    s.tracker.cancel({ commandId: COMMAND, nodeId: "node-1", userId: "user-1", endsBy: 0 });
    const started = s.services.startCommand(startArgs);
    expect(s.types()).toEqual(["exec.cancel", "exec.start"]);
    await s.handlers["exec.started"]?.(ref(), {
      type: "exec.started",
      commandId: COMMAND,
      startedAt: "2026-01-01T00:00:00.000Z",
      endsBy: "2026-01-01T00:01:00.000Z",
    });
    await started;
    expect(s.sent.at(-1)).toEqual({
      nodeId: "node-1",
      frame: { type: "exec.cancel", commandId: COMMAND },
      guard: { connectionGeneration: 3, userId: "user-1", ownerCheck: "command_cancel" },
    });
  });

  it("does not cancel a started command nobody asked to cancel", async () => {
    const s = setup();
    const started = s.services.startCommand(startArgs);
    await s.handlers["exec.started"]?.(ref(), {
      type: "exec.started",
      commandId: COMMAND,
      startedAt: "2026-01-01T00:00:00.000Z",
      endsBy: "2026-01-01T00:01:00.000Z",
    });
    await started;
    expect(s.types()).toEqual(["exec.start"]);
  });

  it("ends a poll on its own session's disconnect with what it had", async () => {
    const s = setup();
    const polled = s.services.pollCommand({ ...startArgs, waitMs: 30_000, cancel: false });
    await s.handlers["exec.status"]?.(ref(), status("running", "so far"));
    s.handlers.nodeDisconnected?.(ref({ connectionGeneration: 2 }));
    s.handlers.nodeDisconnected?.(ref());
    await expect(polled).resolves.toMatchObject({ state: "RUNNING", output: "so far" });
  });

  it("puts the end on the server's clock: its start plus the run time the node measured", async () => {
    const s = setup();
    s.tracker.track({ commandId: COMMAND, nodeId: "node-1", userId: "user-1", endsBy: 0 });
    // The server started it at 10:00:00; the node's clock is an hour behind.
    db.client.nodeCommand.findFirst.mockResolvedValueOnce({
      id: COMMAND,
      nodeId: "node-1",
      userId: "user-1",
      actor: "AGENT",
      agentTokenId: "token-1",
      mcpGrantId: null,
      subject: "hmac-sha256:00 cmd",
      state: "RUNNING",
      exitCode: null,
      startedAt: new Date("2026-01-01T10:00:00.000Z"),
      endsBy: new Date("2026-01-01T10:01:00.000Z"),
      finishedAt: null,
    });
    await s.handlers["exec.status"]?.(ref(), {
      ...status("succeeded"),
      startedAt: "2026-01-01T09:00:00.100Z",
      finishedAt: "2026-01-01T09:00:00.340Z",
    });
    expect(db.tx.nodeCommand.updateMany).toHaveBeenCalledWith({
      where: { id: COMMAND, state: "RUNNING" },
      data: expect.objectContaining({ finishedAt: new Date("2026-01-01T10:00:00.240Z") }),
    });
  });

  it("records an end nobody polled for, on the reporting node's own row", async () => {
    const s = setup();
    s.tracker.track({ commandId: COMMAND, nodeId: "node-1", userId: "user-1", endsBy: 0 });
    db.client.nodeCommand.findFirst.mockResolvedValueOnce({
      id: COMMAND,
      nodeId: "node-1",
      userId: "user-1",
      actor: "AGENT",
      agentTokenId: "token-1",
      mcpGrantId: null,
      subject: "hmac-sha256:00 nvidia-smi",
      state: "RUNNING",
      exitCode: null,
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      endsBy: new Date("2026-01-01T00:01:00.000Z"),
      finishedAt: null,
    });
    await s.handlers["exec.status"]?.(ref(), status("cancelled", "secret output"));
    expect(db.client.nodeCommand.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: COMMAND, nodeId: "node-1", userId: "user-1", state: "RUNNING" },
      }),
    );
    expect(db.tx.nodeCommand.updateMany).toHaveBeenCalledWith({
      where: { id: COMMAND, state: "RUNNING" },
      data: expect.objectContaining({ state: "CANCELLED" }),
    });
    expect(JSON.stringify(db.tx.nodeAuditEvent.create.mock.calls)).not.toContain("secret output");
    expect(s.tracker.size).toBe(0);
  });
});

describe("node operator services: overdue command recovery", () => {
  const now = Date.parse("2026-01-01T01:00:00.000Z");
  const row = (id = COMMAND) => ({
    id,
    nodeId: "node-1",
    userId: "user-1",
    actor: "AGENT" as const,
    agentTokenId: "token-1",
    mcpGrantId: null,
    subject: "hmac-sha256:00 command",
    state: "RUNNING" as const,
    exitCode: null,
    startedAt: new Date(now - NODE_COMMAND_TRACK_GRACE_MS - 60_000),
    endsBy: new Date(now - NODE_COMMAND_TRACK_GRACE_MS),
    finishedAt: null,
    ranMode: null,
    ranShell: null,
  });
  const overduePage = (rows = [row()]) => {
    db.client.nodeCommand.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
  };

  it("recovers a failed unsolicited final write by polling the overdue RUNNING row", async () => {
    const s = setup();
    const command = row();
    s.tracker.track({
      commandId: COMMAND,
      nodeId: command.nodeId,
      userId: command.userId,
      endsBy: command.endsBy.getTime(),
    });
    db.client.nodeCommand.findFirst.mockResolvedValueOnce(command);
    db.tx.nodeCommand.updateMany.mockRejectedValueOnce(new Error("write unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await s.handlers["exec.status"]?.(ref(), status("succeeded"));
      expect(s.tracker.size).toBe(0);
      expect(db.tx.nodeAuditEvent.create).not.toHaveBeenCalled();
      overduePage();
      const recovery = s.tracker.sweep(now);
      await new Promise((resolve) => setImmediate(resolve));
      expect(s.types()).toEqual(["exec.poll"]);
      await s.handlers["exec.status"]?.(ref(), status("succeeded"));
      await expect(recovery).resolves.toBe(0);
      expect(db.tx.nodeCommand.updateMany).toHaveBeenCalledTimes(2);
      expect(db.tx.nodeAuditEvent.create).toHaveBeenCalledOnce();
      expect(db.tx.nodeCommand.updateMany).toHaveBeenLastCalledWith({
        where: { id: COMMAND, state: "RUNNING" },
        data: expect.objectContaining({ state: "SUCCEEDED", exitCode: 0 }),
      });
      expect(db.client.nodeCommand.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { state: "RUNNING", endsBy: { lte: command.endsBy } },
          take: NODE_COMMAND_RECOVERY_PAGE,
        }),
      );
    } finally {
      error.mockRestore();
    }
  });

  it.each(["running", "unknown"] as const)(
    "handles an overdue poll answered %s without guessing its outcome",
    async (state) => {
      const s = setup();
      overduePage();
      const recovery = s.tracker.sweep(now);
      await new Promise((resolve) => setImmediate(resolve));
      await s.handlers["exec.status"]?.(ref(), { type: "exec.status", commandId: COMMAND, state });
      await recovery;
      if (state === "running") {
        expect(db.tx.nodeCommand.updateMany).not.toHaveBeenCalled();
      } else {
        expect(db.tx.nodeCommand.updateMany).toHaveBeenCalledWith({
          where: { id: COMMAND, state: "RUNNING" },
          data: expect.objectContaining({ state: "UNKNOWN" }),
        });
      }
    },
  );

  it("settles an overdue command as UNKNOWN when its node is gone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const s = setup();
    s.session.online = false;
    overduePage();
    await s.tracker.sweep(now);
    expect(db.client.node.findFirst).toHaveBeenCalledWith({
      where: {
        id: "node-1",
        userId: "user-1",
        connection: "ONLINE",
        OR: [{ lastHeartbeatAt: null }, { lastHeartbeatAt: { gte: new Date(now - 3 * 60_000) } }],
      },
      select: { id: true },
    });
    expect(s.types()).toEqual([]);
    expect(db.tx.nodeCommand.updateMany).toHaveBeenCalledWith({
      where: { id: COMMAND, state: "RUNNING" },
      data: expect.objectContaining({ state: "UNKNOWN" }),
    });
  });

  it.each([false, true])(
    "keeps an overdue command retryable when its node is live on another replica (local session: %s)",
    async (localSession) => {
      const s = setup();
      s.session.online = localSession;
      if (localSession) s.session.userId = "another-user";
      db.client.node.findFirst.mockResolvedValueOnce({ id: "node-1" });
      overduePage();
      await s.tracker.sweep(now);
      expect(db.client.node.findFirst).toHaveBeenCalledOnce();
      expect(s.types()).toEqual([]);
      expect(db.tx.nodeCommand.updateMany).not.toHaveBeenCalled();
      expect(db.tx.nodeAuditEvent.create).not.toHaveBeenCalled();
    },
  );

  it("keeps an overdue row retryable when a connected node does not answer", async () => {
    vi.useFakeTimers();
    const s = setup({ pollAnswerTimeoutMs: 10 });
    overduePage();
    const recovery = s.tracker.sweep(now);
    await vi.advanceTimersByTimeAsync(20);
    await recovery;
    expect(s.types()).toEqual(["exec.poll"]);
    expect(db.tx.nodeCommand.updateMany).not.toHaveBeenCalled();
  });

  it("bounds each recovery pass, skips failed rows independently and advances beyond unresponsive rows", async () => {
    const s = setup();
    const rows = Array.from({ length: NODE_COMMAND_RECOVERY_PAGE }, (_, index) =>
      row(`cmd-${String(index).padStart(3, "0")}`),
    );
    const reconcile = vi
      .fn(async () => undefined)
      .mockRejectedValueOnce(new Error("transient failure"));
    s.tracker.setCommandReconciler(reconcile);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      overduePage(rows);
      await s.tracker.sweep(now);
      expect(reconcile).toHaveBeenCalledTimes(NODE_COMMAND_RECOVERY_PAGE);
      overduePage([]);
      await s.tracker.sweep(now);
      expect(db.client.nodeCommand.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { gt: rows.at(-1)?.id } }),
          take: NODE_COMMAND_RECOVERY_PAGE,
        }),
      );
      overduePage([]);
      await s.tracker.sweep(now);
      expect(db.client.nodeCommand.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { state: "RUNNING", endsBy: { lte: row().endsBy } },
        }),
      );
      expect(error).toHaveBeenCalledWith(
        "[relay] overdue node command reconciliation failed",
        "Error",
      );
    } finally {
      error.mockRestore();
    }
  });
});

describe("node operator services: command tracking", () => {
  it("ends a banned user's commands at once and resends to an offline node when it is back", async () => {
    const s = setup();
    void s.services.startCommand(startArgs).catch(() => undefined);
    s.sent.length = 0;
    s.session.online = false;
    expect(s.tracker.cancelForUser("user-1")).toBe(1);
    expect(s.tracker.cancelForUser("user-2")).toBe(0);
    s.session.online = true;
    s.tracker.nodeReady("node-1");
    expect(s.types()).toEqual(["exec.cancel"]);
    expect(db.client.nodeCommand.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-1", state: "RUNNING" } }),
    );
  });

  it("ends the commands of revoked credentials from their rows", async () => {
    const s = setup();
    db.client.nodeCommand.findMany.mockResolvedValueOnce([
      { id: COMMAND, nodeId: "node-1", userId: "user-1", endsBy: new Date(Date.now() + 60_000) },
    ]);
    await expect(
      s.tracker.cancelForCredentials({ userId: "user-1", credentialIds: ["token-1", "grant-1"] }),
    ).resolves.toBe(1);
    expect(db.client.nodeCommand.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "user-1",
          state: "RUNNING",
          OR: [
            { agentTokenId: { in: ["token-1", "grant-1"] } },
            { mcpGrantId: { in: ["token-1", "grant-1"] } },
          ],
        },
      }),
    );
    expect(s.sent.map((entry) => entry.frame)).toEqual([
      { type: "exec.cancel", commandId: COMMAND },
    ]);
  });

  it("does not cancel commands when an unrelated scope was removed", async () => {
    const s = setup();
    await expect(
      s.tracker.cancelForNarrowedCredential({
        userId: "user-1",
        credentialIds: ["token-1"],
        access: { scopes: ["read", "commands"], nodeIds: null },
      }),
    ).resolves.toBe(0);
    expect(db.client.nodeCommand.findMany).not.toHaveBeenCalled();
    expect(s.types()).toEqual([]);
  });

  it.each([false, true])(
    "cancels commands only outside the new access (commands removed: %s)",
    async (removedScope) => {
      const s = setup();
      db.client.nodeCommand.findMany.mockResolvedValueOnce([
        { id: COMMAND, nodeId: "node-1", userId: "user-1", endsBy: new Date(Date.now() + 60_000) },
      ]);
      await expect(
        s.tracker.cancelForNarrowedCredential({
          userId: "user-1",
          credentialIds: ["token-1"],
          access: {
            scopes: removedScope ? ["read"] : ["read", "commands"],
            nodeIds: ["keep-node"],
          },
        }),
      ).resolves.toBe(1);
      expect(db.client.nodeCommand.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            userId: "user-1",
            state: "RUNNING",
            OR: [{ agentTokenId: { in: ["token-1"] } }, { mcpGrantId: { in: ["token-1"] } }],
            ...(removedScope ? {} : { nodeId: { notIn: ["keep-node"] } }),
          },
        }),
      );
      expect(s.types()).toEqual(["exec.cancel"]);
    },
  );

  it("the sweep cancels only commands on nodes removed from each live grant", async () => {
    const s = setup();
    const now = Date.now();
    const rows = [
      { id: "keep", nodeId: "keep-node", agentTokenId: "token-1", mcpGrantId: null },
      { id: "removed", nodeId: "node-1", agentTokenId: "token-1", mcpGrantId: null },
      { id: "oauth", nodeId: "node-1", agentTokenId: null, mcpGrantId: "grant-1" },
    ].map((row) => ({ ...row, userId: "user-1", endsBy: new Date(now + 60_000) }));
    db.client.nodeCommand.findMany.mockResolvedValueOnce(rows);
    db.client.agentToken.findMany.mockResolvedValueOnce([
      {
        id: "token-1",
        userId: "user-1",
        grant: { allNodes: false, Nodes: [{ nodeId: "keep-node" }] },
      },
    ]);
    db.client.mcpGrant.findMany.mockResolvedValueOnce([
      { id: "grant-1", userId: "user-1", allNodes: true, Nodes: [] },
    ]);
    db.client.user.findMany.mockResolvedValueOnce([
      { id: "user-1", banned: false, banExpires: null, deletionRequestedAt: null },
    ]);
    await expect(s.tracker.sweep(now)).resolves.toBe(1);
    expect(s.sent.map((entry) => entry.frame)).toEqual([
      { type: "exec.cancel", commandId: "removed" },
    ]);
    expect(db.client.agentToken.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ grant: { revokedAt: null, scopes: { has: "COMMANDS" } } }),
      }),
    );
    expect(db.client.mcpGrant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ scopes: { has: "COMMANDS" } }) }),
    );
  });

  it("the sweep ends a no-expiry token's running command only while no-expiry tokens are off", async () => {
    const now = Date.now();
    const sweepWith = async (allow: boolean, tokenExpiresAt: Date | null) => {
      const s = setup();
      db.client.nodeCommand.findMany.mockResolvedValueOnce([
        {
          id: "cmd",
          nodeId: "node-1",
          agentTokenId: "token-1",
          mcpGrantId: null,
          userId: "user-1",
          endsBy: new Date(now + 60_000),
        },
      ]);
      // Returned even while off: the verdict must not trust the SQL filter alone.
      db.client.agentToken.findMany.mockImplementationOnce((async () => {
        policy.env.WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY = allow;
        return [
          {
            id: "token-1",
            userId: "user-1",
            expiresAt: tokenExpiresAt,
            grant: { allNodes: true, Nodes: [] },
          },
        ];
      }) as never);
      db.client.user.findMany.mockResolvedValueOnce([
        { id: "user-1", banned: false, banExpires: null, deletionRequestedAt: null },
      ]);
      const cancelled = await s.tracker.sweep(now);
      const calls = db.client.agentToken.findMany.mock.calls as unknown as Array<
        [{ where?: { OR?: unknown } }]
      >;
      return {
        cancelled,
        sent: s.sent.map((entry) => entry.frame),
        or: calls.at(-1)?.[0]?.where?.OR,
      };
    };
    try {
      const on = await sweepWith(true, null);
      expect(on.cancelled).toBe(0);
      expect(on.or).toEqual([{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }]);
      // The flag turns off while the token read is pending: the command is still ended.
      const off = await sweepWith(false, null);
      expect(off.cancelled).toBe(1);
      expect(off.sent).toEqual([{ type: "exec.cancel", commandId: "cmd" }]);
      policy.env.WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY = false;
      const offQuery = await sweepWith(false, null);
      expect(offQuery.or).toEqual([{ expiresAt: { gt: expect.any(Date) } }]);
      // A dated token keeps running with the flag off.
      expect((await sweepWith(false, new Date(now + 86_400_000))).cancelled).toBe(0);
    } finally {
      policy.env.WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY = true;
    }
  });

  it("sweeps commands whose token expired or whose owner is banned, and keeps live ones", async () => {
    const s = setup();
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const row = (id: string, extra: Record<string, unknown>) => ({
      id,
      nodeId: "node-1",
      userId: "user-1",
      endsBy: new Date(now + 60_000),
      agentTokenId: null,
      mcpGrantId: null,
      ...extra,
    });
    db.client.nodeCommand.findMany.mockResolvedValueOnce([
      row("live", { agentTokenId: "token-live" }),
      row("expired", { agentTokenId: "token-gone" }),
      row("grant", { mcpGrantId: "grant-gone" }),
      row("person", {}),
      row("banned", { userId: "user-banned", nodeId: "node-banned" }),
    ]);
    db.client.agentToken.findMany.mockResolvedValueOnce([
      { id: "token-live", userId: "user-1", grant: { allNodes: true, Nodes: [] } },
    ]);
    db.client.mcpGrant.findMany.mockResolvedValueOnce([]);
    db.client.user.findMany.mockResolvedValueOnce([
      { id: "user-1", banned: false, banExpires: null, deletionRequestedAt: null },
      { id: "user-banned", banned: true, banExpires: null, deletionRequestedAt: null },
    ]);
    await expect(s.tracker.sweep(now)).resolves.toBe(3);
    expect(s.sent.map((entry) => entry.frame)).toEqual([
      { type: "exec.cancel", commandId: "expired" },
      { type: "exec.cancel", commandId: "grant" },
      { type: "exec.cancel", commandId: "banned" },
    ]);
  });

  it("reads the sweep's rows in pages by id", async () => {
    const s = setup();
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `cmd-${String(from + index).padStart(4, "0")}`,
        nodeId: "node-1",
        userId: "user-1",
        endsBy: new Date(now + 60_000),
        agentTokenId: "token-gone",
        mcpGrantId: null,
      }));
    db.client.nodeCommand.findMany
      .mockResolvedValueOnce(page(0, NODE_COMMAND_SWEEP_PAGE))
      .mockResolvedValueOnce(page(NODE_COMMAND_SWEEP_PAGE, 3));
    const owner = { id: "user-1", banned: false, banExpires: null, deletionRequestedAt: null };
    db.client.user.findMany.mockResolvedValueOnce([owner]).mockResolvedValueOnce([owner]);
    await expect(s.tracker.sweep(now)).resolves.toBe(NODE_COMMAND_SWEEP_PAGE + 3);
    const calls = db.client.nodeCommand.findMany.mock.calls as unknown as Array<
      [{ take: number; orderBy: unknown; cursor?: unknown; skip?: number }]
    >;
    expect(calls).toHaveLength(3);
    expect(calls[0]?.[0]).toMatchObject({ take: NODE_COMMAND_SWEEP_PAGE, orderBy: { id: "asc" } });
    expect(calls[0]?.[0].cursor).toBeUndefined();
    expect(calls[1]?.[0]).toMatchObject({
      cursor: { id: `cmd-${String(NODE_COMMAND_SWEEP_PAGE - 1).padStart(4, "0")}` },
      skip: 1,
    });
  });
});

describe("node operator services: terminal tickets", () => {
  it("mints a ticket for a live node at Full control and refuses otherwise", async () => {
    const s = setup();
    const ticket = await s.services.openTerminalTicket({
      userId: "user-1",
      sessionId: "session-1",
      nodeId: "node-1",
      cols: 80,
      rows: 24,
      typedCommand: "nvidia-smi",
    });
    expect(
      s.tickets.redeem({ userId: "user-1", sessionId: "session-1", ticket: ticket.ticket }),
    ).toEqual({ kind: "open", nodeId: "node-1", terminalId: ticket.terminalId, shell: null });
    s.session.trust = "relay";
    await expect(
      s.services.openTerminalTicket({
        userId: "user-1",
        sessionId: "session-1",
        nodeId: "node-1",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toMatchObject({ data: { reason: "trust_relay" } });
    s.session.online = false;
    await expect(
      s.services.openTerminalTicket({
        userId: "user-1",
        sessionId: "session-1",
        nodeId: "node-1",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toMatchObject({ data: { reason: "node_offline" } });
    // Nothing about a terminal ticket goes to the node.
    expect(s.sent).toHaveLength(0);
  });

  it("mints no ticket while browser terminals are off on the node", async () => {
    const s = setup();
    s.session.browserTerminals = false;
    const open = () =>
      s.services.openTerminalTicket({
        userId: "user-1",
        sessionId: "session-1",
        nodeId: "node-1",
        cols: 80,
        rows: 24,
        typedCommand: "nvidia-smi",
      });
    await expect(open()).rejects.toMatchObject({
      code: "CONFLICT",
      data: { reason: "browser_terminals_off", subjectId: "node-1" },
    });
    expect(s.tickets.size).toBe(0);
    s.session.browserTerminals = true;
    await expect(open()).resolves.toMatchObject({ ticket: expect.any(String) });
  });

  it("binds only a shell the node advertised", async () => {
    const s = setup();
    const open = (shell: string) =>
      s.services.openTerminalTicket({
        userId: "user-1",
        sessionId: "session-1",
        nodeId: "node-1",
        cols: 80,
        rows: 24,
        shell,
      });
    // A Unix node advertises none: no shell can be named.
    await expect(open("cmd")).rejects.toMatchObject({ data: { reason: "shell_unavailable" } });
    s.session.terminalShells = ["pwsh", "cmd", "wsl:Ubuntu"];
    await expect(open("powershell")).rejects.toMatchObject({
      data: { reason: "shell_unavailable" },
    });
    const ticket = await open("wsl:Ubuntu");
    expect(
      s.tickets.redeem({ userId: "user-1", sessionId: "session-1", ticket: ticket.ticket }),
    ).toMatchObject({ kind: "open", shell: "wsl:Ubuntu" });
  });
});

describe("node operator services: the node's owner", () => {
  const REFUSED = "[relay] refused a send to a node of another owner";
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it("never starts a command on a node of another owner", async () => {
    const s = setup();
    s.session.userId = "user-2";
    await expect(s.services.startCommand(startArgs)).rejects.toMatchObject({
      code: "not_delivered",
    });
    expect(s.port.sendToNode).not.toHaveBeenCalled();
    expect(s.tracker.size).toBe(0);
    // The class only: never the command, its id or the node.
    expect(warn.mock.calls).toEqual([[REFUSED, "command"]]);
  });

  it("pins exec.start to the command's owner", async () => {
    const s = setup();
    void s.services.startCommand(startArgs).catch(() => undefined);
    expect(s.sent[0]?.guard).toMatchObject({ userId: "user-1", requireFullTrust: true });
  });

  it("never polls or cancels a command on a node of another owner", async () => {
    const s = setup();
    s.session.userId = "user-2";
    await expect(
      s.services.pollCommand({ ...startArgs, waitMs: 0, cancel: false }),
    ).resolves.toBeNull();
    await expect(
      s.services.pollCommand({ ...startArgs, waitMs: 0, cancel: true }),
    ).resolves.toBeNull();
    // The cancel is remembered for the owner's own node, but nothing reached this one.
    expect(s.sent).toHaveLength(0);
    expect(warn.mock.calls).toEqual([
      [REFUSED, "command_poll"],
      [REFUSED, "command_poll"],
    ]);
  });

  it("pins exec.poll and exec.cancel to the command's owner", async () => {
    const s = setup();
    void s.services.pollCommand({ ...startArgs, waitMs: 0, cancel: true });
    expect(s.sent.map((entry) => [entry.frame.type, entry.guard?.userId])).toEqual([
      ["exec.cancel", "user-1"],
      ["exec.poll", "user-1"],
    ]);
  });

  it("does not let another user's cancel take over a tracked command", () => {
    const s = setup();
    s.tracker.track({ commandId: COMMAND, nodeId: "node-1", userId: "user-1", endsBy: 0 });
    expect(
      s.tracker.cancel({ commandId: COMMAND, nodeId: "node-1", userId: "user-2", endsBy: 0 }),
    ).toBe(false);
    expect(s.tracker.get(COMMAND)).toMatchObject({ userId: "user-1", cancelRequested: false });
    expect(s.sent).toHaveLength(0);
  });

  it("mints no terminal ticket for a node of another owner", async () => {
    const s = setup();
    s.session.userId = "user-2";
    await expect(
      s.services.openTerminalTicket({
        userId: "user-1",
        sessionId: "session-1",
        nodeId: "node-1",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(s.tickets.size).toBe(0);
    expect(warn.mock.calls).toEqual([[REFUSED, "terminal_ticket"]]);
  });
});

describe("command output credential prefixes", () => {
  it("equal the product credential prefixes, so every minted secret is removed", () => {
    expect([...CLI_OUTPUT_CREDENTIAL_PREFIXES].sort()).toEqual(
      Object.values(PRODUCT_CREDENTIAL_PREFIXES).sort(),
    );
  });
});

describe("durable node command cancel replay", () => {
  it("persists cancelRequestedAt and replays durable cancels on nodeReady after restart", async () => {
    const sent: Array<{ nodeId: string; frame: unknown }> = [];
    const relay = {
      sendToNode: vi.fn((nodeId: string, frame: unknown) => {
        sent.push({ nodeId, frame });
        return true;
      }),
    };
    const tracker = new NodeCommandTracker(relay, () => Date.parse("2026-12-06T00:00:00.000Z"));
    tracker.cancel({
      commandId: "cmd-durable-1",
      nodeId: "node-1",
      userId: "user-1",
      endsBy: Date.parse("2026-12-06T00:05:00.000Z"),
    });
    expect(db.client.nodeCommand.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "cmd-durable-1",
          nodeId: "node-1",
          userId: "user-1",
          state: "RUNNING",
          cancelRequestedAt: null,
        }),
        data: { cancelRequestedAt: new Date("2026-12-06T00:00:00.000Z") },
      }),
    );

    // Fresh tracker after restart replays durable RUNNING + cancelRequestedAt rows on nodeReady.
    const freshTracker = new NodeCommandTracker(relay, () =>
      Date.parse("2026-12-06T00:01:00.000Z"),
    );
    db.client.nodeCommand.findMany.mockResolvedValueOnce([
      {
        id: "cmd-durable-1",
        nodeId: "node-1",
        userId: "user-1",
        endsBy: new Date("2026-12-06T00:05:00.000Z"),
      },
    ]);
    sent.length = 0;
    freshTracker.nodeReady("node-1");
    await vi.waitFor(() =>
      expect(sent).toContainEqual({
        nodeId: "node-1",
        frame: { type: "exec.cancel", commandId: "cmd-durable-1" },
      }),
    );
  });
});
