/**
 * Durable node connection state for relay 4.0 (spec §3.1, §4.2): the hello registration, the
 * heartbeat, `node.state`, and the disconnect. Every write is fenced by the node's
 * `connectionGeneration` (+1 per accepted hello), so a stale session's heartbeat or
 * disconnect can never overwrite a successor, in this process or another replica.
 *
 * These are status columns of `node` (connection, heartbeat, versions, trust as reported,
 * features, held state), which the graph-write fence leaves unfenced (§2.14): each write is
 * one statement on one row. Except a trust change: it takes the owner's fence first
 * (`trustChangeFence`), like a person's lowering. The disconnect (connection OFFLINE plus the node's targets'
 * circuit) is `disconnectNodeAtGeneration` in `@ws-model-proxy/api/lib/pool-routing`. Runtime inventory → runtimes/models/instances/targets is lane A2
 * and arrives through the session manager's node frame handlers.
 */
import type { NodeBuild, NodeEnvironment } from "@ws-model-proxy/api/lib/agent-update-wire";
import { NODE_HEARTBEAT_STALE_MS } from "@ws-model-proxy/api/lib/node-liveness";
import type { NodeFeatures } from "@ws-model-proxy/api/lib/runtime-spec";
import prisma, { type Prisma } from "@ws-model-proxy/db";
import {
  acquireFences,
  fences,
  runCapacityOrderedTransaction,
} from "@ws-model-proxy/db/capacity-lock-order";
import { DbNull } from "@ws-model-proxy/db/json-null";
import { userCredentialAccessBlocked } from "@ws-model-proxy/db/user-deletion-access";
import type { HeldDefinition, NodeTrustWire } from "./frames.js";
import type { NodeIdentity } from "./node-credential-auth.js";

export class RelayRegistrationError extends Error {
  constructor(
    message: string,
    public readonly code: "access_denied" | "protocol_error" | "identity_mismatch",
  ) {
    super(message);
    this.name = "RelayRegistrationError";
  }
}

/** A reported hostname is display-only: control/format characters stripped, bounded. */
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;
const HOSTNAME_MAX_LENGTH = 253;

export function normalizeReportedHostname(value: string | undefined): string | null {
  if (value === undefined) return null;
  const clean = value.replace(INVISIBLE_CHARACTERS, "").trim();
  if (clean.length === 0) return null;
  return Array.from(clean).slice(0, HOSTNAME_MAX_LENGTH).join("");
}

type Tx = Prisma.TransactionClient;
type NodeTrustColumn = "FULL" | "RELAY" | null;

/**
 * A trust change the node reports waits for the owner's fence: admission and every agent
 * authorization read trust under it (placement, an agent's stop, restart, release), so none of
 * them commits on a trust that changed after it read it. Then the node's trust columns are read
 * again: a person's lowering may have committed meanwhile. Unchanged trust takes no fence (a
 * hello or `node.state` of a busy owner never waits for it).
 */
async function trustChangeFence(
  tx: Tx,
  userId: string,
  nodeId: string,
): Promise<{ trust: NodeTrustColumn; trustLowerRequestedAt: Date | null } | null> {
  await acquireFences(tx, [fences.owner(userId)]);
  return tx.node.findUnique({
    where: { id: nodeId },
    select: { trust: true, trustLowerRequestedAt: true },
  });
}

/** The node's trust columns are still as read (`trustChangeFence` otherwise). */
function trustUnchangedWhere(read: {
  trust: NodeTrustColumn;
  trustLowerRequestedAt: Date | null;
}): Prisma.NodeWhereInput {
  return { trust: read.trust, trustLowerRequestedAt: read.trustLowerRequestedAt };
}

export function trustToDb(value: NodeTrustWire): "FULL" | "RELAY" {
  return value === "full" ? "FULL" : "RELAY";
}

/**
 * The lower-request columns after the node reports `reported` (was `stored`). The node
 * confirming a person's lowering ends the request but keeps who lowered it (the trust card's
 * "changed by"); any other trust change was made on the node, so it clears who.
 */
export function trustLowerColumns(
  stored: "FULL" | "RELAY" | null,
  reported: "FULL" | "RELAY",
  lowerPending: boolean,
): { trustLowerRequestedAt?: null; trustLowerRequestedBy?: null } {
  // While a person's lowering is pending, who asked stays (a first hello may still say FULL).
  if (lowerPending) return reported === "RELAY" ? { trustLowerRequestedAt: null } : {};
  if (stored !== reported) return { trustLowerRequestedBy: null };
  return {};
}

