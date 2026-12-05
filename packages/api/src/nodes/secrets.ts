/**
 * Node secrets (owner decision round 3): write-only. The value exists only in this call's input
 * and in the relay `secret.set` frame; it is never stored, logged, audited or returned. Both
 * procedures are in SENSITIVE_INPUT_PROCEDURES (generic input/error logging skips them). The
 * audit row names the secret, never its value.
 */
import { ORPCError } from "@orpc/server";
import prisma from "@ws-model-proxy/db";
import type { Context } from "../context";
import { contractProcedure, type SignedInContext } from "../contract-procedure";
import { nodesContract as c } from "../contracts/nodes";
import { assertAgentNode, assertAgentScope, callerActor } from "../lib/caller-actor";
import { nodeIsLive } from "../lib/node-liveness";
import type { NodeSecretWriteResult } from "../lib/node-relay-services";
import {
  NODE_UPDATE_ACCESS_SELECT,
  nodeUpdateOnly,
  refuseNodeNeedsUpdate,
} from "../lib/node-update-access";
import { notFound, refuseAbout } from "../lib/refuse";
import { nodeFeaturesSchema } from "../lib/runtime-spec";
import { isFullControl } from "./trust";

async function secretTarget(context: SignedInContext, nodeId: string) {
  assertAgentScope(context.auth, "nodes:manage");
  assertAgentNode(context.auth, nodeId);
  const userId = context.session.user.id;
  const node = await prisma.node.findFirst({
    where: { id: nodeId, userId },
    select: {
      id: true,
      ...NODE_UPDATE_ACCESS_SELECT,
      trust: true,
      trustChangedAt: true,
      trustLowerRequestedAt: true,
    },
  });
  if (!node) throw notFound("That node does not exist.");
  if (nodeUpdateOnly(node, context.services?.nodes?.relayAccess?.(node.id)))
    throw refuseNodeNeedsUpdate(node.id);
  if (!isFullControl(node))
    throw refuseAbout(
      "secret_needs_node",
      node.id,
      "This node is Relay only: set the secret with `wsmp secret set NAME` on the node.",
    );
  // A secret goes only over a live session: a row left ONLINE with a stale heartbeat has none.
  if (!nodeIsLive(node, new Date()))
    throw refuseAbout(
      "node_offline",
      node.id,
      "The node is offline; a secret goes straight to the node, so it must be connected.",
    );
  const writeSecrets = context.services?.nodes?.writeSecrets;
  if (!writeSecrets)
    throw refuseAbout(
      "secret_needs_node",
      node.id,
      "This server cannot send secrets to nodes yet: use `wsmp secret set NAME` on the node.",
      "PRECONDITION_FAILED",
    );
  // The relay's own errors never reach the caller or the generic error log: they could
  // carry the frame (and so the value). A fixed error replaces them.
  const send: typeof writeSecrets = async (request) => {
    try {
      return await writeSecrets(request);
    } catch {
      throw new ORPCError("BAD_GATEWAY", { message: "The node did not answer the secret write." });
    }
  };
  return { userId, node, writeSecrets: send };
}

const SECRET_REFUSALS = ["invalid", "store_failed", "limit"] as const;

function failed(result: NodeSecretWriteResult | undefined, nodeId: string): never {
  if (result?.reason === "trust_relay")
    throw refuseAbout(
      "secret_needs_node",
      nodeId,
      "The node is Relay only: set the secret with `wsmp secret set NAME` on it.",
    );
  // Only a known reason code reaches the message, never text the node sent.
  const reason = SECRET_REFUSALS.find((known) => known === result?.reason) ?? "no answer";
  throw new ORPCError("CONFLICT", { message: `The node did not store the secret (${reason}).` });
}

/**
 * Keeps the stored secret NAMES (`features.secrets`) in step with a write the node confirmed,
 * so `nodes.get` lists them at once. The node also reports its full list (`node.state`), which
 * stays authoritative; this only closes the gap until it lands. Never stores a value.
 * One compare-and-set statement: when `node.state` replaced the features since the read, the
 * write is skipped (the node's own list already has the name).
 */
async function recordSecretName(
  userId: string,
  nodeId: string,
  name: string,
  updatedAt: string | null,
): Promise<void> {
  const row = await prisma.node.findFirst({
    where: { id: nodeId, userId },
    select: { features: true },
  });
  // A stored pre-release report can have retired top-level fields; drop them on write.
  const features = nodeFeaturesSchema.strip().safeParse(row?.features);
  if (!features.success) {
    // The node's next `node.state` still lists the name. Node id and reason only: never the
    // stored features or a value.
    const issue = features.error.issues[0];
    const reason = !row
      ? "node not found"
      : row.features === null
        ? "no features reported yet"
        : `stored features unreadable (${issue?.code ?? "invalid"} at ${issue?.path.map(String).join(".") || "root"})`;
    console.warn(`[nodes.secrets] secret name list not updated for node ${nodeId}: ${reason}`);
    return;
  }
  const others = features.data.secrets.filter((secret) => secret.name !== name);
  const secrets = updatedAt === null ? others : [...others, { name, updatedAt }];
  secrets.sort((a, b) => a.name.localeCompare(b.name));
  await prisma.node.updateMany({
    where: { id: nodeId, userId, features: { equals: row?.features ?? undefined } },
    data: { features: { ...features.data, secrets }, featuresAt: new Date() },
  });
}

async function auditSecret(
  context: Context,
  userId: string,
  nodeId: string,
  subject: string,
  note: string | undefined,
): Promise<void> {
  const actor = callerActor(context.auth, userId);
  const now = new Date();
  await prisma.nodeAuditEvent.create({
    data: {
      userId,
      nodeId,
      actor: actor.actor,
      agentTokenId: actor.agentTokenId,
      mcpGrantId: actor.mcpGrantId,
      kind: "node_update",
      subject,
      outcome: "completed",
      reason: note ?? null,
      startedAt: now,
      finishedAt: now,
    },
  });
}

export const secretProcedures = {
  set: contractProcedure(c.secrets.set).handler(async ({ context, input }) => {
    const { userId, node, writeSecrets } = await secretTarget(context, input.nodeId);
    const [result] = await writeSecrets({
      nodeId: node.id,
      userId,
      set: [{ name: input.name, value: input.value }],
      delete: [],
    });
    if (result?.name !== input.name || result.status !== "set") failed(result, node.id);
    const updatedAt = result.updatedAt ?? new Date().toISOString();
    await recordSecretName(userId, node.id, input.name, updatedAt);
    await auditSecret(context, userId, node.id, `secret:set:${input.name}`, input.note);
    return { name: input.name, updatedAt };
  }),

  delete: contractProcedure(c.secrets.delete).handler(async ({ context, input }) => {
    const { userId, node, writeSecrets } = await secretTarget(context, input.nodeId);
    const [result] = await writeSecrets({
      nodeId: node.id,
      userId,
      set: [],
      delete: [input.name],
    });
    if (
      result?.name !== input.name ||
      (result.status !== "deleted" && result.status !== "not_found")
    )
      failed(result, node.id);
    await recordSecretName(userId, node.id, input.name, null);
    await auditSecret(context, userId, node.id, `secret:delete:${input.name}`, input.note);
    return { ok: true as const };
  }),
};
