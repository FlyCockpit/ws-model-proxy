/**
 * Periodic sweeper for temporary nodes (`Node.removeAfterOfflineMs`).
 *
 * A temporary node unreachable (OFFLINE or crash-stale ONLINE past `NODE_HEARTBEAT_STALE_MS`)
 * for at least `removeAfterOfflineMs` is deleted under the same owner/node write fence as manual
 * deletion (`graphDelete`), except that profile items pinning its always-on runtimes are removed
 * first inside the same transaction (recorded in the audit event) so an expired temporary node
 * is never stranded on `pinned_by_profile`. Re-checking `connectionGeneration` and
 * `NOT: liveNodeWhere(now)` inside the transaction prevents deleting a reconnected node.
 */
import prisma from "@ws-model-proxy/db";
import { graphDelete } from "../lib/graph-write";
import { publishNodeEvent } from "../lib/node-events";
import { liveNodeWhere, nodeLiveness } from "../lib/node-liveness";
import { fabricMemberNodeIds, refreshFabricsHashes } from "./fabrics";

const NOT_RUNNING = ["STOPPED", "FAILED"] as const;
const DEFAULT_SWEEP_PAGE = 50;
const DEFAULT_MAX_DELETES = 50;

export type TemporaryNodeSweepHooks = {
  now?: Date;
  pageSize?: number;
  maxDeletes?: number;
  disconnect?: (nodeId: string, reason: "node_deleted") => Promise<void>;
  definitionChanged?: (nodeIds: readonly string[]) => Promise<void>;
};

type TemporaryNodeSnapshot = {
  id: string;
  userId: string;
  slug: string;
  connection: "ONLINE" | "OFFLINE";
  connectionGeneration: number;
  lastDisconnectedAt: Date | null;
  lastHeartbeatAt: Date | null;
  createdAt: Date;
  removeAfterOfflineMs: bigint | null;
};

/**
 * Pure predicate: whether a node's temporary offline deadline has elapsed at `now`.
 * Covers both recorded `OFFLINE` rows and stale `ONLINE` rows left behind after a server crash.
 */
export function isTemporaryNodeExpired(
  node: Pick<
    TemporaryNodeSnapshot,
    "connection" | "lastDisconnectedAt" | "lastHeartbeatAt" | "createdAt" | "removeAfterOfflineMs"
  >,
  now: Date,
): boolean {
  if (node.removeAfterOfflineMs === null) return false;
  const liveness = nodeLiveness(node, now);
  if (liveness.state === "online") return false;
  const offlineSince =
    liveness.state === "stale"
      ? liveness.since
      : (liveness.since ?? node.lastHeartbeatAt ?? node.createdAt);
  return now.getTime() - offlineSince.getTime() >= Number(node.removeAfterOfflineMs);
}

class TemporaryNodeNotExpired extends Error {}

function errorClass(error: unknown): string {
  return error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error;
}

/**
 * Paginates across temporary nodes (`removeAfterOfflineMs IS NOT NULL`) so older long-retention
 * nodes cannot starve newer short-retention ones, deleting up to `maxDeletes` expired nodes per
 * pass in their own fenced transactions. Returns the count of deleted nodes.
 */
