import { nodeIsLive } from "./node-liveness";
import { NODE_NEEDS_UPDATE_MESSAGE } from "./node-update-messages";
import { refuseAbout } from "./refuse";

export { NODE_NEEDS_UPDATE_MESSAGE, UPDATE_ONLY_FORCE_MESSAGE } from "./node-update-messages";

export function refuseNodeNeedsUpdate(nodeId: string) {
  return refuseAbout("upgrade_wsmp", nodeId, NODE_NEEDS_UPDATE_MESSAGE);
}

export const NODE_UPDATE_ACCESS_SELECT = {
  connection: true,
  lastHeartbeatAt: true,
  protocolVersion: true,
  rejectedProtocolVersion: true,
  rejectedAt: true,
} as const;

export type NodeUpdateAccessRow = {
  connection: "ONLINE" | "OFFLINE";
  lastHeartbeatAt?: Date | null;
  protocolVersion: string | null;
  rejectedProtocolVersion: string | null;
  rejectedAt: Date | null;
};

/**
 * A local authenticated session wins, including FULL access over a stored marker.
 * With no local session, use the durable row so sessions on other replicas work.
 * Only update-only registration writes rejectedProtocolVersion with rejectedAt null;
 * recordRejectedNodeHello always sets rejectedAt, and full registration clears both.
 * The marker is authoritative only while the row is live.
 */
export function nodeUpdateOnly(
  row: NodeUpdateAccessRow,
  localAccess: "full" | "update_only" | null | undefined,
  now = new Date(),
): boolean {
  if (localAccess != null) return localAccess === "update_only";
  return (
    nodeIsLive({ ...row, lastHeartbeatAt: row.lastHeartbeatAt ?? null }, now) &&
    row.rejectedProtocolVersion !== null &&
    row.rejectedAt === null &&
    row.rejectedProtocolVersion === row.protocolVersion
  );
}
