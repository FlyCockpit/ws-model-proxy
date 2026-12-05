/** The release constants stay in frames.ts for the release/compat tooling. Read them here. */
import { RELAY_PROTOCOL_VERSION, RELAY_SUBPROTOCOL } from "../frames.js";

export function currentRelayProtocolVersion(): string {
  return RELAY_PROTOCOL_VERSION;
}

export function currentRelaySubprotocol(): string {
  return RELAY_SUBPROTOCOL;
}