export type NodeHelloFacts = {
  slug: string;
  hostname?: string;
  version?: string;
  identityPublicKey: string;
  trust: NodeTrustWire;
  features: NodeFeatures;
  /** The build and optional environment the node reports. */
  build: NodeBuild;
  environment?: NodeEnvironment;
  definitions: HeldDefinition[];
  heldMetricCommandsHash: string | null;
  heldFabricsHash: string | null;
};

export type NodeRegistration = {
  nodeId: string;
  userId: string;
  slug: string;
  connectionGeneration: number;
  /** As the server applies it: RELAY while a person's lowering is pending. */
  effectiveTrust: NodeTrustWire;
  /** A person lowered trust and the node still reports Full control: send `trust.lower`. */
  trustLowerPending: boolean;
  /** When the pending lowering was requested (the `trust.lower` frame carries it). */
  trustLowerRequestedAt: Date | null;
};

/**
 * Registers an accepted hello: checks the credential, its identity key and the node slug,
 * then marks the node ONLINE under a new connection generation and stores what the node
 * reported. Throws {@link RelayRegistrationError} for a refusal.
 */
export async function registerNodeHello(input: {
  identity: NodeIdentity;
  hello: NodeHelloFacts;
  protocolVersion: string;
  updateOnly?: boolean;
  now?: Date;
}): Promise<NodeRegistration> {
  const { identity, hello } = input;
  const now = input.now ?? new Date();
  return runCapacityOrderedTransaction(prisma, async (tx) => {
    const credential = await tx.nodeCredential.findUnique({
      where: { id: identity.credentialId },
      select: {
        revokedAt: true,
        identityPublicKey: true,
        User: { select: { banned: true, banExpires: true, deletionRequestedAt: true } },
        Node: {
          select: {
            id: true,
            userId: true,
            slug: true,
            trust: true,
            trustLowerRequestedAt: true,
          },
        },
      },
    });
    if (!credential || credential.revokedAt !== null) {
      throw new RelayRegistrationError("The node credential was revoked.", "access_denied");
    }
    if (userCredentialAccessBlocked(credential.User, now)) {
      throw new RelayRegistrationError("The node's owner is not active.", "access_denied");
    }
    let node = credential.Node;
    if (node.id !== identity.nodeId || node.userId !== identity.userId) {
      throw new RelayRegistrationError("The node credential was rebound.", "access_denied");
    }
    if (credential.identityPublicKey !== hello.identityPublicKey) {
      throw new RelayRegistrationError(
        "This copy of wsmp has another identity key than the one enrolled. Enroll it again with a new code.",
        "identity_mismatch",
      );
    }
    if (node.slug !== hello.slug) {
      throw new RelayRegistrationError(
        `This node is enrolled as ${node.slug}. Set that name in wsmp or enroll it again.`,
        "identity_mismatch",
      );
    }
    const reportedTrust = trustToDb(hello.trust);
    const dataFor = (trust: {
      trust: NodeTrustColumn;
      trustLowerRequestedAt: Date | null;
    }): Prisma.NodeUpdateManyMutationInput => ({
      connection: "ONLINE",
      connectionGeneration: { increment: 1 },
      lastConnectedAt: now,
      lastHeartbeatAt: now,
      cliVersion: hello.version ?? null,
      protocolVersion: input.protocolVersion,
      hostname: normalizeReportedHostname(hello.hostname),
      // Full access clears the upgrade marker; update-only keeps the node flagged for an update.
      rejectedProtocolVersion: input.updateOnly ? input.protocolVersion : null,
      rejectedCliVersion: null,
      rejectedAt: null,
      trust: reportedTrust,
      ...(trust.trust !== reportedTrust ? { trustChangedAt: now } : {}),
      ...trustLowerColumns(trust.trust, reportedTrust, trust.trustLowerRequestedAt !== null),
      features: hello.features as Prisma.InputJsonValue,
      featuresAt: now,
      // Each hello replaces the build and any optional environment facts.
      cliBuild: hello.build as Prisma.InputJsonValue,
      ...(!input.updateOnly
        ? {
            environment:
              hello.environment && Object.keys(hello.environment).length > 0
                ? (hello.environment as Prisma.InputJsonValue)
                : DbNull,
            heldDefinitions: hello.definitions as Prisma.InputJsonValue,
            heldMetricCommandsHash: hello.heldMetricCommandsHash,
            heldFabricsHash: hello.heldFabricsHash,
          }
        : {}),
    });
    // Trust as read is unchanged: the row is locked only while it still is
    // (`trustUnchangedWhere`), so a change that committed since is never overwritten without the
    // owner's fence (and none commits before this write: it waits on the row).
    const unchanged =
      node.trust === reportedTrust &&
      (
        await tx.node.updateMany({
          where: { id: node.id, ...trustUnchangedWhere(node) },
          data: { trust: reportedTrust },
        })
      ).count === 1;
    if (!unchanged) {
      const fenced = await trustChangeFence(tx, node.userId, node.id);
      if (fenced) node = { ...node, ...fenced };
    }
    const lowerPending = node.trustLowerRequestedAt !== null;
    let persistedFeatures: Prisma.InputJsonValue = hello.features as Prisma.InputJsonValue;
    if (input.updateOnly) {
      // Lock before merging: a frozen hello knows only selfUpdate.
      await tx.node.updateMany({ where: { id: node.id }, data: { trust: reportedTrust } });
      const current = await tx.node.findUnique({
        where: { id: node.id },
        select: { features: true },
      });
      persistedFeatures = {
        ...featureObject(current?.features),
        selfUpdate: hello.features.selfUpdate,
      };
    }
    const updated = await tx.node.update({
      where: { id: node.id },
      data: {
        ...dataFor(node),
        features: persistedFeatures,
      },
      select: { connectionGeneration: true },
    });
    await tx.nodeCredential.update({
      where: { id: identity.credentialId },
      data: { lastUsedAt: now },
    });
    const trustLowerPending = lowerPending && reportedTrust === "FULL";
    return {
      nodeId: node.id,
      userId: node.userId,
      slug: node.slug,
      connectionGeneration: updated.connectionGeneration,
      effectiveTrust: trustLowerPending ? "relay" : hello.trust,
      trustLowerPending,
      trustLowerRequestedAt: trustLowerPending ? node.trustLowerRequestedAt : null,
    };
  });
}

