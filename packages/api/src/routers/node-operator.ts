/**
 * Browser terminals, commands agents queue for a person, and node commands (lane D). Bound into
 * `nodes.terminals`, `nodes.queued` and `nodes.commands` (routers/nodes.ts).
 *
 * Everything here needs a Full-control node (trust FULL and no pending lower), for people and
 * agents alike (`trust_relay`). The relay work goes through `context.services.nodeOperator`
 * (apps/server); without it the procedures answer SERVICE_UNAVAILABLE and change nothing.
 *
 * The server stores a command's state and timing (`NodeCommand`, no text, no output) and its
 * outcome in the append-only `NodeAuditEvent` (subject `hmac-sha256:<hex> <program>`); the
 * output tail comes live from the node and is null while it is offline.
 */

import { randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { liveAgentTokenWhere, mcpPatBlockedByPolicy } from "@ws-model-proxy/auth/mcp-pat-limits";
import prisma from "@ws-model-proxy/db";
import { userCredentialAccessBlocked } from "@ws-model-proxy/db/user-deletion-access";
import { env } from "@ws-model-proxy/env/server";
import type { z } from "zod";
import type { Context, NodeCommandLiveStatus, NodeOperatorServices } from "../context";
import { contractProcedure, type SignedInContext } from "../contract-procedure";
import type { CallerAuth } from "../contracts/auth-context";
import {
  nodesContract as c,
  type nodeCommandViewSchema,
  type queuedCommandStatusSchema,
  type queuedCommandViewSchema,
} from "../contracts/nodes";
import { assertAgentNode, assertAgentScope, callerActor } from "../lib/caller-actor";
import { commandAuditSubject } from "../lib/command-audit";
import { displayCommand } from "../lib/command-render";
import { launchCapabilities } from "../lib/launch-capabilities";
import { notifyQueuedCommand } from "../lib/needs-you-mail";
import {
  commandFinishedAt,
  type NodeCommandRow,
  nodeCommandSelect,
  settleNodeCommand,
} from "../lib/node-command-settle";
import { nodeIsLive } from "../lib/node-liveness";
import {
  NODE_UPDATE_ACCESS_SELECT,
  nodeUpdateOnly,
  refuseNodeNeedsUpdate,
} from "../lib/node-update-access";
import { notFound, refuse, refuseAbout } from "../lib/refuse";
import { NODE_COMMAND_GET_WAIT_MAX_MS, runtimeTextIssue } from "../lib/runtime-spec";

/** How long `commands.run` waits for a quick command before answering `running`. */
export const COMMAND_RUN_ANSWER_MS = 15_000;
/** Commands one person may have waiting in the queue at once. */
export const QUEUED_COMMANDS_MAX_PER_USER = 50;

type NodeCommandView = z.infer<typeof nodeCommandViewSchema>;
type QueuedCommandView = z.infer<typeof queuedCommandViewSchema>;
type QueuedCommandStatus = z.infer<typeof queuedCommandStatusSchema>;

function services(context: Context): NodeOperatorServices {
  const operator = context.services?.nodeOperator;
  if (!operator) {
    // apps/server provides it (`relay/node-operator-services.ts`); a server without it (tests,
    // or a build that does not wire it) changes nothing.
    throw new ORPCError("SERVICE_UNAVAILABLE", {
      message: "Terminals and node commands are not available on this server yet.",
    });
  }
  return operator;
}

/**
 * Agents need commands scope for anything that runs or queues a command, and a browser call must
 * carry the verified CSRF header: a cookie without it is not a person (`agentRulesApply`) and
 * could be a cross-site form post. The RPC layer refuses those first
 * (`CSRF_REQUIRED_PROCEDURES`); this is the procedure's own check.
 */
function assertAgentMayWrite(auth: CallerAuth | { kind: "anonymous" }): void {
  if (auth.kind === "cookie_session" && !auth.csrfVerified) {
    throw new ORPCError("FORBIDDEN", { message: "This request is missing its CSRF header." });
  }
  assertAgentScope(auth, "commands");
}

type OperatorNode = {
  id: string;
  slug: string;
  connection: "ONLINE" | "OFFLINE";
  commandMaxMs: number;
  features: unknown;
  nodeInfo: unknown;
};

/** The caller's node, at Full control (and online unless `allowOffline`). */
async function fullControlNode(
  context: Context,
  userId: string,
  nodeId: string,
  { allowOffline = false }: { allowOffline?: boolean } = {},
): Promise<OperatorNode> {
  const node = await prisma.node.findFirst({
    where: { id: nodeId, userId },
    select: {
      id: true,
      slug: true,
      trust: true,
      trustLowerRequestedAt: true,
      ...NODE_UPDATE_ACCESS_SELECT,
      commandMaxMs: true,
      features: true,
      nodeInfo: true,
    },
  });
  if (!node) throw notFound("That node or command does not exist.");
  if (nodeUpdateOnly(node, context.services?.nodes?.relayAccess?.(node.id)))
    throw refuseNodeNeedsUpdate(node.id);
  if (node.trust !== "FULL" || node.trustLowerRequestedAt) {
    throw refuseAbout(
      "trust_relay",
      node.id,
      `Node ${node.slug} is Relay only: commands, files and browser terminals need Full control.`,
      "FORBIDDEN",
    );
  }
  // Live operations need a live session: a row left ONLINE with a stale heartbeat has none.
  if (!allowOffline && !nodeIsLive(node, new Date())) {
    throw refuseAbout("node_offline", node.id, `Node ${node.slug} is offline.`, "CONFLICT");
  }
  return node;
}

function userIdOf(context: SignedInContext): string {
  return context.session.user.id;
}

// ── Node commands ──

function commandView(
  row: NodeCommandRow,
  live: NodeCommandLiveStatus | null,
  cancelRequested = false,
): NodeCommandView {
  const exitCode = live?.exitCode ?? row.exitCode;
  const finishedAt =
    row.finishedAt ?? (live ? commandFinishedAt(row.startedAt, live) : null) ?? null;
  return {
    commandId: row.id,
    ...(cancelRequested ? { cancelRequested: true } : {}),
    state: row.state === "RUNNING" && live ? live.state : row.state,
    ...(exitCode !== null && exitCode !== undefined ? { exitCode } : {}),
    output: live ? live.output : null,
    ...(live?.truncated !== undefined ? { truncated: live.truncated } : {}),
    startedAt: row.startedAt.toISOString(),
    endsBy: row.endsBy.toISOString(),
    ...(finishedAt ? { finishedAt: finishedAt.toISOString() } : {}),
    ...ranWithView(row),
  };
}

/** `ranWith` as stored; nothing when the node did not report it. */
function ranWithView(row: NodeCommandRow): Pick<NodeCommandView, "ranWith"> {
  if (row.ranMode !== "shell" && row.ranMode !== "direct") return {};
  return { ranWith: { shell: row.ranShell, mode: row.ranMode } };
}

async function pollAndSettle(
  operator: NodeOperatorServices,
  row: NodeCommandRow,
  waitMs: number,
  cancel: boolean,
): Promise<NodeCommandView> {
  const live = await operator.pollCommand({
    userId: row.userId,
    nodeId: row.nodeId,
    commandId: row.id,
    waitMs,
    cancel,
    endsBy: row.endsBy,
  });
  if (live && live.state !== "RUNNING" && row.state === "RUNNING") {
    const settled = await settleNodeCommand(
      row,
      live.state,
      live.exitCode,
      commandFinishedAt(row.startedAt, live),
    );
    return commandView(settled, live);
  }
  // If live polling returned nothing or still running, reconcile against the durable row in case
  // an unsolicited exec.status already settled it while the poll was in flight or failed.
  if (row.state === "RUNNING") {
    const refreshed = await prisma.nodeCommand.findUnique({
      where: { id: row.id },
      select: nodeCommandSelect,
    });
    if (refreshed && refreshed.state !== "RUNNING") {
      return commandView(refreshed, live, false);
    }
  }
  // The node has not reported the end yet (or is offline: it gets the cancel when it is back).
  return commandView(row, live, cancel);
}

/**
 * Read again once the command's row exists: the caller's credential (an agent's token or grant,
 * still Full) and its owner (not banned or marked for deletion). A revocation or ban committed
 * before this read refuses here; one committed after it finds the row and cancels it
 * (`apps/server` relay/node-commands.ts), even before the node started it.
 */
async function callerStillLive(
  auth: CallerAuth | { kind: "anonymous" },
  userId: string,
  nodeId: string,
) {
  const now = new Date();
  const [owner, credential] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { banned: true, banExpires: true, deletionRequestedAt: true },
    }),
    auth.kind === "agent_token"
      ? prisma.agentToken.findFirst({
          where: {
            id: auth.agentTokenId,
            userId,
            grant: {
              revokedAt: null,
              scopes: { has: "COMMANDS" },
              OR: [{ allNodes: true }, { Nodes: { some: { nodeId } } }],
            },
            // A no-expiry token is not live while the deployment disallows those.
            ...liveAgentTokenWhere(now, env.WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY),
          },
          select: { id: true, expiresAt: true },
        })
      : auth.kind === "oauth_access_token"
        ? prisma.mcpGrant.findFirst({
            where: {
              id: auth.grantId,
              userId,
              revokedAt: null,
              scopes: { has: "COMMANDS" },
              OR: [{ allNodes: true }, { Nodes: { some: { nodeId } } }],
            },
            select: { id: true },
          })
        : Promise.resolve({ id: userId }),
  ]);
  // Final synchronous verdict: the policy is re-judged after the reads, not only in their SQL.
  const blocked =
    auth.kind === "agent_token" &&
    credential !== null &&
    "expiresAt" in credential &&
    mcpPatBlockedByPolicy(credential.expiresAt, env.WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY);
  return (
    owner !== null && !userCredentialAccessBlocked(owner, now) && credential !== null && !blocked
  );
}

