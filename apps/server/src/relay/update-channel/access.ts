import { currentRelayProtocolVersion, currentRelaySubprotocol } from "./current-protocol.js";

export const UPDATE_CHANNEL_MIN_PROTOCOL_VERSION = "4.0";
export type RelayAccess = "full" | "update_only";

function versionParts(value: unknown): [number, number] | null {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    !/^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.test(value)
  )
    return null;
  const [major, minor] = value.split(".").map(Number);
  return major === undefined || minor === undefined ? null : [major, minor];
}

/** Numeric major.minor ordering. Invalid versions cannot negotiate access. */
export function compareProtocolVersions(a: unknown, b: unknown): number | null {
  const left = versionParts(a);
  const right = versionParts(b);
  if (!left || !right) return null;
  return Math.sign(left[0] - right[0] || left[1] - right[1]);
}

export function classifyRelayHello(
  version: unknown,
): RelayAccess | "upgrade_cli" | "upgrade_server" {
  const order = compareProtocolVersions(version, currentRelayProtocolVersion());
  if (order === null) return "upgrade_cli";
  if (order > 0) return "upgrade_server";
  if (order === 0) return "full";
  const minimum = compareProtocolVersions(version, UPDATE_CHANNEL_MIN_PROTOCOL_VERSION);
  return minimum !== null && minimum >= 0 ? "update_only" : "upgrade_cli";
}

/** A hello must use the major the WebSocket upgrade accepted, even at the current version. */
export function helloSubprotocolRefusal(
  version: unknown,
  subprotocol: string,
): "upgrade_cli" | "upgrade_server" | null {
  const parts = versionParts(version);
  const accepted = /^ws-model-proxy\.relay\.v([1-9]\d*)$/.exec(subprotocol);
  if (!parts || !accepted) return "upgrade_cli";
  const major = Number(accepted[1]);
  if (parts[0] === major) return null;
  return parts[0] > major ? "upgrade_server" : "upgrade_cli";
}

export function acceptedRelaySubprotocols(): ReadonlySet<string> {
  const protocols = new Set([currentRelaySubprotocol()]);
  const major = versionParts(currentRelayProtocolVersion())?.[0] ?? 0;
  for (let version = 4; version <= major; version += 1)
    protocols.add(`ws-model-proxy.relay.v${version}`);
  return protocols;
}

/** Echo an accepted offered token, preferring the server's full protocol. */
export function selectRelaySubprotocol(offered: Iterable<string>): string | false {
  const tokens = new Set(offered);
  if (tokens.has(currentRelaySubprotocol())) return currentRelaySubprotocol();
  const accepted = acceptedRelaySubprotocols();
  for (const token of tokens) if (accepted.has(token)) return token;
  return false;
}

const OUTBOUND_TYPES: ReadonlySet<string> = new Set([
  "hello.challenge",
  "hello.ok",
  "protocol.error",
  "heartbeat.pong",
  "trust.lower",
  "agent.update",
  "agent.update.ack",
]);
export function updateChannelAllowsOutbound(type: string): boolean {
  return OUTBOUND_TYPES.has(type);
}
