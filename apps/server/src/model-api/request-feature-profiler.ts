import type { SurfaceRequestRequirements } from "@ws-model-proxy/api/lib/surface-capabilities";

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function normalizedType(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}

function markMediaType(type: string | undefined, requirements: SurfaceRequestRequirements) {
  if (!type) return;
  if (type === "image" || type === "image_url" || type === "input_image")
    requirements.inputImages = true;
  if (
    type === "audio" ||
    type === "audio_url" ||
    type === "input_audio" ||
    type === "input_audio_buffer"
  )
    requirements.inputAudio = true;
  if (type === "video" || type === "video_url" || type === "input_video")
    requirements.inputVideo = true;
}

/** Conversation items that carry an earlier tool call or its result. */
const TOOL_HISTORY_TYPES = new Set([
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "tool_use",
  "tool_result",
]);

function isToolHistory(item: JsonObject): boolean {
  const role = normalizedType(item.role);
  if (role === "tool" || role === "function") return true;
  if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0) return true;
  if (object(item.function_call)) return true;
  const type = normalizedType(item.type);
  return type !== undefined && TOOL_HISTORY_TYPES.has(type);
}

type InputScan = { toolHistory: boolean };

function visitInput(
  value: unknown,
  requirements: SurfaceRequestRequirements,
  scan: InputScan,
): void {
  if (Array.isArray(value)) {
    for (const item of value) visitInput(item, requirements, scan);
    return;
  }
  const item = object(value);
  if (!item) return;
  markMediaType(normalizedType(item.type), requirements);
  if (isToolHistory(item)) scan.toolHistory = true;
  for (const key of ["content", "input", "messages"] as const) {
    if (key in item) visitInput(item[key], requirements, scan);
  }
}

function profileTools(value: unknown, requirements: SurfaceRequestRequirements) {
  if (!Array.isArray(value) || value.length === 0) return;
  requirements.tools = true;
  for (const tool of value) {
    const type = normalizedType(object(tool)?.type);
    // Function/custom tools execute in the caller. Every other named tool type
    // is provider-hosted (web/file search, computer use, code interpreter, etc.).
    if (type && type !== "function" && type !== "custom") {
      requirements.hostedTools = true;
      return;
    }
  }
}

function structuredOutputRequested(payload: JsonObject): boolean {
  const responseFormat = object(payload.response_format);
  const responseFormatType = normalizedType(responseFormat?.type);
  if (responseFormatType && responseFormatType !== "text") return true;

  const textFormat = object(object(payload.text)?.format);
  const textFormatType = normalizedType(textFormat?.type);
  if (textFormatType && textFormatType !== "text") return true;

  const outputFormat = object(object(payload.output_config)?.format);
  return outputFormat !== undefined;
}

function reasoningRequested(payload: JsonObject): boolean {
  if (payload.reasoning_effort !== undefined && payload.reasoning_effort !== null) return true;
  const reasoning = object(payload.reasoning);
  if (
    reasoning &&
    Object.values(reasoning).some(
      (value) => value !== undefined && value !== null && value !== false,
    )
  )
    return true;
  if (payload.reasoning !== undefined && payload.reasoning !== null && !reasoning) return true;
  const thinking = object(payload.thinking);
  if (!thinking) return payload.thinking !== undefined && payload.thinking !== null;
  return normalizedType(thinking.type) !== "disabled";
}

function isNoneEffort(value: unknown): boolean {
  return normalizedType(value) === "none";
}

function pushLevel(levels: string[], value: unknown) {
  const normalized = normalizedType(value);
  if (normalized && !levels.includes(normalized)) levels.push(normalized);
}

/**
 * Explicit reasoning effort level(s) requested on the wire across OpenAI Chat,
 * OpenAI Responses, and Anthropic Messages payloads (`reasoning_effort`,
 * `reasoning.effort`, `output_config.effort`, `effort`, and Anthropic
 * `thinking: { type: "disabled" }` as `"none"`). Empty when the request does
 * not ask for a specific level (each member then uses its own default).
 */