/**
 * The node's reason for refusing a command (`startCommand`'s error), when it gave one. Node text:
 * compared with known reasons only, never shown.
 */
function nodeRefusal(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("nodeReason" in error)) return null;
  return typeof error.nodeReason === "string" ? error.nodeReason : null;
}

const commands = {
  run: contractProcedure(c.commands.run).handler(async ({ context, input }) => {
    assertAgentMayWrite(context.auth);
    const userId = userIdOf(context);
    assertAgentNode(context.auth, input.nodeId, "That node or command does not exist.");
    const node = await fullControlNode(context, userId, input.nodeId);
    const operator = services(context);
    const argv = typeof input.command === "string" ? null : input.command;
    for (const text of argv ?? [input.command as string]) {
      const issue = runtimeTextIssue(text);
      if (issue) throw new ORPCError("BAD_REQUEST", { message: issue });
    }
    if (argv && input.shell === "cmd") {
      throw new ORPCError("BAD_REQUEST", {
        message: "cmd cannot run an argv: send text, or leave shell out.",
      });
    }
    // The node refuses a shell it does not have too; this says which it has.
    const shells = launchCapabilities(node.features)?.shells;
    if (input.shell && shells && !shells.has(input.shell)) {
      throw refuseAbout(
        "shell_unavailable",
        node.id,
        `Node ${node.slug} has no ${input.shell} for commands. It has: ${[...shells].join(", ") || "none"}.`,
        "BAD_REQUEST",
      );
    }
    // The audit keeps a digest of the command as a person would read it.
    const auditText = argv ? displayCommand(argv) : (input.command as string);
    const { actor, agentTokenId, mcpGrantId } = callerActor(context.auth, userId);
    const commandId = randomBytes(16).toString("base64url");
    const timeoutMs = Math.min(input.timeoutMs, node.commandMaxMs);
    const startedAt = new Date();
    const row = await prisma.nodeCommand.create({
      data: {
        id: commandId,
        userId,
        nodeId: node.id,
        actor,
        agentTokenId,
        mcpGrantId,
        subject: commandAuditSubject(auditText),
        startedAt,
        endsBy: new Date(startedAt.getTime() + timeoutMs),
      },
      select: nodeCommandSelect,
    });
    if (!(await callerStillLive(context.auth, userId, node.id))) {
      await settleNodeCommand(row, "FAILED", null, undefined, {
        outcome: "failed",
        reason: "token_inactive",
      });
      throw new ORPCError("FORBIDDEN", {
        message: "This credential was revoked or expired, or its account is blocked.",
      });
    }
    let started: Awaited<ReturnType<NodeOperatorServices["startCommand"]>>;
    try {
      started = await operator.startCommand({
        userId,
        nodeId: node.id,
        commandId,
        command: input.command,
        ...(input.shell !== undefined ? { shell: input.shell } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        timeoutMs,
      });
    } catch (error) {
      const nodeReason = nodeRefusal(error);
      const startErrorCode =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : null;
      // Ambiguous start failure (disconnect or timeout before exec.started): the node may have
      // started the command, so record cancelRequestedAt atomically with FAILED so reconnects
      // and sweeps replay exec.cancel even across server restarts.
      const ambiguousStart =
        !(error instanceof ORPCError) && nodeReason === null && startErrorCode !== "not_delivered";
      await settleNodeCommand(row, "FAILED", null, undefined, {
        outcome: "failed",
        reason: "start_failed",
        ...(ambiguousStart ? { cancelRequestedAt: new Date() } : {}),
      });
      if (error instanceof ORPCError) throw error;
      if (nodeReason === "bad_cwd") {
        throw refuseAbout(
          "bad_cwd",
          node.id,
          `Node ${node.slug} cannot use that working directory: use an absolute path or ~ for an existing, accessible directory on the node. Its home directory must also be available.`,
          "BAD_REQUEST",
        );
      }
      if (nodeReason === "shell_unavailable") {
        throw refuseAbout(
          "shell_unavailable",
          node.id,
          `Node ${node.slug} cannot run this command in ${input.shell ?? "its default shell"}${
            argv ? " (an argv that is not an .exe runs in pwsh or powershell)" : ""
          }.`,
          "BAD_REQUEST",
        );
      }
      if (nodeReason === "spawn_failed") {
        throw refuseAbout(
          "command_not_started",
          node.id,
          `Node ${node.slug} could not start the command: its program was not found or could not be started (on Windows, also an argument cmd cannot be given safely, such as a line break for a .bat or .cmd), or its script could not be written there.`,
          "BAD_REQUEST",
        );
      }
      if (nodeReason === "bad_command" && (argv || input.shell)) {
        // A node from before shells could be named cannot read the request at all.
        throw refuseAbout(
          "upgrade_wsmp",
          node.id,
          `Node ${node.slug} refused the command; if its wsmp predates argv commands and shell, upgrade it, or send plain text.`,
          "CONFLICT",
        );
      }
      throw refuseAbout(
        "node_offline",
        node.id,
        `Node ${node.slug} did not start the command.`,
        "CONFLICT",
      );
    }
    // The relay recorded how it ran on the row when the node answered.
    const ran = started.ranWith
      ? { ranMode: started.ranWith.mode, ranShell: started.ranWith.shell }
      : {};
    return pollAndSettle(operator, { ...row, ...ran }, COMMAND_RUN_ANSWER_MS, false);
  }),

  get: contractProcedure(c.commands.get).handler(async ({ context, input }) => {
    const userId = userIdOf(context);
    assertAgentMayWrite(context.auth);
    const row = await prisma.nodeCommand.findFirst({
      where: { id: input.commandId, userId },
      select: nodeCommandSelect,
    });
    if (!row) return queuedCommandStatus(context, userId, input.commandId, input.cancel === true);
    assertAgentNode(context.auth, row.nodeId, "That node or command does not exist.");
    if (input.cancel && row.state !== "RUNNING") {
      throw refuseAbout(
        "command_not_running",
        row.id,
        `Command ${row.id} is not running; there is nothing to cancel.`,
        "CONFLICT",
      );
    }
    const operator = context.services?.nodeOperator;
    if (!operator) {
      if (input.cancel) services(context);
      return commandView(row, null);
    }
    const waitMs = Math.min(input.waitMs ?? 0, NODE_COMMAND_GET_WAIT_MAX_MS);
    return pollAndSettle(operator, row, waitMs, input.cancel === true);
  }),
};

/**
 * `node_command_get` on a `node_command_queue_for_user` id: its state, never output (a person
 * types it into a browser terminal). Only that person runs or dismisses it; `cancel` withdraws it
 * (WITHDRAWN), and only for the agent credential that queued it while it is still QUEUED.
 */
async function queuedCommandStatus(
  context: SignedInContext,
  userId: string,
  queuedCommandId: string,
  cancel: boolean,
): Promise<QueuedCommandStatus> {
  const queuedRow = await prisma.queuedNodeCommand.findFirst({
    where: { id: queuedCommandId, userId },
    select: queuedSelect,
  });
  if (!queuedRow) throw notFound("That node or command does not exist.");
  assertAgentNode(context.auth, queuedRow.nodeId, "That node or command does not exist.");
  const view = queuedView(cancel ? await withdrawQueued(context, userId, queuedRow) : queuedRow);
  return {
    commandId: view.id,
    queuedForUser: true,
    state: view.state,
    nodeId: view.nodeId,
    createdAt: view.createdAt,
    expiresAt: view.expiresAt,
    decidedAt: view.decidedAt,
    outcome: view.outcome,
  };
}

/**
 * The agent takes back a command it queued for a person. The credential match and the QUEUED,
 * unexpired state are part of the guarded update, so a person's Run or Dismiss (or the expiry
 * sweep) racing it wins or loses as a whole: a decided command is never changed.
 */
async function withdrawQueued(
  context: SignedInContext,
  userId: string,
  row: QueuedRow,
): Promise<QueuedRow> {
  const { actor, agentTokenId, mcpGrantId } = callerActor(context.auth, userId);
  if (actor !== "AGENT") {
    throw refuseAbout(
      "not_your_command",
      row.id,
      `Command ${row.id} is queued for you: run or dismiss it on the Terminals page.`,
      "FORBIDDEN",
    );
  }
  if (row.agentTokenId !== agentTokenId || row.mcpGrantId !== mcpGrantId) {
    throw refuseAbout(
      "not_your_command",
      row.id,
      `Command ${row.id} was queued by another agent credential; only that one withdraws it.`,
      "FORBIDDEN",
    );
  }
  const now = new Date();
  const state = queuedView(row, now).state;
  if (state !== "QUEUED") {
    throw refuseAbout(
      "command_not_running",
      row.id,
      `Command ${row.id} is already ${state}; there is nothing to withdraw.`,
      "CONFLICT",
    );
  }
  const credentialId = agentTokenId ?? mcpGrantId;
  // The withdrawal and its audit row commit together.
  const withdrawn = await prisma.$transaction(async (tx) => {
    const decided = await tx.queuedNodeCommand.updateMany({
      where: {
        id: row.id,
        userId,
        state: "QUEUED",
        expiresAt: { gt: now },
        agentTokenId,
        mcpGrantId,
      },
      data: { state: "WITHDRAWN", decidedAt: now, decidedBy: credentialId, outcome: null },
    });
    if (decided.count !== 1) return false;
    await tx.nodeAuditEvent.create({
      data: {
        userId,
        nodeId: row.nodeId,
        actor: "AGENT",
        agentTokenId,
        mcpGrantId,
        kind: "command_queued_for_user",
        subject: commandAuditSubject(row.command),
        outcome: "cancelled",
        reason: "withdrawn",
        startedAt: now,
        finishedAt: now,
      },
    });
    return true;
  });
  const after = await reloadQueued(row.id);
  if (!withdrawn) {
    throw refuseAbout(
      "command_not_running",
      row.id,
      `Command ${row.id} is already ${queuedView(after).state}; there is nothing to withdraw.`,
      "CONFLICT",
    );
  }
  return after;
}

// ── Browser terminals ──

const terminals = {
  openTicket: contractProcedure(c.terminals.openTicket).handler(async ({ context, input }) => {
    const userId = userIdOf(context);
    assertAgentNode(context.auth, input.nodeId, "That node or command does not exist.");
    const node = await fullControlNode(context, userId, input.nodeId);
    const ticket = await services(context).openTerminalTicket({
      userId,
      sessionId: context.session.session.id,
      impersonatedBy: context.session.session.impersonatedBy ?? null,
      nodeId: node.id,
      cols: input.cols,
      rows: input.rows,
      ...(input.shell ? { shell: input.shell } : {}),
    });
    // Audited as `opened` when the terminal socket redeems the ticket and the node is asked to
    // open it (apps/server relay/terminal-websocket.ts), not here: a ticket may go unused.
    return {
      ticket: ticket.ticket,
      terminalId: ticket.terminalId,
      expiresAt: ticket.expiresAt.toISOString(),
    };
  }),
};

// ── Commands queued for a person ──

const queuedSelect = {
  id: true,
  nodeId: true,
  command: true,
  note: true,
  state: true,
  agentTokenId: true,
  mcpGrantId: true,
  createdAt: true,
  expiresAt: true,
  decidedAt: true,
  decidedBy: true,
  outcome: true,
} as const;

type QueuedRow = {
  id: string;
  nodeId: string;
  command: string;
  note: string | null;
  state: QueuedCommandView["state"];
  agentTokenId: string | null;
  mcpGrantId: string | null;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  decidedBy?: string | null;
  outcome: string | null;
};

function queuedView(row: QueuedRow, now = new Date()): QueuedCommandView {
  return {
    id: row.id,
    nodeId: row.nodeId,
    command: row.command,
    note: row.note,
    // A queued item past its expiry is shown as expired before the retention sweep stores it.
    state: row.state === "QUEUED" && row.expiresAt <= now ? "EXPIRED" : row.state,
    agentTokenId: row.agentTokenId,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    outcome: row.outcome,
  };
}

type QueuedDecisionAudit = {
  nodeId: string;
  outcome: "accepted" | "declined" | "refused" | "expired";
  subject: string;
  reason?: string;
};

/**
 * Settles a QUEUED row once inside a single transaction (with optional audit row and live
 * credential recheck). Non-expiry decisions fence on `expiresAt > now` so a deadline crossed
 * during authorization or ticket creation can never commit RUN/DISMISSED/REFUSED.
 */
async function decideQueued(
  id: string,
  userId: string,
  state: "RUN" | "DISMISSED" | "EXPIRED" | "REFUSED",
  outcome: string | null,
  options?: {
    audit?: QueuedDecisionAudit;
    recheckCredential?: QueuedRow;
  },
): Promise<"decided" | "already_decided" | "credential_revoked"> {
  return prisma.$transaction(async (tx) => {
    if (options?.recheckCredential) {
      // Lock the originating credential/grant row FOR SHARE so revocation/narrowing serializes
      // with this decision instead of committing between the read and QUEUED -> RUN.
      if (options.recheckCredential.agentTokenId !== null && typeof tx.$queryRaw === "function") {
        await tx.$queryRaw`SELECT id FROM agent_token WHERE id = ${options.recheckCredential.agentTokenId} AND "userId" = ${userId} FOR SHARE`;
        await tx.$queryRaw`SELECT g.id FROM mcp_grant g JOIN agent_token t ON t."grantId" = g.id WHERE t.id = ${options.recheckCredential.agentTokenId} AND t."userId" = ${userId} FOR SHARE`;
      } else if (
        options.recheckCredential.mcpGrantId !== null &&
        typeof tx.$queryRaw === "function"
      ) {
        await tx.$queryRaw`SELECT id FROM mcp_grant WHERE id = ${options.recheckCredential.mcpGrantId} AND "userId" = ${userId} FOR SHARE`;
      }
      const checkAt = new Date();
      const stillLive = await queuedCredentialStillLive(
        userId,
        options.recheckCredential,
        tx,
        checkAt,
      );
      if (!stillLive) {
        await tx.queuedNodeCommand.updateMany({
          where: { id, userId, state: "QUEUED" },
          data: {
            state: "EXPIRED",
            decidedAt: checkAt,
            decidedBy: null,
            outcome: "credential_revoked",
          },
        });
        return "credential_revoked";
      }
    }
    // Lock the queued row FOR UPDATE before sampling `decideAt` so waiting on a concurrent
    // withdrawal/decision transaction that holds the row past `expiresAt` cannot commit late.
    if (typeof tx.$queryRaw === "function") {
      await tx.$queryRaw`SELECT id FROM queued_node_command WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
    }
    // Capture timestamp AFTER all row locks & credential checks.
    const decideAt = new Date();
    const decided = await tx.queuedNodeCommand.updateMany({
      where: {
        id,
        userId,
        state: "QUEUED",
        ...(state !== "EXPIRED" ? { expiresAt: { gt: decideAt } } : {}),
      },
      data: {
        state,
        decidedAt: decideAt,
        decidedBy: state === "EXPIRED" ? null : userId,
        outcome,
      },
    });
    if (decided.count !== 1) return "already_decided";
    if (options?.audit) {
      await tx.nodeAuditEvent.create({
        data: {
          userId,
          nodeId: options.audit.nodeId,
          actor: "USER",
          kind: "command_queued_for_user",
          subject: options.audit.subject,
          outcome: options.audit.outcome,
          reason: options.audit.reason ?? null,
          startedAt: decideAt,
          finishedAt: decideAt,
        },
      });
    }
    return "decided";
  });
}

async function queuedCredentialStillLive(
  userId: string,
  row: QueuedRow,
  db: Pick<typeof prisma, "agentToken" | "mcpGrant"> = prisma,
  now = new Date(),
): Promise<boolean> {
  if (row.agentTokenId !== null) {
    const token = await db.agentToken.findFirst({
      where: {
        id: row.agentTokenId,
        userId,
        grant: {
          revokedAt: null,
          scopes: { has: "COMMANDS" },
          OR: [{ allNodes: true }, { Nodes: { some: { nodeId: row.nodeId } } }],
        },
        ...liveAgentTokenWhere(now, env.WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY),
      },
      select: { id: true, expiresAt: true },
    });
    return (
      token !== null && !mcpPatBlockedByPolicy(token.expiresAt, env.WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY)
    );
  }
  if (row.mcpGrantId !== null) {
    const grant = await db.mcpGrant.findFirst({
      where: {
        id: row.mcpGrantId,
        userId,
        revokedAt: null,
        scopes: { has: "COMMANDS" },
        OR: [{ allNodes: true }, { Nodes: { some: { nodeId: row.nodeId } } }],
      },
      select: { id: true },
    });
    return grant !== null;
  }
  return true;
}

async function pendingQueued(userId: string, queuedCommandId: string): Promise<QueuedRow> {
  const row = await prisma.queuedNodeCommand.findFirst({
    where: { id: queuedCommandId, userId },
    select: queuedSelect,
  });
  if (!row) throw notFound("That node or command does not exist.");
  if (row.state !== "QUEUED") {
    throw new ORPCError("CONFLICT", { message: "This command was already decided." });
  }
  if (row.expiresAt <= new Date()) {
    await decideQueued(row.id, userId, "EXPIRED", null);
    throw new ORPCError("CONFLICT", { message: "This queued command expired." });
  }
  return row;
}

async function reloadQueued(id: string): Promise<QueuedRow> {
  const row = await prisma.queuedNodeCommand.findUnique({ where: { id }, select: queuedSelect });
  if (!row) throw notFound("That node or command does not exist.");
  return row;
}

const queued = {
  list: contractProcedure(c.queued.list).handler(async ({ context, input }) => {
    const userId = userIdOf(context);
    const now = new Date();
    const rows = await prisma.queuedNodeCommand.findMany({
      where: {
        userId,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.state === "QUEUED"
          ? { state: "QUEUED", expiresAt: { gt: now } }
          : input.state === "EXPIRED"
            ? { OR: [{ state: "EXPIRED" }, { state: "QUEUED", expiresAt: { lte: now } }] }
            : input.state
              ? { state: input.state }
              : {}),
      },
      // Waiting first (newest first), then the most recently decided: a command decided just
      // now stays inside the limit however long ago it was queued.
      orderBy: [{ decidedAt: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }],
      take: 200,
      select: queuedSelect,
    });
    return { items: rows.map((row) => queuedView(row, now)) };
  }),

  enqueue: contractProcedure(c.queued.enqueue).handler(async ({ context, input }) => {
    assertAgentMayWrite(context.auth);
    const userId = userIdOf(context);
    // A queued command is always an agent's (one credential per row, hardening CHECK): a person
    // runs the command in a terminal instead.
    const { actor, agentTokenId, mcpGrantId } = callerActor(context.auth, userId);
    if (actor !== "AGENT") {
      throw new ORPCError("FORBIDDEN", {
        message: "Only an agent queues a command for a person. Open a terminal to run it.",
      });
    }
    assertAgentNode(context.auth, input.nodeId, "That node or command does not exist.");
    const node = await fullControlNode(context, userId, input.nodeId, { allowOffline: true });
    for (const text of [input.command, input.note]) {
      const issue = runtimeTextIssue(text);
      if (issue) throw new ORPCError("BAD_REQUEST", { message: issue });
    }
    const now = new Date();
    const waiting = await prisma.queuedNodeCommand.count({
      where: { userId, state: "QUEUED", expiresAt: { gt: now } },
    });
    if (waiting >= QUEUED_COMMANDS_MAX_PER_USER) {
      throw refuse(
        "rate_limited",
        "Too many commands are waiting for a person. Let them decide some first.",
        "CONFLICT",
      );
    }
    const row = await prisma.queuedNodeCommand.create({
      data: {
        userId,
        nodeId: node.id,
        agentTokenId,
        mcpGrantId,
        command: input.command,
        note: input.note,
        expiresAt: new Date(now.getTime() + input.expiresInHours * 3_600_000),
      },
      select: queuedSelect,
    });
    // Register the row before the live read: narrowing before it is seen here, and narrowing
    // afterwards sees the pending row in the server's withdrawal sweep.
    if (!(await callerStillLive(context.auth, userId, node.id))) {
      await prisma.$transaction(async (tx) => {
        const withdrawn = await tx.queuedNodeCommand.updateMany({
          where: { id: row.id, userId, state: "QUEUED", agentTokenId, mcpGrantId },
          data: {
            state: "WITHDRAWN",
            decidedAt: new Date(),
            decidedBy: agentTokenId ?? mcpGrantId,
            outcome: null,
          },
        });
        if (withdrawn.count === 1)
          await tx.nodeAuditEvent.create({
            data: {
              userId,
              nodeId: node.id,
              actor: "AGENT",
              agentTokenId,
              mcpGrantId,
              kind: "command_queued_for_user",
              subject: commandAuditSubject(input.command),
              outcome: "cancelled",
              reason: "access_narrowed",
              startedAt: now,
              finishedAt: new Date(),
            },
          });
      });
      throw new ORPCError("FORBIDDEN", {
        message: "This credential no longer allows this command.",
      });
    }
    // Needs you: e-mail the person (when SMTP and their alerts are on). Never awaited, never
    // throws: the agent's call does not wait on SMTP.
    void notifyQueuedCommand({ userId, nodeSlug: node.slug, now });
    return queuedView(row, now);
  }),

  run: contractProcedure(c.queued.run).handler(async ({ context, input }) => {
    const userId = userIdOf(context);
    const existing = await prisma.queuedNodeCommand.findFirst({
      where: { id: input.queuedCommandId, userId },
      select: queuedSelect,
    });
    if (!existing) throw notFound("That node or command does not exist.");
    const now = new Date();
    // Session-bound idempotent ticket reissue within the 60 s handoff window when a response
    // was lost or reload failed right after RUN committed (codex SM-05 / agy SM-22).
    if (
      existing.state === "RUN" &&
      existing.decidedBy === userId &&
      existing.decidedAt !== null &&
      now.getTime() - existing.decidedAt.getTime() <= 60_000
    ) {
      if (!(await queuedCredentialStillLive(userId, existing))) {
        throw new ORPCError("CONFLICT", {
          message: "The credential that queued this command is no longer active.",
        });
      }
      const node = await fullControlNode(context, userId, existing.nodeId);
      const ticket = await services(context).openTerminalTicket({
        userId,
        sessionId: context.session.session.id,
        impersonatedBy: context.session.session.impersonatedBy ?? null,
        nodeId: node.id,
        cols: input.cols,
        rows: input.rows,
        typedCommand: existing.command,
      });
      return {
        item: queuedView(existing, new Date()),
        ticket: ticket.ticket,
        terminalId: ticket.terminalId,
        expiresAt: ticket.expiresAt.toISOString(),
      };
    }
    if (existing.state !== "QUEUED") {
      throw new ORPCError("CONFLICT", { message: "This command was already decided." });
    }
    if (existing.expiresAt <= now) {
      await decideQueued(existing.id, userId, "EXPIRED", null);
      throw new ORPCError("CONFLICT", { message: "This queued command expired." });
    }
    const row = existing;
    if (!(await queuedCredentialStillLive(userId, row))) {
      await decideQueued(row.id, userId, "EXPIRED", "credential_revoked");
      throw new ORPCError("CONFLICT", {
        message: "The credential that queued this command is no longer active.",
      });
    }
    let node: OperatorNode;
    try {
      node = await fullControlNode(context, userId, row.nodeId);
    } catch (error) {
      const reason =
        error instanceof ORPCError &&
        typeof error.data === "object" &&
        error.data !== null &&
        "reason" in error.data &&
        typeof error.data.reason === "string"
          ? error.data.reason
          : null;
      if (reason === "trust_relay" || reason === "node_offline") {
        await decideQueued(row.id, userId, "REFUSED", reason, {
          audit: {
            nodeId: row.nodeId,
            outcome: "refused",
            subject: commandAuditSubject(row.command),
            reason,
          },
        });
      }
      throw error;
    }
    const ticket = await services(context).openTerminalTicket({
      userId,
      sessionId: context.session.session.id,
      impersonatedBy: context.session.session.impersonatedBy ?? null,
      nodeId: node.id,
      cols: input.cols,
      rows: input.rows,
      typedCommand: row.command,
    });
    const decision = await decideQueued(row.id, userId, "RUN", ticket.terminalId, {
      recheckCredential: row,
      audit: {
        nodeId: node.id,
        outcome: "accepted",
        subject: commandAuditSubject(row.command),
      },
    });
    if (decision === "credential_revoked") {
      throw new ORPCError("CONFLICT", {
        message: "The credential that queued this command is no longer active.",
      });
    }
    if (decision !== "decided") {
      throw new ORPCError("CONFLICT", { message: "This command was already decided." });
    }
    return {
      item: queuedView(await reloadQueued(row.id), new Date()),
      ticket: ticket.ticket,
      terminalId: ticket.terminalId,
      expiresAt: ticket.expiresAt.toISOString(),
    };
  }),

  dismiss: contractProcedure(c.queued.dismiss).handler(async ({ context, input }) => {
    const userId = userIdOf(context);
    const row = await pendingQueued(userId, input.queuedCommandId);
    const decision = await decideQueued(row.id, userId, "DISMISSED", null, {
      audit: {
        nodeId: row.nodeId,
        outcome: "declined",
        subject: commandAuditSubject(row.command),
      },
    });
    if (decision !== "decided") {
      throw new ORPCError("CONFLICT", { message: "This command was already decided." });
    }
    return queuedView(await reloadQueued(row.id), new Date());
  }),
};

export const nodeOperatorRouters = { terminals, queued, commands };