function generationFence(generation: number | null): number | null {
  return generation !== null && Number.isInteger(generation) && generation >= 1 ? generation : null;
}

export type NodeHeartbeatResult =
  | "ok"
  | "stale_generation"
  | "credential_revoked"
  | "owner_blocked";

export type NodeStateWriteResult =
  | { status: "applied"; trustLowerPending: boolean }
  | { status: "stale" };

export type SessionAuthorityProbe = {
  nodeId: string;
  credentialId: string;
  connectionGeneration: number | null;
};

export type SessionAuthorityLoss = "credential_revoked" | "owner_blocked" | "stale_generation";

/** Refreshes the heartbeat while the credential, owner and node generation are still authoritative. */
export async function writeNodeHeartbeat(
  nodeId: string,
  generation: number | null,
  now: Date,
  /** An update-only session's protocol: its heartbeat re-stamps the durable update-only marker. */
  updateOnlyProtocolVersion: string | null = null,
  credentialId?: string,
): Promise<NodeHeartbeatResult> {
  const fence = generationFence(generation);
  if (fence === null) return "stale_generation";
  if (credentialId !== undefined) {
    const credential = await prisma.nodeCredential.findUnique({
      where: { id: credentialId },
      select: {
        revokedAt: true,
        Node: { select: { id: true } },
        User: { select: { banned: true, banExpires: true, deletionRequestedAt: true } },
      },
    });
    if (!credential || credential.revokedAt !== null || credential.Node.id !== nodeId) {
      return "credential_revoked";
    }
    if (userCredentialAccessBlocked(credential.User, now)) {
      return "owner_blocked";
    }
  }
  const updated = await prisma.node.updateMany({
    where: { id: nodeId, connectionGeneration: fence, connection: "ONLINE" },
    // A refused hello may have overwritten the marker while this session's writes were stale;
    // the live session (fenced by its generation) restores it, as its registration wrote it.
    data:
      updateOnlyProtocolVersion === null
        ? { lastHeartbeatAt: now }
        : {
            lastHeartbeatAt: now,
            rejectedProtocolVersion: updateOnlyProtocolVersion,
            rejectedCliVersion: null,
            rejectedAt: null,
          },
  });
  return updated.count === 1 ? "ok" : "stale_generation";
}