export function requestedReasoningLevels(payload: JsonObject): string[] {
  const levels: string[] = [];
  pushLevel(levels, payload.reasoning_effort);
  const reasoning = object(payload.reasoning);
  if (reasoning) pushLevel(levels, reasoning.effort);
  const outputConfig = object(payload.output_config);
  if (outputConfig) pushLevel(levels, outputConfig.effort);
  pushLevel(levels, payload.effort);
  const thinking = object(payload.thinking);
  if (thinking && normalizedType(thinking.type) === "disabled" && levels.length === 0) {
    levels.push("none");
  }
  return levels;
}

/** Positive integer `thinking.budget_tokens` for Anthropic `thinking: { type: "enabled" }`. */
export function requestedThinkingBudgetTokens(payload: JsonObject): number | undefined {
  const thinking = object(payload.thinking);
  if (!thinking || normalizedType(thinking.type) !== "enabled") return undefined;
  const budget = thinking.budget_tokens;
  return typeof budget === "number" && Number.isSafeInteger(budget) && budget > 0
    ? budget
    : undefined;
}

/**
 * True when the request's only reasoning control turns reasoning off: `reasoning_effort` and/or
 * `reasoning.effort` set to "none", with no other reasoning or thinking field. The profiler
 * still counts that as a reasoning request, because cloud models without reasoning reject the
 * parameter whatever its value. Local pool members ignore it, so their routing lets it through
 * to a member declared without reasoning.
 */
export function reasoningOnlyTurnedOff(payload: JsonObject): boolean {
  const outputEffort = object(payload.output_config)?.effort;
  const hasEffortField =
    (outputEffort !== undefined && outputEffort !== null) ||
    (payload.effort !== undefined && payload.effort !== null);
  if (!reasoningRequested(payload) && !hasEffortField) return false;
  const effort = payload.reasoning_effort;
  if (effort !== undefined && effort !== null && !isNoneEffort(effort)) return false;
  if (payload.reasoning !== undefined && payload.reasoning !== null) {
    const reasoning = object(payload.reasoning);
    if (!reasoning) return false;
    for (const [key, value] of Object.entries(reasoning)) {
      if (value === undefined || value === null || value === false) continue;
      if (key !== "effort" || !isNoneEffort(value)) return false;
    }
  }
  if (payload.thinking !== undefined && payload.thinking !== null) {
    if (normalizedType(object(payload.thinking)?.type) !== "disabled") return false;
  }
  if (outputEffort !== undefined && outputEffort !== null && !isNoneEffort(outputEffort)) {
    return false;
  }
  if (payload.effort !== undefined && payload.effort !== null && !isNoneEffort(payload.effort)) {
    return false;
  }
  return true;
}

/**
 * Conservatively profiles raw generation payloads for capability routing.
 * This deliberately does not validate or canonicalize the request: native
 * provider extensions must still filter pool candidates before dispatch.
 */
export function profileSurfaceRequest(payload: JsonObject): SurfaceRequestRequirements {
  const requirements: SurfaceRequestRequirements = {};

  const scan: InputScan = { toolHistory: false };
  visitInput(payload.messages, requirements, scan);
  visitInput(payload.input, requirements, scan);
  profileTools(payload.tools, requirements);

  if (
    requirements.tools &&
    (payload.parallel_tool_calls === true ||
      (payload.parallel_tool_calls === undefined &&
        object(payload.tool_choice)?.disable_parallel_tool_use !== true) ||
      object(payload.tool_choice)?.disable_parallel_tool_use === false)
  )
    requirements.parallelTools = true;
  // Tool calls and results in the history need a tool-capable model even when this turn
  // defines no tools (parallelTools stays about this turn's definitions).
  if (scan.toolHistory) requirements.tools = true;
  if (structuredOutputRequested(payload)) requirements.structuredOutput = true;
  if (reasoningRequested(payload)) requirements.reasoning = true;

  const modalities = Array.isArray(payload.modalities) ? payload.modalities : [];
  for (const modality of modalities) {
    const type = normalizedType(modality);
    if (type === "image") requirements.outputImages = true;
    if (type === "audio") requirements.outputAudio = true;
    if (type === "video") requirements.outputVideo = true;
  }
  if (payload.audio !== undefined) requirements.outputAudio = true;

  return requirements;
}
