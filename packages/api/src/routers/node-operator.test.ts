import { createRouterClient, ORPCError } from "@orpc/server";
import type { Session } from "@ws-model-proxy/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";

vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    BETTER_AUTH_URL: "https://proxy.example.com",
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
    WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY: true,
  },
}));
vi.mock("@ws-model-proxy/db", () => ({ default: mockDeep<PrismaClient>() }));
vi.mock("@ws-model-proxy/auth", () => ({ auth: { api: {} } }));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: vi.fn(async () => false),
}));
const notifyQueuedCommand = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../lib/needs-you-mail", () => ({ notifyQueuedCommand }));

import prisma from "@ws-model-proxy/db";
import type { Context, NodeOperatorServices } from "../context";
import type { CallerAuth } from "../contracts/auth-context";
import { UPDATE_ACCESS_CASES, UPDATE_ACCESS_NOW } from "../lib/node-update-access-test-fixture";
import { nodeOperatorRouters } from "./node-operator";

const db = prisma as unknown as ReturnType<typeof mockDeep<PrismaClient>>;

const session = {
  user: {
    id: "owner",
    email: "o@example.test",
    name: "O",
    role: "user",
    emailVerified: true,
    twoFactorEnabled: false,
  },
  session: { id: "sess", userId: "owner", expiresAt: new Date(Date.now() + 60_000) },
} as unknown as Session;

const PERSON: CallerAuth = {
  kind: "cookie_session",
  userId: "owner",
  sessionId: "sess",
  csrfVerified: true,
};
const FULL_AGENT: CallerAuth = {
  kind: "agent_token",
  userId: "owner",
  agentTokenId: "tok1",
  access: {
    scopes: ["read", "pools", "runtimes", "nodes:manage", "commands", "files", "models:test"],
    nodeIds: null,
  },
};
const READ_AGENT: CallerAuth = { ...FULL_AGENT, access: { scopes: ["read"], nodeIds: null } };

function operator(): NodeOperatorServices & {
  openTerminalTicket: ReturnType<typeof vi.fn>;
  startCommand: ReturnType<typeof vi.fn>;
  pollCommand: ReturnType<typeof vi.fn>;
} {
  return {
    openTerminalTicket: vi.fn(async () => ({
      ticket: "ticket-1",
      terminalId: "term-1",
      expiresAt: new Date("2026-10-06T13:00:00Z"),
    })),
    startCommand: vi.fn(async () => ({ startedAt: new Date(), endsBy: new Date() })),
    pollCommand: vi.fn(async () => ({ state: "RUNNING" as const, output: "so far" })),
  };
}

function client(
  auth: CallerAuth,
  nodeOperator?: NodeOperatorServices,
  relayAccess?: () => "full" | "update_only" | null,
) {
  return createRouterClient(nodeOperatorRouters, {
    context: {
      session,
      auth,
      services: { nodeOperator, nodes: { relayAccess } },
    } satisfies Context,
  });
}

const fullNode = {
  id: "node1",
  slug: "box",
  trust: "FULL" as const,
  trustLowerRequestedAt: null,
  connection: "ONLINE" as const,
  commandMaxMs: 3_600_000,
};

/** What a node reports (`features`), with the shells its commands can run in. */
function featuresWith(platform: "linux" | "windows", shells: string[]) {
  return {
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
    launch: { platform, management: ["process", "service"], shells },
  };
}

const startedAt = new Date("2026-10-06T12:00:00Z");
const commandRow = {
  id: "AAAAAAAAAAAAAAAAAAAAAA",
  nodeId: "node1",
  userId: "owner",
  actor: "AGENT" as const,
  agentTokenId: "tok1",
  subject: "hmac-sha256:abc ls",
  state: "RUNNING" as const,
  exitCode: null,
  startedAt,
  endsBy: new Date(startedAt.getTime() + 3_600_000),
  finishedAt: null,
  ranMode: null,
  ranShell: null,
};

const queuedRow = {
  id: "q1",
  nodeId: "node1",
  command: "sudo apt install nvtop",
  note: "needs sudo",
  state: "QUEUED" as const,
  agentTokenId: "tok1",
  mcpGrantId: null,
  createdAt: new Date(),
  expiresAt: new Date(Date.now() + 3_600_000),
  decidedAt: null,
  outcome: null,
};

beforeEach(() => {
  mockReset(db);
  notifyQueuedCommand.mockClear();
  db.$transaction.mockImplementation((async (work: (tx: typeof db) => unknown) =>
    work(db)) as never);
  // The caller's credential and owner are live unless a test says otherwise.
  db.user.findUnique.mockResolvedValue({
    banned: false,
    banExpires: null,
    deletionRequestedAt: null,
  } as never);
  db.agentToken.findFirst.mockResolvedValue({ id: "tok1" } as never);
  db.mcpGrant.findFirst.mockResolvedValue({ id: "grant1" } as never);
});