/**
 * Batch-checks active relay sessions against durable credential, owner and connection-generation
 * authority so cross-replica revocations, owner bans/deletions and superseded generations close
 * even when no heartbeat or NOTIFY arrives.
 */
export async function checkSessionsAuthority(
  probes: readonly SessionAuthorityProbe[],
  now: Date,
): Promise<Array<{ index: number; loss: SessionAuthorityLoss }>> {
  if (probes.length === 0) return [];
  const credentialIds = [...new Set(probes.map((probe) => probe.credentialId))];
  const nodeIds = [
    ...new Set(
      probes.filter((probe) => probe.connectionGeneration !== null).map((probe) => probe.nodeId),
    ),
  ];
  const [credentials, nodes] = await Promise.all([
    prisma.nodeCredential.findMany({
      where: { id: { in: credentialIds } },
      select: {
        id: true,
        nodeId: true,
        revokedAt: true,
        User: { select: { banned: true, banExpires: true, deletionRequestedAt: true } },
      },
    }),
    nodeIds.length > 0
      ? prisma.node.findMany({
          where: { id: { in: nodeIds } },
          select: { id: true, connection: true, connectionGeneration: true },
        })
      : Promise.resolve([]),
  ]);
  const credentialById = new Map(credentials.map((row) => [row.id, row]));
  const nodeById = new Map(nodes.map((row) => [row.id, row]));
  const losses: Array<{ index: number; loss: SessionAuthorityLoss }> = [];
  for (let index = 0; index < probes.length; index++) {
    const probe = probes[index];
    if (!probe) continue;
    const credential = credentialById.get(probe.credentialId);
    if (!credential || credential.revokedAt !== null || credential.nodeId !== probe.nodeId) {
      losses.push({ index, loss: "credential_revoked" });
      continue;
    }
    if (userCredentialAccessBlocked(credential.User, now)) {
      losses.push({ index, loss: "owner_blocked" });
      continue;
    }
    if (probe.connectionGeneration !== null) {
      const node = nodeById.get(probe.nodeId);
      if (
        node?.connection !== "ONLINE" ||
        node.connectionGeneration !== probe.connectionGeneration
      ) {
        losses.push({ index, loss: "stale_generation" });
      }
    }
  }
  return losses;
}

/**
 * `node.state`: the node's trust and features changed (a `wsmp trust` change, a lowering it
 * applied, hot reload). Returns explicit `"applied"` only when exactly one row at this
 * connection generation was updated, or `"stale"` when the session lost generation authority.
 */
export async function writeNodeState(input: {
  nodeId: string;
  generation: number | null;
  trust: NodeTrustWire;
  features: NodeFeatures;
  now: Date;
  updateOnly?: boolean;
}): Promise<NodeStateWriteResult> {
  const fence = generationFence(input.generation);
  if (fence === null) return { status: "stale" };
  const read = await prisma.node.findUnique({
    where: { id: input.nodeId },
    select: { userId: true, trust: true, trustLowerRequestedAt: true, connectionGeneration: true },
  });
  if (!read || read.connectionGeneration !== fence) return { status: "stale" };
  const reportedTrust = trustToDb(input.trust);
  // `unchanged`: written only while the trust columns are still as read (no fence taken).
  const write = async (
    tx: Tx,
    node: { trust: NodeTrustColumn; trustLowerRequestedAt: Date | null },
    unchanged: boolean,
  ): Promise<NodeStateWriteResult | null> => {
    const lowerPending = node.trustLowerRequestedAt !== null;
    const written = await tx.node.updateMany({
      where: {
        id: input.nodeId,
        connectionGeneration: fence,
        connection: "ONLINE",
        ...(unchanged ? trustUnchangedWhere(node) : {}),
      },
      data: {
        trust: reportedTrust,
        ...(node.trust !== reportedTrust ? { trustChangedAt: input.now } : {}),
        ...trustLowerColumns(node.trust, reportedTrust, lowerPending),
        features: input.updateOnly
          ? {
              ...featureObject(
                (
                  await tx.node.findUnique({
                    where: { id: input.nodeId },
                    select: { features: true },
                  })
                )?.features,
              ),
              selfUpdate: input.features.selfUpdate,
            }
          : (input.features as Prisma.InputJsonValue),
        featuresAt: input.now,
      },
    });
    if (written.count === 1) {
      return { status: "applied", trustLowerPending: lowerPending && reportedTrust === "FULL" };
    }
    return unchanged ? null : { status: "stale" };
  };
  if (input.updateOnly) {
    return runCapacityOrderedTransaction(prisma, async (tx) => {
      const node = await trustChangeFence(tx, read.userId, input.nodeId);
      if (!node) return { status: "stale" };
      const locked = await tx.node.updateMany({
        where: { id: input.nodeId, connectionGeneration: fence, connection: "ONLINE" },
        data: { connectionGeneration: fence },
      });
      if (locked.count !== 1) return { status: "stale" };
      return (await write(tx, node, false)) ?? { status: "stale" };
    });
  }
  // Unchanged as read and still so when written: no fence. Otherwise (it changed, or a change
  // committed since the read) under the owner's fence, from the columns read again there.
  const fast = read.trust === reportedTrust ? await write(prisma, read, true) : null;
  if (fast) return fast;
  return runCapacityOrderedTransaction(prisma, async (tx) => {
    const node = await trustChangeFence(tx, read.userId, input.nodeId);
    if (!node) return { status: "stale" };
    return (await write(tx, node, false)) ?? { status: "stale" };
  });
}

