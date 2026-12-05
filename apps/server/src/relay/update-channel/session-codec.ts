import type { NodeFeatures } from "@ws-model-proxy/api/lib/runtime-spec";
import type { z } from "zod";
import type { NodeToServerControlFrame } from "../frames.js";
import { stringifyWellFormed } from "../wire-text.js";

import { classifyRelayHello } from "./access.js";
import { helloCoreSchema, updateChannelNodeSchema, updateChannelServerSchema } from "./v1.js";

// The v1 transport limit is frozen independently of the current relay.
const RELAY_JSON_CONTROL_MAX_BYTES = 64 * 1024;

type CurrentHello = Extract<NodeToServerControlFrame, { type: "hello" }>;
export type SessionHello = Omit<CurrentHello, "protocolVersion"> & { protocolVersion: string };
export type SessionNodeFrame = Exclude<NodeToServerControlFrame, { type: "hello" }> | SessionHello;

/** Other features cannot enable work or persist old runtime/terminal/file declarations. */
export function updateOnlyFeatures(selfUpdate: NodeFeatures["selfUpdate"]): NodeFeatures {
  return {
    terminals: { supported: false, max: 0, approvalRequired: true },
    operatorTerminals: false,
    files: { roots: null, asRoot: false, source: "disabled" },
    runtimeHosts: [],
    mediaExpand: false,
    liveStt: false,
    jobReservations: false,
    rankIdle: false,
    secrets: [],
    selfUpdate,
  };
}

export function sessionHello(core: z.infer<typeof helloCoreSchema>): SessionHello {
  return {
    ...core,
    features: updateOnlyFeatures(core.features.selfUpdate),
    definitions: [],
    heldMetricCommandsHash: null,
    heldFabricsHash: null,
    heldPortRange: null,
  };
}

/** Size-check before even inspecting the envelope. Never inspect arbitrary large JSON. */
export function controlEnvelope(frame: string): unknown {
  if (Buffer.byteLength(frame, "utf8") > RELAY_JSON_CONTROL_MAX_BYTES) return null;
  try {
    return JSON.parse(frame) as unknown;
  } catch {
    return null;
  }
}

export function helloAccess(frame: string) {
  const envelope = controlEnvelope(frame);
  if (
    !envelope ||
    typeof envelope !== "object" ||
    !("type" in envelope) ||
    envelope.type !== "hello"
  )
    return null;
  return classifyRelayHello("protocolVersion" in envelope ? envelope.protocolVersion : undefined);
}

/** Only the frozen inbound lane is parsed. Everything else is silently discarded. */
export function parseUpdateOnlyFrame(frame: string, allowHello = false): SessionNodeFrame | null {
  const envelope = controlEnvelope(frame);
  if (!envelope || typeof envelope !== "object" || !("type" in envelope)) return null;
  if (
    !["hello", "heartbeat", "node.state", "agent.update.progress"].includes(String(envelope.type))
  )
    return null;
  if (envelope.type === "hello" && !allowHello) return null;
  const parsed = updateChannelNodeSchema.parse(envelope);
  if (parsed.type === "hello") return sessionHello(parsed);
  if (parsed.type === "node.state")
    return { ...parsed, features: updateOnlyFeatures(parsed.features.selfUpdate) };
  return parsed;
}

/** The frozen lane never validates against the current relay union. */
export function encodeUpdateOnlyFrame(frame: unknown): string {
  const checked = updateChannelServerSchema.parse(frame);
  const encoded = stringifyWellFormed(checked);
  if (Buffer.byteLength(encoded, "utf8") > RELAY_JSON_CONTROL_MAX_BYTES)
    throw new Error("Update channel frame exceeds 64 KiB.");
  return encoded;
}