describe("node commands", () => {
  it.each([PERSON, FULL_AGENT])(
    "refuses update-only commands for $kind before dispatch",
    async (auth) => {
      const ops = operator();
      db.node.findFirst.mockResolvedValue({ ...fullNode, rejectedProtocolVersion: "4.0" } as never);
      await expect(
        client(auth, ops, () => "update_only").commands.run({
          nodeId: "node1",
          command: "ls",
          confirm: "RUN",
        }),
      ).rejects.toMatchObject({
        data: { reason: "upgrade_wsmp" },
        message: expect.stringContaining("wsmp update"),
      });
      expect(ops.startCommand).not.toHaveBeenCalled();
      expect(db.nodeCommand.create).not.toHaveBeenCalled();
    },
  );

  const runInput = { nodeId: "node1", command: "ls -la", confirm: "RUN" as const };

  it.each([
    PERSON,
    FULL_AGENT,
    {
      kind: "oauth_access_token",
      userId: "owner",
      grantId: "grant1",
      access: { scopes: ["read", "commands"], nodeIds: null },
    } satisfies CallerAuth,
  ])("explains an unusable working directory for $kind commands", async (auth) => {
    const ops = operator();
    ops.startCommand.mockRejectedValue({ nodeReason: "bad_cwd" });
    db.node.findFirst.mockResolvedValue({ ...fullNode, rejectedProtocolVersion: "4.0" } as never);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      client(auth, ops, () => "full").commands.run({ ...runInput, cwd: "/missing" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Node box cannot use that working directory: use an absolute path or ~ for an existing, accessible directory on the node. Its home directory must also be available.",
      data: { reason: "bad_cwd", subjectId: "node1" },
    });
    expect(ops.startCommand).toHaveBeenCalledTimes(1);
    expect(ops.startCommand).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/missing" }));
    expect(db.nodeCommand.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ state: "FAILED" }) }),
    );
    expect(db.nodeAuditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ outcome: "failed", reason: "start_failed" }),
      }),
    );
  });

  it("refuses a browser call without the CSRF header (a cross-site form post)", async () => {
    const forged: CallerAuth = { ...PERSON, csrfVerified: false };
    await expect(client(forged, operator()).commands.run(runInput)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      client(forged, operator()).queued.enqueue({ nodeId: "node1", command: "ls", note: "x" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      client(forged, operator()).commands.get({ commandId: commandRow.id, cancel: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.node.findFirst).not.toHaveBeenCalled();
    expect(db.nodeCommand.findFirst).not.toHaveBeenCalled();
  });

  it("audits a command the node never started as failed to start", async () => {
    const ops = operator();
    ops.startCommand.mockRejectedValue(new Error("socket closed"));
    db.node.findFirst.mockResolvedValue(fullNode as never);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    await expect(client(FULL_AGENT, ops).commands.run(runInput)).rejects.toMatchObject({
      data: { reason: "node_offline" },
    });
    expect(db.nodeAuditEvent.create.mock.calls[0]?.[0].data).toMatchObject({
      outcome: "failed",
      reason: "start_failed",
    });
  });

  it("refuses a credential revoked while the command was being recorded, before the node", async () => {
    const ops = operator();
    db.node.findFirst.mockResolvedValue(fullNode as never);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    db.agentToken.findFirst.mockResolvedValue(null);
    await expect(client(FULL_AGENT, ops).commands.run(runInput)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    // Re-read after the row exists, so a later revocation finds the row instead.
    expect(db.nodeCommand.create.mock.invocationCallOrder[0]).toBeLessThan(
      db.agentToken.findFirst.mock.invocationCallOrder[0] ?? 0,
    );
    expect(db.agentToken.findFirst.mock.calls[0]?.[0]?.where).toMatchObject({
      id: "tok1",
      userId: "owner",
      grant: expect.objectContaining({ scopes: { has: "COMMANDS" } }),
      revokedAt: null,
      // No-expiry tokens are live while WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY is on (mocked on).
      OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
    });
    expect(ops.startCommand).not.toHaveBeenCalled();
    expect(db.nodeAuditEvent.create.mock.calls[0]?.[0].data).toMatchObject({
      outcome: "failed",
      reason: "token_inactive",
    });
  });

  it("refuses a no-expiry agent token's command at the re-check while no-expiry tokens are off", async () => {
    const { env } = (await import("@ws-model-proxy/env/server")) as unknown as {
      env: { WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY: boolean };
    };
    const ops = operator();
    db.node.findFirst.mockResolvedValue(fullNode as never);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    // Returned even while off: the final verdict must not trust the SQL filter alone.
    db.agentToken.findFirst.mockResolvedValue({ id: "tok1", expiresAt: null } as never);
    try {
      env.WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY = false;
      await expect(client(FULL_AGENT, ops).commands.run(runInput)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      expect(db.agentToken.findFirst.mock.calls[0]?.[0]?.where).toMatchObject({
        OR: [{ expiresAt: { gt: expect.any(Date) } }],
      });
      expect(ops.startCommand).not.toHaveBeenCalled();
      expect(db.nodeAuditEvent.create.mock.calls[0]?.[0].data).toMatchObject({
        outcome: "failed",
        reason: "token_inactive",
      });
    } finally {
      env.WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY = true;
    }
  });

  it("refuses a command whose owner was banned while it was being recorded", async () => {
    const ops = operator();
    db.node.findFirst.mockResolvedValue(fullNode as never);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    db.user.findUnique.mockResolvedValue({
      banned: true,
      banExpires: null,
      deletionRequestedAt: null,
    } as never);
    await expect(client(PERSON, ops).commands.run(runInput)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(ops.startCommand).not.toHaveBeenCalled();
  });

  it("says a cancel is pending while the node has not ended the command (or is offline)", async () => {
    const ops = operator();
    db.nodeCommand.findFirst.mockResolvedValue(commandRow as never);
    ops.pollCommand.mockResolvedValue(null);
    await expect(
      client(FULL_AGENT, ops).commands.get({ commandId: commandRow.id, cancel: true }),
    ).resolves.toMatchObject({ state: "RUNNING", output: null, cancelRequested: true });
    expect(ops.pollCommand.mock.calls[0]?.[0]).toMatchObject({
      cancel: true,
      endsBy: commandRow.endsBy,
    });
    ops.pollCommand.mockResolvedValue({ state: "CANCELLED", output: "bye" });
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    const ended = await client(FULL_AGENT, ops).commands.get({
      commandId: commandRow.id,
      cancel: true,
    });
    expect(ended).toMatchObject({ state: "CANCELLED" });
    expect(ended).not.toHaveProperty("cancelRequested");
  });

  it("refuses a Read-only agent before anything runs", async () => {
    await expect(client(READ_AGENT, operator()).commands.run(runInput)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(db.nodeCommand.create).not.toHaveBeenCalled();
  });

  it("refuses a Relay-only node (trust_relay), also while a lower is pending", async () => {
    for (const node of [
      { ...fullNode, trust: "RELAY" as const },
      { ...fullNode, trustLowerRequestedAt: new Date() },
    ]) {
      db.node.findFirst.mockResolvedValueOnce(node as never);
      await expect(client(FULL_AGENT, operator()).commands.run(runInput)).rejects.toMatchObject({
        code: "FORBIDDEN",
        data: { reason: "trust_relay" },
      });
    }
    expect(db.nodeCommand.create).not.toHaveBeenCalled();
  });

  it("refuses an offline node and someone else's node", async () => {
    db.node.findFirst.mockResolvedValueOnce({ ...fullNode, connection: "OFFLINE" } as never);
    await expect(client(FULL_AGENT, operator()).commands.run(runInput)).rejects.toMatchObject({
      data: { reason: "node_offline" },
    });
    db.node.findFirst.mockResolvedValueOnce(null);
    await expect(client(FULL_AGENT, operator()).commands.run(runInput)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(db.node.findFirst.mock.calls[1]?.[0]?.where).toEqual({ id: "node1", userId: "owner" });
  });

  it("answers SERVICE_UNAVAILABLE without the relay hooks and records nothing", async () => {
    db.node.findFirst.mockResolvedValue(fullNode as never);
    await expect(client(FULL_AGENT).commands.run(runInput)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(db.nodeCommand.create).not.toHaveBeenCalled();
  });

  it("starts a command, stores no text, caps the timeout by the node", async () => {
    const ops = operator();
    db.node.findFirst.mockResolvedValue({ ...fullNode, commandMaxMs: 60_000 } as never);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    const view = await client(FULL_AGENT, ops).commands.run({ ...runInput, timeoutMs: 3_600_000 });
    expect(view).toMatchObject({ commandId: commandRow.id, state: "RUNNING", output: "so far" });
    const data = db.nodeCommand.create.mock.calls[0]?.[0].data;
    expect(data).toMatchObject({ userId: "owner", actor: "AGENT", agentTokenId: "tok1" });
    expect(data?.subject).toMatch(/^hmac-sha256:[0-9a-f]{64} ls$/);
    expect(JSON.stringify(data)).not.toContain("-la");
    expect(data?.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(ops.startCommand.mock.calls[0]?.[0]).toMatchObject({
      command: "ls -la",
      timeoutMs: 60_000,
    });
  });

  it("passes an argv and a shell to the node as they are, and audits the argv as read", async () => {
    const ops = operator();
    const windows = {
      ...fullNode,
      features: featuresWith("windows", ["pwsh", "cmd"]),
    };
    db.node.findFirst.mockResolvedValue(windows as never);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    const argv = ["curl", "-d", '{"input": "a | b"}', "http://127.0.0.1:8080/v1/embeddings"];
    await client(FULL_AGENT, ops).commands.run({ ...runInput, command: argv });
    expect(ops.startCommand.mock.calls[0]?.[0]).toMatchObject({ command: argv });
    expect(ops.startCommand.mock.calls[0]?.[0]).not.toHaveProperty("shell");
    expect(db.nodeCommand.create.mock.calls[0]?.[0].data.subject).toMatch(
      /^hmac-sha256:[0-9a-f]{64} curl$/,
    );
    await client(FULL_AGENT, ops).commands.run({ ...runInput, command: "$r = 1", shell: "pwsh" });
    expect(ops.startCommand.mock.calls[1]?.[0]).toMatchObject({
      command: "$r = 1",
      shell: "pwsh",
    });
  });

  it("refuses a shell the node does not have, and an argv for cmd, before anything runs", async () => {
    const linux = {
      ...fullNode,
      features: featuresWith("linux", ["sh"]),
    };
    db.node.findFirst.mockResolvedValue(linux as never);
    await expect(
      client(FULL_AGENT, operator()).commands.run({ ...runInput, shell: "pwsh" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", data: { reason: "shell_unavailable" } });
    await expect(
      client(FULL_AGENT, operator()).commands.run({ ...runInput, command: ["dir"], shell: "cmd" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      client(FULL_AGENT, operator()).commands.run({ ...runInput, command: [" ", "x"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Past what the node accepts: refused here, never sent (the node would call it bad_command).
    await expect(
      client(FULL_AGENT, operator()).commands.run({ ...runInput, command: "x".repeat(4097) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(db.nodeCommand.create).not.toHaveBeenCalled();
  });

  it("says which shell the node could not use, and when its wsmp is too old for one", async () => {
    db.node.findFirst.mockResolvedValue(fullNode as never);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    const refusedWith = (nodeReason: string) => {
      const ops = operator();
      ops.startCommand.mockRejectedValue(Object.assign(new Error("rejected"), { nodeReason }));
      return ops;
    };
    await expect(
      client(FULL_AGENT, refusedWith("shell_unavailable")).commands.run({
        ...runInput,
        shell: "powershell",
      }),
    ).rejects.toMatchObject({ data: { reason: "shell_unavailable" } });
    await expect(
      client(FULL_AGENT, refusedWith("bad_command")).commands.run({ ...runInput, command: ["ls"] }),
    ).rejects.toMatchObject({ data: { reason: "upgrade_wsmp" } });
    await expect(
      client(FULL_AGENT, refusedWith("bad_command")).commands.run(runInput),
    ).rejects.toMatchObject({ data: { reason: "node_offline" } });
    // The node is there; the command did not start: not "offline".
    await expect(
      client(FULL_AGENT, refusedWith("spawn_failed")).commands.run({
        ...runInput,
        command: ["npm.cmd", "a\nb"],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", data: { reason: "command_not_started" } });
  });

  it("refuses hidden characters in the command", async () => {
    db.node.findFirst.mockResolvedValue(fullNode as never);
    await expect(
      client(FULL_AGENT, operator()).commands.run({ ...runInput, command: "ls‮ -la" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("runs and settles an OAuth agent's command under its grant (one credential per row)", async () => {
    const oauth: CallerAuth = {
      kind: "oauth_access_token",
      userId: FULL_AGENT.userId,
      grantId: "grant-1",
      access: {
        scopes: ["read", "pools", "runtimes", "nodes:manage", "commands", "files", "models:test"],
        nodeIds: null,
      },
    };
    const ops = operator();
    ops.startCommand.mockRejectedValue(new Error("socket closed"));
    db.node.findFirst.mockResolvedValue(fullNode as never);
    const oauthRow = { ...commandRow, agentTokenId: null, mcpGrantId: "grant-1" };
    db.nodeCommand.create.mockResolvedValue(oauthRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    await expect(client(oauth, ops).commands.run(runInput)).rejects.toMatchObject({
      data: { reason: "node_offline" },
    });
    expect(db.nodeCommand.create.mock.calls[0]?.[0].data).toMatchObject({
      actor: "AGENT",
      agentTokenId: null,
      mcpGrantId: "grant-1",
    });
    expect(db.nodeAuditEvent.create.mock.calls[0]?.[0].data).toMatchObject({
      actor: "AGENT",
      agentTokenId: null,
      mcpGrantId: "grant-1",
    });
  });

  it("settles a finished command once and appends its audit event", async () => {
    const ops = operator();
    ops.pollCommand.mockResolvedValue({ state: "SUCCEEDED", exitCode: 0, output: "done" });
    db.nodeCommand.findFirst.mockResolvedValue(commandRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    const view = await client(FULL_AGENT, ops).commands.get({
      commandId: commandRow.id,
      waitMs: 1_000,
    });
    expect(view).toMatchObject({ state: "SUCCEEDED", exitCode: 0, output: "done" });
    expect(db.nodeCommand.updateMany.mock.calls[0]?.[0]?.where).toEqual({
      id: commandRow.id,
      state: "RUNNING",
    });
    expect(db.nodeAuditEvent.create.mock.calls[0]?.[0].data).toMatchObject({
      kind: "command",
      outcome: "completed",
      subject: commandRow.subject,
      actor: "AGENT",
      agentTokenId: "tok1",
    });
  });

  it("records an interrupted command (trust lowered) as unknown, once", async () => {
    const ops = operator();
    ops.pollCommand.mockResolvedValue({ state: "INTERRUPTED", output: "" });
    db.nodeCommand.findFirst.mockResolvedValue(commandRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 0 });
    db.nodeCommand.findUnique.mockResolvedValue({
      ...commandRow,
      state: "INTERRUPTED",
      finishedAt: new Date(),
    } as never);
    const view = await client(PERSON, ops).commands.get({ commandId: commandRow.id });
    expect(view.state).toBe("INTERRUPTED");
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
  });

  it("shows no output while the node is offline", async () => {
    const ops = operator();
    ops.pollCommand.mockResolvedValue(null);
    db.nodeCommand.findFirst.mockResolvedValue(commandRow as never);
    await expect(
      client(PERSON, ops).commands.get({ commandId: commandRow.id }),
    ).resolves.toMatchObject({ state: "RUNNING", output: null });
  });

  it("says how the node ran a command, and nothing when its wsmp did not say", async () => {
    const ops = operator();
    db.node.findFirst.mockResolvedValue(fullNode as never);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    const unknown = await client(FULL_AGENT, ops).commands.run(runInput);
    expect(unknown).not.toHaveProperty("ranWith");
    ops.startCommand.mockResolvedValueOnce({
      startedAt,
      endsBy: commandRow.endsBy,
      ranWith: { shell: "pwsh", mode: "shell" },
    });
    await expect(client(FULL_AGENT, ops).commands.run(runInput)).resolves.toMatchObject({
      ranWith: { shell: "pwsh", mode: "shell" },
    });
    db.nodeCommand.findFirst.mockResolvedValue({
      ...commandRow,
      ranMode: "direct",
      ranShell: null,
    } as never);
    await expect(
      client(PERSON, ops).commands.get({ commandId: commandRow.id }),
    ).resolves.toMatchObject({ ranWith: { shell: null, mode: "direct" } });
  });

  it("refuses to cancel a finished command and a Read-only agent's cancel", async () => {
    db.nodeCommand.findFirst.mockResolvedValue({
      ...commandRow,
      state: "SUCCEEDED",
      finishedAt: new Date(),
    } as never);
    await expect(
      client(FULL_AGENT, operator()).commands.get({ commandId: commandRow.id, cancel: true }),
    ).rejects.toMatchObject({ data: { reason: "command_not_running" } });
    await expect(
      client(READ_AGENT, operator()).commands.get({ commandId: commandRow.id, cancel: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("reads only the caller's commands", async () => {
    db.nodeCommand.findFirst.mockResolvedValue(null);
    await expect(
      client(PERSON, operator()).commands.get({ commandId: commandRow.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(db.nodeCommand.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      id: commandRow.id,
      userId: "owner",
    });
  });
});

describe("node_command_get on a queued command", () => {
  // Queued ids are cuid2 (24 chars); node command ids are 22-char base64url. Both poll here.
  const queuedId = "x9k2m4p6r8t0v1w3y5z7a9b1";

  it("answers the queued command's state, with no output", async () => {
    db.nodeCommand.findFirst.mockResolvedValue(null);
    db.queuedNodeCommand.findFirst.mockResolvedValue({ ...queuedRow, id: queuedId } as never);
    const ops = operator();
    const view = await client(FULL_AGENT, ops).commands.get({ commandId: queuedId, waitMs: 5_000 });
    expect(view).toMatchObject({
      commandId: queuedId,
      queuedForUser: true,
      state: "QUEUED",
      nodeId: "node1",
      decidedAt: null,
    });
    expect(ops.pollCommand).not.toHaveBeenCalled();
    expect(db.queuedNodeCommand.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      id: queuedId,
      userId: "owner",
    });
  });

  it("shows a queued command past its expiry as expired, and refuses to cancel it", async () => {
    db.nodeCommand.findFirst.mockResolvedValue(null);
    db.queuedNodeCommand.findFirst.mockResolvedValue({
      ...queuedRow,
      id: queuedId,
      expiresAt: new Date(Date.now() - 1_000),
    } as never);
    await expect(
      client(FULL_AGENT, operator()).commands.get({ commandId: queuedId }),
    ).resolves.toMatchObject({ state: "EXPIRED" });
    await expect(
      client(FULL_AGENT, operator()).commands.get({ commandId: queuedId, cancel: true }),
    ).rejects.toMatchObject({ data: { reason: "command_not_running" } });
  });

  it("is not found when neither kind of command is the caller's", async () => {
    db.nodeCommand.findFirst.mockResolvedValue(null);
    db.queuedNodeCommand.findFirst.mockResolvedValue(null);
    await expect(
      client(FULL_AGENT, operator()).commands.get({ commandId: queuedId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("node_command_get cancel withdraws a queued command", () => {
  const queuedId = "x9k2m4p6r8t0v1w3y5z7a9b1";
  const OAUTH_AGENT: CallerAuth = {
    kind: "oauth_access_token",
    userId: "owner",
    grantId: "grant1",
    access: {
      scopes: ["read", "pools", "runtimes", "nodes:manage", "commands", "files", "models:test"],
      nodeIds: null,
    },
  };

  function queued(overrides: Record<string, unknown> = {}) {
    return { ...queuedRow, id: queuedId, ...overrides };
  }

  beforeEach(() => {
    db.nodeCommand.findFirst.mockResolvedValue(null);
  });

  it("withdraws the caller's own QUEUED command, guarded and audited", async () => {
    db.queuedNodeCommand.findFirst.mockResolvedValue(queued() as never);
    db.queuedNodeCommand.updateMany.mockResolvedValue({ count: 1 });
    db.queuedNodeCommand.findUnique.mockResolvedValue(
      queued({ state: "WITHDRAWN", decidedAt: new Date() }) as never,
    );
    await expect(
      client(FULL_AGENT, operator()).commands.get({ commandId: queuedId, cancel: true }),
    ).resolves.toMatchObject({ commandId: queuedId, queuedForUser: true, state: "WITHDRAWN" });
    const update = db.queuedNodeCommand.updateMany.mock.calls[0]?.[0];
    expect(update?.where).toMatchObject({
      id: queuedId,
      userId: "owner",
      state: "QUEUED",
      agentTokenId: "tok1",
      mcpGrantId: null,
    });
    expect(update?.where?.expiresAt).toEqual({ gt: expect.any(Date) });
    expect(update?.data).toMatchObject({ state: "WITHDRAWN", decidedBy: "tok1" });
    expect(db.nodeAuditEvent.create.mock.calls[0]?.[0].data).toMatchObject({
      userId: "owner",
      nodeId: "node1",
      actor: "AGENT",
      agentTokenId: "tok1",
      mcpGrantId: null,
      kind: "command_queued_for_user",
      outcome: "cancelled",
    });
  });

  it("withdraws through the same OAuth grant that queued it", async () => {
    db.queuedNodeCommand.findFirst.mockResolvedValue(
      queued({ agentTokenId: null, mcpGrantId: "grant1" }) as never,
    );
    db.queuedNodeCommand.updateMany.mockResolvedValue({ count: 1 });
    db.queuedNodeCommand.findUnique.mockResolvedValue(
      queued({ agentTokenId: null, mcpGrantId: "grant1", state: "WITHDRAWN" }) as never,
    );
    await expect(
      client(OAUTH_AGENT, operator()).commands.get({ commandId: queuedId, cancel: true }),
    ).resolves.toMatchObject({ state: "WITHDRAWN" });
    expect(db.queuedNodeCommand.updateMany.mock.calls[0]?.[0]?.where).toMatchObject({
      agentTokenId: null,
      mcpGrantId: "grant1",
    });
    expect(db.queuedNodeCommand.updateMany.mock.calls[0]?.[0]?.data).toMatchObject({
      decidedBy: "grant1",
    });
  });

  it("refuses a command another credential queued, changing nothing", async () => {
    for (const [auth, row] of [
      [FULL_AGENT, queued({ agentTokenId: "tok2" })],
      [FULL_AGENT, queued({ agentTokenId: null, mcpGrantId: "grant1" })],
      [OAUTH_AGENT, queued()],
      [OAUTH_AGENT, queued({ agentTokenId: null, mcpGrantId: "grant2" })],
    ] as const) {
      db.queuedNodeCommand.findFirst.mockResolvedValue(row as never);
      await expect(
        client(auth, operator()).commands.get({ commandId: queuedId, cancel: true }),
      ).rejects.toMatchObject({ code: "FORBIDDEN", data: { reason: "not_your_command" } });
    }
    expect(db.queuedNodeCommand.updateMany).not.toHaveBeenCalled();
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
  });

  it("refuses a person (they dismiss it on the Terminals page) and a Read-only agent", async () => {
    db.queuedNodeCommand.findFirst.mockResolvedValue(queued() as never);
    await expect(
      client(PERSON, operator()).commands.get({ commandId: queuedId, cancel: true }),
    ).rejects.toMatchObject({ data: { reason: "not_your_command" } });
    await expect(
      client(READ_AGENT, operator()).commands.get({ commandId: queuedId, cancel: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.queuedNodeCommand.updateMany).not.toHaveBeenCalled();
  });

  it("never changes a command a person already decided", async () => {
    for (const state of ["RUN", "DISMISSED", "REFUSED", "EXPIRED", "WITHDRAWN"] as const) {
      db.queuedNodeCommand.findFirst.mockResolvedValue(
        queued({ state, decidedAt: new Date() }) as never,
      );
      await expect(
        client(FULL_AGENT, operator()).commands.get({ commandId: queuedId, cancel: true }),
      ).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "command_not_running" } });
    }
    expect(db.queuedNodeCommand.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when a person decides it between the read and the guarded update", async () => {
    db.queuedNodeCommand.findFirst.mockResolvedValue(queued() as never);
    db.queuedNodeCommand.updateMany.mockResolvedValue({ count: 0 });
    db.queuedNodeCommand.findUnique.mockResolvedValue(
      queued({ state: "RUN", decidedAt: new Date() }) as never,
    );
    await expect(
      client(FULL_AGENT, operator()).commands.get({ commandId: queuedId, cancel: true }),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "command_not_running" } });
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
  });
});

describe("browser terminals and queued commands", () => {
  it("never opens a terminal or runs a queued command for an agent", async () => {
    for (const call of [
      (c: ReturnType<typeof client>) =>
        c.terminals.openTicket({ nodeId: "node1", cols: 80, rows: 24 }),
      (c: ReturnType<typeof client>) => c.queued.run({ queuedCommandId: "q1", cols: 80, rows: 24 }),
      (c: ReturnType<typeof client>) => c.queued.dismiss({ queuedCommandId: "q1" }),
    ])
      await expect(call(client(FULL_AGENT, operator()))).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    expect(db.node.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a terminal, a queued run and a node command to an admin impersonating the person", async () => {
    const ops = operator();
    db.node.findFirst.mockResolvedValue(fullNode as never);
    const impersonated = createRouterClient(nodeOperatorRouters, {
      context: {
        session: { ...session, session: { ...session.session, impersonatedBy: "admin-id" } },
        auth: PERSON,
        services: { nodeOperator: ops },
      } satisfies Context,
    });
    for (const call of [
      () => impersonated.terminals.openTicket({ nodeId: "node1", cols: 80, rows: 24 }),
      () => impersonated.queued.run({ queuedCommandId: "q1", cols: 80, rows: 24 }),
      () => impersonated.commands.run({ nodeId: "node1", command: "ls -la", confirm: "RUN" }),
    ])
      await expect(call()).rejects.toMatchObject({
        code: "FORBIDDEN",
        data: { reason: "impersonating" },
      });
    expect(ops.openTerminalTicket).not.toHaveBeenCalled();
    expect(ops.startCommand).not.toHaveBeenCalled();
    expect(db.nodeCommand.create).not.toHaveBeenCalled();
    // Refused before anything is read or decided: the person may still run it.
    expect(db.queuedNodeCommand.findFirst).not.toHaveBeenCalled();
    expect(db.queuedNodeCommand.updateMany).not.toHaveBeenCalled();
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
  });

  it("opens a terminal ticket for a person on a Full-control node", async () => {
    const ops = operator();
    db.node.findFirst.mockResolvedValue(fullNode as never);
    await expect(
      client(PERSON, ops).terminals.openTicket({ nodeId: "node1", cols: 80, rows: 24 }),
    ).resolves.toEqual({
      ticket: "ticket-1",
      terminalId: "term-1",
      expiresAt: "2026-10-06T13:00:00.000Z",
    });
    expect(ops.openTerminalTicket.mock.calls[0]?.[0]).toMatchObject({
      userId: "owner",
      sessionId: "sess",
      nodeId: "node1",
    });
    // The terminal is audited when the socket redeems the ticket (apps/server), not at mint.
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
  });

  it("lists waiting commands first, then the most recently decided", async () => {
    db.queuedNodeCommand.findMany.mockResolvedValue([
      queuedRow,
      { ...queuedRow, id: "q2", state: "WITHDRAWN", decidedAt: new Date() },
    ] as never);
    await expect(client(PERSON).queued.list({})).resolves.toMatchObject({
      items: [{ state: "QUEUED" }, { id: "q2", state: "WITHDRAWN" }],
    });
    expect(db.queuedNodeCommand.findMany.mock.calls[0]?.[0]?.orderBy).toEqual([
      { decidedAt: { sort: "desc", nulls: "first" } },
      { createdAt: "desc" },
    ]);
  });

  it("refuses a queued command from a person before writing anything", async () => {
    db.node.findFirst.mockResolvedValue(fullNode as never);
    await expect(
      client(PERSON).queued.enqueue({ nodeId: "node1", command: "ls", note: "x" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.queuedNodeCommand.create).not.toHaveBeenCalled();
  });

  it("queues a command from a Full agent (not from a Read-only one)", async () => {
    db.node.findFirst.mockResolvedValue({ ...fullNode, connection: "OFFLINE" } as never);
    db.queuedNodeCommand.count.mockResolvedValue(0);
    db.queuedNodeCommand.create.mockResolvedValue(queuedRow as never);
    const input = { nodeId: "node1", command: "sudo apt install nvtop", note: "needs sudo" };
    await expect(client(READ_AGENT).queued.enqueue(input)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(client(FULL_AGENT).queued.enqueue(input)).resolves.toMatchObject({
      id: "q1",
      state: "QUEUED",
    });
    expect(db.queuedNodeCommand.create.mock.calls[0]?.[0].data).toMatchObject({
      userId: "owner",
      agentTokenId: "tok1",
    });
    // Needs you: the owner hears about it once, when the row is created.
    expect(notifyQueuedCommand).toHaveBeenCalledTimes(1);
    expect(notifyQueuedCommand).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "owner", nodeSlug: fullNode.slug }),
    );
  });

  it("runs a queued command: the terminal opens with the text typed", async () => {
    const ops = operator();
    db.queuedNodeCommand.findFirst.mockResolvedValue(queuedRow as never);
    db.agentToken.findFirst.mockResolvedValue({ id: "tok1", expiresAt: null } as never);
    db.node.findFirst.mockResolvedValue(fullNode as never);
    db.queuedNodeCommand.updateMany.mockResolvedValue({ count: 1 });
    db.queuedNodeCommand.findUnique.mockResolvedValue({
      ...queuedRow,
      state: "RUN",
      decidedAt: new Date(),
      outcome: "term-1",
    } as never);
    const result = await client(PERSON, ops).queued.run({
      queuedCommandId: "q1",
      cols: 80,
      rows: 24,
    });
    expect(result).toMatchObject({ terminalId: "term-1", item: { state: "RUN" } });
    expect(ops.openTerminalTicket.mock.calls[0]?.[0]).toMatchObject({
      typedCommand: "sudo apt install nvtop",
    });
    expect(db.queuedNodeCommand.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "q1", userId: "owner", state: "QUEUED" },
      data: { state: "RUN", decidedBy: "owner", outcome: "term-1" },
    });
  });

  it("refuses a queued command whose node became Relay only, and records why", async () => {
    db.queuedNodeCommand.findFirst.mockResolvedValue(queuedRow as never);
    db.agentToken.findFirst.mockResolvedValue({ id: "tok1", expiresAt: null } as never);
    db.node.findFirst.mockResolvedValue({ ...fullNode, trust: "RELAY" } as never);
    db.queuedNodeCommand.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      client(PERSON, operator()).queued.run({ queuedCommandId: "q1", cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ data: { reason: "trust_relay" } });
    expect(db.queuedNodeCommand.updateMany.mock.calls[0]?.[0]?.data).toMatchObject({
      state: "REFUSED",
      outcome: "trust_relay",
    });
  });

  it("keeps a queued command waiting when the node has browser terminals off", async () => {
    const ops = operator();
    ops.openTerminalTicket.mockRejectedValue(
      new ORPCError("CONFLICT", {
        message: "Browser terminals are off on the node.",
        data: { reason: "browser_terminals_off", subjectId: "node1" },
      }),
    );
    db.queuedNodeCommand.findFirst.mockResolvedValue(queuedRow as never);
    db.agentToken.findFirst.mockResolvedValue({ id: "tok1", expiresAt: null } as never);
    db.node.findFirst.mockResolvedValue(fullNode as never);
    await expect(
      client(PERSON, ops).queued.run({ queuedCommandId: "q1", cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ data: { reason: "browser_terminals_off" } });
    // Not decided: it still counts as waiting, and runs once the node allows it.
    expect(db.queuedNodeCommand.updateMany).not.toHaveBeenCalled();
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
  });

  it("expires a queued command past its time instead of running it", async () => {
    db.queuedNodeCommand.findFirst.mockResolvedValue({
      ...queuedRow,
      expiresAt: new Date(Date.now() - 1_000),
    } as never);
    db.queuedNodeCommand.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      client(PERSON, operator()).queued.run({ queuedCommandId: "q1", cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.queuedNodeCommand.updateMany.mock.calls[0]?.[0]?.data).toMatchObject({
      state: "EXPIRED",
      decidedBy: null,
    });
  });

  it("expires and refuses a queued command when its originating agent token was revoked", async () => {
    db.queuedNodeCommand.findFirst.mockResolvedValue(queuedRow as never);
    db.agentToken.findFirst.mockResolvedValue(null);
    db.queuedNodeCommand.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      client(PERSON, operator()).queued.run({ queuedCommandId: "q1", cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.queuedNodeCommand.updateMany.mock.calls[0]?.[0]?.data).toMatchObject({
      state: "EXPIRED",
      decidedBy: null,
      outcome: "credential_revoked",
    });
  });

  it("expires and refuses a queued command when its originating MCP grant was revoked", async () => {
    db.queuedNodeCommand.findFirst.mockResolvedValue({
      ...queuedRow,
      agentTokenId: null,
      mcpGrantId: "grant-1",
    } as never);
    db.mcpGrant.findFirst.mockResolvedValue(null);
    db.queuedNodeCommand.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      client(PERSON, operator()).queued.run({ queuedCommandId: "q1", cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.queuedNodeCommand.updateMany.mock.calls[0]?.[0]?.data).toMatchObject({
      state: "EXPIRED",
      decidedBy: null,
      outcome: "credential_revoked",
    });
  });

  it("dismisses only the caller's queued command", async () => {
    db.queuedNodeCommand.findFirst.mockResolvedValue(null);
    await expect(
      client(PERSON).queued.dismiss({ queuedCommandId: "theirs" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(db.queuedNodeCommand.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      id: "theirs",
      userId: "owner",
    });
  });

  it("lists queued commands, showing overdue ones as expired", async () => {
    db.queuedNodeCommand.findMany.mockResolvedValue([
      { ...queuedRow, expiresAt: new Date(Date.now() - 1_000) },
    ] as never);
    const listed = await client(PERSON).queued.list({});
    expect(listed.items[0]?.state).toBe("EXPIRED");
  });
});

describe("queued commands racing access narrowing", () => {
  const oauthCaller: CallerAuth = {
    kind: "oauth_access_token",
    userId: "owner",
    grantId: "grant1",
    access: { scopes: ["read", "commands"], nodeIds: null },
  };
  it.each([FULL_AGENT, oauthCaller])(
    "withdraws a queued row if live access lost commands or its node",
    async (auth) => {
      db.node.findFirst.mockResolvedValue(fullNode as never);
      db.queuedNodeCommand.count.mockResolvedValue(0);
      db.queuedNodeCommand.create.mockResolvedValue(queuedRow as never);
      db.queuedNodeCommand.updateMany.mockResolvedValue({ count: 1 });
      db.agentToken.findFirst.mockResolvedValue(null);
      db.mcpGrant.findFirst.mockResolvedValue(null);
      await expect(
        client(auth, operator()).queued.enqueue({ nodeId: "node1", command: "pwd", note: "check" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      const lookup = auth.kind === "agent_token" ? db.agentToken.findFirst : db.mcpGrant.findFirst;
      expect(db.queuedNodeCommand.create.mock.invocationCallOrder[0]).toBeLessThan(
        lookup.mock.invocationCallOrder[0] ?? 0,
      );
      expect(db.queuedNodeCommand.updateMany.mock.calls[0]?.[0]).toMatchObject({
        where: { state: "QUEUED", userId: "owner" },
        data: { state: "WITHDRAWN" },
      });
      const where = lookup.mock.calls[0]?.[0]?.where;
      expect(JSON.stringify(where)).toContain("COMMANDS");
      expect(JSON.stringify(where)).toContain("node1");
      expect(db.nodeAuditEvent.create.mock.calls[0]?.[0]?.data).toMatchObject({
        reason: "access_narrowed",
        outcome: "cancelled",
      });
    },
  );
});

afterEach(() => vi.useRealTimers());

it.each(UPDATE_ACCESS_CASES)(
  "terminal access: $label",
  async ({ row, access, updateOnly, live }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(UPDATE_ACCESS_NOW);
    db.node.findFirst.mockResolvedValue({ ...fullNode, ...row } as never);
    const ops = operator();
    const result = client(PERSON, ops, () => access).terminals.openTicket({
      nodeId: "node1",
      cols: 80,
      rows: 24,
    });
    if (updateOnly || !live) {
      await expect(result).rejects.toMatchObject({
        data: { reason: updateOnly ? "upgrade_wsmp" : "node_offline" },
      });
      expect(ops.openTerminalTicket).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toHaveProperty("ticket", "ticket-1");
      expect(ops.openTerminalTicket).toHaveBeenCalledOnce();
    }
  },
);

it.each(UPDATE_ACCESS_CASES)(
  "command access: $label",
  async ({ row, access, updateOnly, live }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(UPDATE_ACCESS_NOW);
    db.node.findFirst.mockResolvedValue({ ...fullNode, ...row } as never);
    const ops = operator();
    // Stop at dispatch: reaching it proves admission, and avoids waiting for command polling.
    const dispatched = new Error("reached dispatch");
    ops.startCommand.mockRejectedValue(dispatched);
    db.nodeCommand.create.mockResolvedValue(commandRow as never);
    db.nodeCommand.updateMany.mockResolvedValue({ count: 1 });
    const result = client(PERSON, ops, () => access).commands.run({
      nodeId: "node1",
      command: "ls",
      confirm: "RUN",
    });
    await expect(result).rejects.toMatchObject({
      data: { reason: updateOnly ? "upgrade_wsmp" : "node_offline" },
    });
    expect(ops.startCommand).toHaveBeenCalledTimes(live && !updateOnly ? 1 : 0);
    expect(db.nodeCommand.create).toHaveBeenCalledTimes(live && !updateOnly ? 1 : 0);
  },
);

it("reissues a session-bound terminal ticket within 60 s after RUN and rejects after the window", async () => {
  const ops = operator();
  const decidedAt = new Date(Date.now() - 10_000);
  db.queuedNodeCommand.findFirst.mockResolvedValue({
    ...queuedRow,
    state: "RUN",
    decidedAt,
    decidedBy: "owner",
    outcome: "term-1",
  } as never);
  db.agentToken.findFirst.mockResolvedValue({ id: "tok1", expiresAt: null } as never);
  db.node.findFirst.mockResolvedValue(fullNode as never);

  const reissued = await client(PERSON, ops).queued.run({
    queuedCommandId: "q1",
    cols: 80,
    rows: 24,
  });
  expect(reissued).toMatchObject({ terminalId: "term-1", item: { state: "RUN" } });
  expect(db.queuedNodeCommand.updateMany).not.toHaveBeenCalled();

  // Outside the 60 s handoff window, retries are refused with CONFLICT.
  db.queuedNodeCommand.findFirst.mockResolvedValue({
    ...queuedRow,
    state: "RUN",
    decidedAt: new Date(Date.now() - 90_000),
    decidedBy: "owner",
    outcome: "term-1",
  } as never);
  await expect(
    client(PERSON, ops).queued.run({ queuedCommandId: "q1", cols: 80, rows: 24 }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});