/**
 * The node's trust as stored (what it last reported, and a person's pending lowering) for the
 * connection generation that wrote it: what a session's trust is set from (`syncTrust` in the
 * session manager). Null when the node is gone.
 */
export async function readNodeTrust(nodeId: string): Promise<{
  trust: NodeTrustColumn;
  trustLowerRequestedAt: Date | null;
  connectionGeneration: number;
} | null> {
  return prisma.node.findUnique({
    where: { id: nodeId },
    select: { trust: true, trustLowerRequestedAt: true, connectionGeneration: true },
  });
}

/** Remembers an identity-key refusal on the credential (the node page shows it). */
export async function recordNodeIdentityRefusal(
  identity: NodeIdentity,
  reason: string,
  now: Date,
): Promise<void> {
  await prisma.nodeCredential.updateMany({
    where: { id: identity.credentialId },
    data: { lastRefusedAt: now, lastRefusedReason: reason },
  });
}

/** Remembers a protocol refusal at most once a minute, including repeated upgrade attempts. */
export async function recordRejectedNodeHello(
  identity: NodeIdentity,
  rejected: { protocolVersion: string | null; cliVersion: string | null },
  now: Date,
): Promise<void> {
  await prisma.node.updateMany({
    where: {
      id: identity.nodeId,
      userId: identity.userId,
      OR: [{ rejectedAt: null }, { rejectedAt: { lt: new Date(now.getTime() - 60_000) } }],
      // A bearer credential alone cannot replace a live session's access marker.
      // Spell out nullable columns: SQL NOT-equals alone excludes NULL rows too.
      AND: [
        {
          OR: [
            { connection: "OFFLINE" },
            { lastHeartbeatAt: { lt: new Date(now.getTime() - NODE_HEARTBEAT_STALE_MS) } },
            { rejectedAt: { not: null } },
            { rejectedProtocolVersion: null },
            { protocolVersion: null },
            { NOT: { rejectedProtocolVersion: { equals: prisma.node.fields.protocolVersion } } },
          ],
        },
      ],
    },
    data: {
      rejectedProtocolVersion: rejected.protocolVersion,
      rejectedCliVersion: rejected.cliVersion,
      rejectedAt: now,
    },
  });
}

/** `node.info` (once a connection) and the latest `node.metrics` sample (at most once a minute). */
export async function writeNodeTelemetry(
  nodeId: string,
  data:
    | { nodeInfo: Prisma.InputJsonValue; nodeInfoAt: Date }
    | { nodeMetrics: Prisma.InputJsonValue; nodeMetricsAt: Date },
  condition: Prisma.NodeWhereInput = {},
): Promise<void> {
  await prisma.node.updateMany({ where: { ...condition, id: nodeId }, data });
}

/** Preserve declarations outside the frozen core. Live access gates ignore them. */
function featureObject(value: Prisma.JsonValue | undefined): Prisma.InputJsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
