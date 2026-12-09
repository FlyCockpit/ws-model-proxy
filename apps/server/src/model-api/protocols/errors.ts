import {
  MAX_REQUEST_JSON_DEPTH,
  REQUEST_JSON_DEPTH_ERROR,
  requestJsonDepthExceeded,
} from "../request-json-depth.js";
import type { ProtocolSurface } from "./canonical.js";

export class AdapterError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly parameter?: string,
  ) {
    super(message);
    this.name = "AdapterError";
  }
}

/** Every JSON-string expansion has its own depth-0 acceptance boundary. */
export function parseEmbeddedJson(value: string, parameter: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    invalid(parameter, "must be a complete JSON object");
  }
  if (requestJsonDepthExceeded(parsed))
    throw new AdapterError("request_json_depth_exceeded", REQUEST_JSON_DEPTH_ERROR, parameter);
  return parsed;
}

/** Provider JSON uses the same serializer bound, with an upstream error contract. */
export function assertResponseJsonDepth(value: unknown, parameter: string): void {
  if (requestJsonDepthExceeded(value))
    throw new AdapterError(
      "response_json_depth_exceeded",
      `provider response JSON nesting exceeds ${MAX_REQUEST_JSON_DEPTH} levels`,
      parameter,
    );
}

export function parseResponseEmbeddedJson(value: string, parameter: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new AdapterError(
      "invalid_response",
      "Provider tool arguments must be a complete JSON object.",
      parameter,
    );
  }
  assertResponseJsonDepth(parsed, parameter);
  return parsed;
}

export function isResponseDepthError(error: unknown): error is AdapterError {
  return error instanceof AdapterError && error.code === "response_json_depth_exceeded";
}

export function isRequestDepthError(error: unknown): error is AdapterError {
  return error instanceof AdapterError && error.code === "request_json_depth_exceeded";
}

export function unsupported(parameter: string, reason = "is not safely adaptable"): never {
  throw new AdapterError("unsupported_feature", `${parameter} ${reason}.`, parameter);
}

export function invalid(parameter: string, reason: string): never {
  throw new AdapterError("invalid_request", `${parameter} ${reason}.`, parameter);
}

/** Wire keys and identifiers can appear in diagnostic paths only as protocol identifiers. */
export function adapterParameterIdentifier(value: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(value) ? value : "<unknown_key>";
}

const MAX_LOGGED_PARAMETER_CHARS = 128;

/** Server-issued ids and an optional recorder for the attempt’s bounded rejection detail. */
export type AdapterLogContext = {
  relayRequestId?: string;
  poolMemberId?: string;
  executionTargetId?: string;
  onRejection?: (detail: string) => void;
};

// I6. Persist a bounded code and parameter path only. Adapter messages may contain upstream data.
export function adapterErrorDetail(error: unknown): string | null {
  if (!(error instanceof AdapterError) || error.code === "cancelled") return null;
  const code = /^[a-z0-9_]{1,64}$/u.test(error.code) ? error.code : "unknown";
  const parameter = error.parameter?.replace(/[^ -~]/gu, "?").slice(0, 127);
  return parameter ? `${code}:${parameter}` : code;
}

/**
 * Operator log for an upstream reply the adapter rejected. Logs `code`,
 * the bounded `parameter` and the request/target ids. Some messages embed upstream values.
 * Cancellation is not a rejection.
 */
export function logAdapterRejection(
  error: unknown,
  direction: { source: ProtocolSurface; target: ProtocolSurface },
  context: AdapterLogContext = {},
) {
  if (!(error instanceof AdapterError)) return;
  const detail = adapterErrorDetail(error);
  if (detail === null) return;
  context.onRejection?.(detail);
  console.warn("[model-api] adapter rejected upstream reply", {
    source: direction.source,
    target: direction.target,
    code: error.code,
    parameter: error.parameter?.slice(0, MAX_LOGGED_PARAMETER_CHARS) ?? null,
    ...(context.relayRequestId ? { relayRequestId: context.relayRequestId } : {}),
    ...(context.poolMemberId ? { poolMemberId: context.poolMemberId } : {}),
    ...(context.executionTargetId ? { executionTargetId: context.executionTargetId } : {}),
  });
}