export async function sweepExpiredTemporaryNodes(
  hooks: TemporaryNodeSweepHooks = {},
): Promise<number> {
  const now = hooks.now ?? new Date();
  const pageSize = hooks.pageSize ?? DEFAULT_SWEEP_PAGE;
  const maxDeletes = hooks.maxDeletes ?? DEFAULT_MAX_DELETES;
  let deletedCount = 0;
  let lastSeenId: string | undefined;

  for (;;) {
    const candidates = await prisma.node.findMany({
      where: {
        removeAfterOfflineMs: { not: null },
        NOT: liveNodeWhere(now),
        ...(lastSeenId !== undefined ? { id: { gt: lastSeenId } } : {}),
      },
      select: {
        id: true,
        userId: true,
        slug: true,
        connection: true,
        connectionGeneration: true,
        lastDisconnectedAt: true,
        lastHeartbeatAt: true,
        createdAt: true,
        removeAfterOfflineMs: true,
      },
      orderBy: { id: "asc" },
      take: pageSize,
    });

    for (const candidate of candidates) {
      if (deletedCount >= maxDeletes) return deletedCount;
      if (!isTemporaryNodeExpired(candidate, now)) continue;
      let outcome: { instanceIds: string[]; peers: string[] } | null = null;
      try {
        outcome = await graphDelete(
          { userId: candidate.userId, nodeIds: [candidate.id] },
          async (tx) => {
            const node = await tx.node.findFirst({
              where: { id: candidate.id, userId: candidate.userId },
              select: {
                id: true,
                userId: true,
                slug: true,
                connection: true,
                connectionGeneration: true,
                lastDisconnectedAt: true,
                lastHeartbeatAt: true,
                createdAt: true,
                removeAfterOfflineMs: true,
              },
            });
            if (
              !node ||
              node.connectionGeneration !== candidate.connectionGeneration ||
              !isTemporaryNodeExpired(node, now)
            ) {
              return null;
            }

            const pinnedItems = await tx.profileItem.findMany({
              where: { Runtime: { userId: candidate.userId, nodeId: node.id } },
              select: { id: true, profileId: true, runtimeId: true },
            });
            if (pinnedItems.length > 0) {
              await tx.profileItem.deleteMany({
                where: { id: { in: pinnedItems.map((item) => item.id) } },
              });
            }

            const ranks = await tx.instanceRank.findMany({
              where: {
                nodeId: node.id,
                claim: { not: "RELEASED" },
                Instance: { phase: { notIn: [...NOT_RUNNING] } },
              },
              select: { instanceId: true },
            });
            const reserving = await tx.instanceReservation.findMany({
              where: {
                nodeId: node.id,
                supersededGeneration: null,
                Instance: {
                  Ranks: { some: { claim: { not: "RELEASED" } } },
                  phase: { notIn: [...NOT_RUNNING] },
                },
              },
              select: { instanceId: true },
            });
            const fabricIds = (
              await tx.fabricMember.findMany({
                where: { userId: candidate.userId, nodeId: node.id },
                select: { fabricId: true },
              })
            ).map((row) => row.fabricId);
            const peers = (await fabricMemberNodeIds(tx, candidate.userId, fabricIds)).filter(
              (id) => id !== node.id,
            );

            const deleted = await tx.node.deleteMany({
              where: {
                id: node.id,
                userId: candidate.userId,
                connectionGeneration: node.connectionGeneration,
                removeAfterOfflineMs: { not: null },
                NOT: liveNodeWhere(now),
              },
            });
            if (deleted.count !== 1) {
              // Roll back any profileItem cleanup if the node reconnected or changed before delete.
              throw new TemporaryNodeNotExpired();
            }

            await refreshFabricsHashes(tx, candidate.userId, peers);
            const instanceIds = [...new Set([...ranks, ...reserving].map((row) => row.instanceId))];
            await tx.auditEvent.create({
              data: {
                userId: candidate.userId,
                actor: "SYSTEM",
                actorUserId: candidate.userId,
                action: "node.delete",
                resourceType: "node",
                resourceId: node.id,
                before: { slug: node.slug },
                after: {
                  reason: "temporary_offline_expired",
                  stoppedInstances: instanceIds,
                  ...(pinnedItems.length > 0
                    ? {
                        removedProfileItems: pinnedItems.map((item) => ({
                          profileId: item.profileId,
                          runtimeId: item.runtimeId,
                        })),
                      }
                    : {}),
                },
              },
            });
            return { instanceIds, peers };
          },
        );
      } catch (error) {
        if (error instanceof TemporaryNodeNotExpired) continue;
        console.error("[nodes] temporary node sweep failed", errorClass(error));
        continue;
      }

      if (!outcome) continue;
      deletedCount += 1;
      if (hooks.disconnect) {
        await hooks.disconnect(candidate.id, "node_deleted").catch(() => undefined);
      }
      publishNodeEvent({ type: "node.removed", userId: candidate.userId, nodeId: candidate.id });
      if (outcome.peers.length > 0 && hooks.definitionChanged) {
        await hooks.definitionChanged(outcome.peers).catch(() => undefined);
      }
    }

    if (candidates.length < pageSize) break;
    lastSeenId = candidates[candidates.length - 1]?.id;
  }

  return deletedCount;
}
