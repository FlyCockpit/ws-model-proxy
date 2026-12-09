import type {
  CanonicalText,
  CanonicalTool,
  CanonicalToolChoice,
  CanonicalUsage,
  ProtocolSurface,
} from "./canonical.js";
import { AdapterError, adapterParameterIdentifier, invalid, unsupported } from "./errors.js";

export function object(value: unknown, parameter = "body"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(parameter, "must be an object");
  return value as Record<string, unknown>;
}

export function string(value: unknown, parameter: string): string {
  if (typeof value !== "string" || value.length === 0)
    invalid(parameter, "must be a non-empty string");
  return value;
}

export function rejectUnknown(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
) {
  const set = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !set.has(key));
  if (unknown !== undefined) {
    // Strict objects reject every unknown key, including empty keys.
    const field = adapterParameterIdentifier(unknown);
    unsupported(`${path}.${field}`, "has unknown semantics and is not safely adaptable");
  }
}

const MAX_LOGGED_FIELDS = 10;
const MAX_LOGGED_FIELD_CHARS = 64;
/** Distinct ignored names a stream's `seen` set records and logs. */
export const MAX_LOGGED_FIELDS_PER_STREAM = 16;
const STREAM_CAP_NOTICE = "\0capped";

/**
 * Drop envelope keys that are not allowlisted. Log names only, and only when
 * one was ignored. Names come from upstream, so the log holds at most
 * MAX_LOGGED_FIELDS names of MAX_LOGGED_FIELD_CHARS each plus an omitted count.
 * With a per-stream `seen` set, each distinct name is logged once, and only the
 * first MAX_LOGGED_FIELDS_PER_STREAM names are recorded: after that one line
 * notes the cap and later names are neither stored nor logged.
 */
export function ignoreUnknownEnvelopeFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  seen?: Set<string>,
) {
  const set = new Set(allowed);
  const fields = Object.keys(value)
    .filter((key) => !set.has(key))
    .map((key) => key.slice(0, MAX_LOGGED_FIELD_CHARS));
  let overflow = 0;
  const fresh = [...new Set(fields)].filter((field) => {
    if (!seen) return true;
    const key = `${path}\0${field}`;
    if (seen.has(key)) return false;
    if (seen.size - (seen.has(STREAM_CAP_NOTICE) ? 1 : 0) >= MAX_LOGGED_FIELDS_PER_STREAM) {
      overflow += 1;
      return false;
    }
    seen.add(key);
    return true;
  });
  const capNotice = overflow > 0 && seen !== undefined && !seen.has(STREAM_CAP_NOTICE);
  if (capNotice) seen.add(STREAM_CAP_NOTICE);
  if (fresh.length === 0 && !capNotice) return;
  const logged = fresh.slice(0, MAX_LOGGED_FIELDS);
  const omitted = fresh.length - logged.length + (capNotice ? overflow : 0);
  console.debug("[model-api] ignored upstream envelope fields", {
    path,
    fields: logged,
    ...(omitted > 0 ? { omitted } : {}),
    ...(capNotice ? { streamCapReached: MAX_LOGGED_FIELDS_PER_STREAM } : {}),
  });
}

/**
 * I1. Envelope and choice keys that carry no answer are ignored whatever their value, and
 * logged by name only: engine telemetry such as vLLM/SGLang `metrics`, `kv_transfer_params`,
 * `ec_transfer_params`, `prompt_logprobs`, `prompt_token_ids`, `prompt_text`, and per-choice
 * `token_ids` / `routed_experts`. Answer containers (message, delta, tool calls) stay strict.
 *
 * I2. No adapted client request can ask for those fields or for logprobs: the request parsers
 * reject unknown root keys and the rendered upstream body is built fresh. If wmp ever exposes
 * such a feature on adapted routes, check the target's support at request time (400 before
 * dispatch), never by rejecting the reply after it streamed.
 */
export function acceptChatEnvelopeExtras(
  body: Record<string, unknown>,
  path: string,
  mode: "final" | "chunk",
  seen?: Set<string>,
) {
  ignoreUnknownEnvelopeFields(
    body,
    [
      "id",
      "object",
      "created",
      "model",
      "choices",
      "usage",
      "system_fingerprint",
      ...(mode === "final" ? (["service_tier"] as const) : []),
    ],
    path,
    seen,
  );
}

/**
 * Choice-level keys that carry answer content in some Chat dialect (legacy
 * completions `text`, a misplaced message body, or the other container). The
 * adapter never reads them, so a non-empty value would silently drop answer
 * text: reject it instead of ignoring it as envelope.
 */
const chatChoiceContentKeys = [
  "text",
  "content",
  "refusal",
  "tool_calls",
  "function_call",
  "message",
  "delta",
] as const;

function carriesContent(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** Absent, null, or `{content, refusal}` holding only null or empty arrays: no logprobs. */
export function isEmptyChatLogprobs(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([key, entry]) =>
      (key === "content" || key === "refusal") &&
      (entry === null || (Array.isArray(entry) && entry.length === 0)),
  );
}

export function acceptChatChoiceExtras(
  choice: Record<string, unknown>,
  path: string,
  contentKey: "message" | "delta",
  seen?: Set<string>,
) {
  for (const key of chatChoiceContentKeys)
    if (key !== contentKey && carriesContent(choice[key]))
      unsupported(`${path}.${key}`, `carries answer content outside ${contentKey}`);
  ignoreUnknownEnvelopeFields(
    choice,
    [
      "index",
      contentKey,
      "finish_reason",
      // Callers reject non-empty logprobs; an empty one is absence.
      "logprobs",
      // An internal token id on some engines, not a protocol stop reason: any value is ignored.
      "stop_reason",
    ],
    path,
    seen,
  );
}

const chatMessageFields = [
  "role",
  "content",
  "refusal",
  "tool_calls",
  "annotations",
  "audio",
  "function_call",
  "reasoning",
  "reasoning_content",
  "reasoning_details",
] as const;

// Null audio, a null function_call, and empty annotations are absence.
// `reasoning` and `reasoning_content` are omitted, and so is OpenRouter's structured
// `reasoning_details` (an array of reasoning records repeating that text, or encrypted).
// A final message or completed stream whose only visible text is reasoning still fails.
function isPlainRecord(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function acceptChatMessageExtras(
  message: Record<string, unknown>,
  path: string,
  mode: "final" | "delta",
): { droppedReasoningText: boolean } {
  // I1. Content containers stay strict even when the enclosing engine metadata is ignored.
  rejectUnknown(message, chatMessageFields, path);
  if (message.audio !== undefined && message.audio !== null) unsupported(`${path}.audio`);
  if (message.function_call !== undefined && message.function_call !== null)
    unsupported(`${path}.function_call`);
  if (message.annotations !== undefined && message.annotations !== null) {
    if (!Array.isArray(message.annotations))
      invalid(`${path}.annotations`, "must be an array or null");
    if (message.annotations.length)
      unsupported(`${path}.annotations`, "citations are not safely adaptable");
  }
  const dropped: Array<"reasoning" | "reasoning_content" | "reasoning_details"> = [];
  for (const field of ["reasoning", "reasoning_content"] as const) {
    const reasoning = message[field];
    if (reasoning === undefined || reasoning === null || reasoning === "") continue;
    if (typeof reasoning !== "string") invalid(`${path}.${field}`, "must be text or null");
    dropped.push(field);
  }
  const details = message.reasoning_details;
  if (details !== undefined && details !== null) {
    if (!Array.isArray(details) || details.some((record) => !isPlainRecord(record)))
      invalid(`${path}.reasoning_details`, "must be an array of objects or null");
  }
  const droppedField =
    dropped[0] ??
    (Array.isArray(details) && details.length > 0 ? ("reasoning_details" as const) : undefined);
  if (mode === "final" && droppedField) {
    const hasContent = typeof message.content === "string" && message.content.length > 0;
    const hasRefusal = typeof message.refusal === "string" && message.refusal.length > 0;
    const hasTools = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    if (!hasContent && !hasRefusal && !hasTools)
      unsupported(`${path}.${droppedField}`, "is the only visible text");
  }
  return { droppedReasoningText: droppedField !== undefined };
}

type UsageFields = {
  input: string;
  output: string;
  total?: string;
  /**
   * Input counts the surface reports outside `input` (Anthropic cache read and
   * write). Canonical input adds them so it always means every input token
   * processed, as OpenAI `prompt_tokens` and Responses `input_tokens` do.
   */
  inputParts: readonly string[];
  /** Known counts the protocol allows to be null. Null means absent. */
  nullable: readonly string[];
  /** Known detail objects (null means absent) and the counts validated inside. */
  details: Readonly<Record<string, readonly string[]>>;
  nullableDetailCounts?: boolean;
  /**
   * Where the surface reports cache reads and writes. `[key]` is a top-level
   * count (an input part); `[detail, key]` is a count inside a detail object.
   */
  cacheRead?: readonly [string] | readonly [string, string];
  cacheWrite?: readonly [string] | readonly [string, string];
};

const usageFields: Record<ProtocolSurface, UsageFields> = {
  "openai-chat": {
    input: "prompt_tokens",
    output: "completion_tokens",
    total: "total_tokens",
    inputParts: [],
    nullable: ["total_tokens"],
    nullableDetailCounts: true,
    details: {
      prompt_tokens_details: ["cached_tokens", "audio_tokens"],
      completion_tokens_details: [
        "reasoning_tokens",
        "audio_tokens",
        "accepted_prediction_tokens",
        "rejected_prediction_tokens",
      ],
    },
    cacheRead: ["prompt_tokens_details", "cached_tokens"],
  },
  "openai-responses": {
    input: "input_tokens",
    output: "output_tokens",
    total: "total_tokens",
    inputParts: [],
    nullable: [],
    details: {
      input_tokens_details: ["cached_tokens"],
      output_tokens_details: ["reasoning_tokens"],
    },
    cacheRead: ["input_tokens_details", "cached_tokens"],
  },
  "anthropic-messages": {
    // Anthropic `input_tokens` excludes cache reads and writes.
    input: "input_tokens",
    output: "output_tokens",
    inputParts: ["cache_creation_input_tokens", "cache_read_input_tokens"],
    // Streamed `message_delta` usage may carry null input and cache counts.
    nullable: ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"],
    details: { cache_creation: ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"] },
    cacheRead: ["cache_read_input_tokens"],
    cacheWrite: ["cache_creation_input_tokens"],
  },
};

function usageCount(
  source: Record<string, unknown>,
  key: string,
  path: string,
  nullable: boolean,
): number | undefined {
  const value = source[key];
  if (value === undefined || (value === null && nullable)) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new AdapterError(
      "invalid_usage",
      `${path}.${key} must be a non-negative integer.`,
      `${path}.${key}`,
    );
  return value;
}

function usageObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new AdapterError("invalid_usage", `${path} must be an object.`, path);
  return value as Record<string, unknown>;
}

/** Validated counts from one usage object. Undefined means absent or null. */
export type ProtocolUsageCounts = {
  input?: number;
  output?: number;
  /** The surface's separately reported input counts, by field name. */
  inputParts: Record<string, number | undefined>;
  /**
   * Where cache reads and writes live among `inputParts` (Anthropic) or the
   * validated detail counts (OpenAI). They are a subset of canonical input.
   */
  cacheRead?: number;
  cacheWrite?: number;
  /** Input-part names that carry the cache counts; merged stream counts use them. */
  cacheReadPart?: string;
  cacheWritePart?: string;
};

/**
 * Validates one usage object. Known counts use the surface's fixed names and
 * must be non-negative safe integers. `total_tokens` is type-checked but not
 * reconciled: vendors differ on whether it counts reasoning, and it is never
 * carried canonically. Unknown keys, at the top level or inside a known detail
 * object, are ignored: they carry no answer text. `required` names which of
 * input and output must be present.
 */
export function parseProtocolUsageCounts(
  value: unknown,
  surface: ProtocolSurface,
  path: string,
  required: "both" | "any",
): ProtocolUsageCounts | undefined {
  if (value === undefined || value === null) return undefined;
  const fields = usageFields[surface];
  const usage = usageObject(value, path);
  const nullable = new Set(fields.nullable);
  const input = usageCount(usage, fields.input, path, nullable.has(fields.input));
  const output = usageCount(usage, fields.output, path, nullable.has(fields.output));
  const inputParts: Record<string, number | undefined> = {};
  for (const key of fields.inputParts)
    inputParts[key] = usageCount(usage, key, path, nullable.has(key));
  if (fields.total) usageCount(usage, fields.total, path, nullable.has(fields.total));
  const detailCounts: Record<string, Record<string, number | undefined>> = {};
  for (const [key, counts] of Object.entries(fields.details)) {
    if (usage[key] === undefined || usage[key] === null) continue;
    const details = usageObject(usage[key], `${path}.${key}`);
    detailCounts[key] = {};
    for (const count of counts)
      detailCounts[key][count] = usageCount(
        details,
        count,
        `${path}.${key}`,
        fields.nullableDetailCounts === true,
      );
  }
  const cacheCount = (location: UsageFields["cacheRead"]) =>
    location === undefined
      ? undefined
      : location.length === 1
        ? inputParts[location[0]]
        : detailCounts[location[0]]?.[location[1]];
  const cacheRead = cacheCount(fields.cacheRead);
  const cacheWrite = cacheCount(fields.cacheWrite);
  if (
    (required === "both" && (input === undefined || output === undefined)) ||
    (input === undefined && output === undefined)
  )
    throw new AdapterError("invalid_usage", `${path} is missing required token counts.`, path);
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    inputParts,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(fields.cacheRead?.length === 1 ? { cacheReadPart: fields.cacheRead[0] } : {}),
    ...(fields.cacheWrite?.length === 1 ? { cacheWritePart: fields.cacheWrite[0] } : {}),
  };
}

/**
 * Canonical usage from validated counts: input is every input token processed
 * (the surface's input plus its separate input parts; an absent part is 0).
 * Undefined input stays undefined. Cache reads and writes are carried as a
 * subset of that input, only alongside it; counts naming an input part take the
 * (possibly merged) part value. A split larger than the input is inconsistent
 * and is dropped rather than rendered, so the inclusive input stays intact.
 */
export function canonicalUsageFromCounts(
  counts: ProtocolUsageCounts,
  path: string,
): CanonicalUsage {
  const input =
    counts.input === undefined
      ? undefined
      : Object.values(counts.inputParts).reduce<number>(
          (sum, part) => sum + (part ?? 0),
          counts.input,
        );
  if (
    (input !== undefined && !Number.isSafeInteger(input)) ||
    (input !== undefined &&
      counts.output !== undefined &&
      !Number.isSafeInteger(input + counts.output))
  )
    throw new AdapterError("invalid_usage", `${path} token counts overflow.`, path);
  const cacheRead =
    counts.cacheReadPart !== undefined ? counts.inputParts[counts.cacheReadPart] : counts.cacheRead;
  const cacheWrite =
    counts.cacheWritePart !== undefined
      ? counts.inputParts[counts.cacheWritePart]
      : counts.cacheWrite;
  const splitConsistent = input !== undefined && (cacheRead ?? 0) + (cacheWrite ?? 0) <= input;
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(counts.output !== undefined ? { outputTokens: counts.output } : {}),
    ...(splitConsistent && cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(splitConsistent && cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

/** The shared usage parser for one self-contained usage object. */
export function parseProtocolUsage(
  value: unknown,
  surface: ProtocolSurface,
  path: string,
  required: "both" | "any",
): CanonicalUsage | undefined {
  const counts = parseProtocolUsageCounts(value, surface, path, required);
  return counts ? canonicalUsageFromCounts(counts, path) : undefined;
}

export function texts(value: unknown, parameter: string): CanonicalText[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) invalid(parameter, "must be text or an array of text blocks");
  return value.map((entry, index) => {
    const block = object(entry, `${parameter}[${index}]`);
    rejectUnknown(block, ["type", "text"], `${parameter}[${index}]`);
    if (block.type !== "text") unsupported(`${parameter}[${index}].type`);
    return { type: "text", text: string(block.text, `${parameter}[${index}].text`) };
  });
}

export function parseTools(
  value: unknown,
  parameter: string,
  shape: "openai-chat" | "openai-responses" | "anthropic",
): CanonicalTool[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid(parameter, "must be an array");
  const tools = value.map((entry, index) => {
    let tool = object(entry, `${parameter}[${index}]`);
    if (shape === "openai-chat") {
      rejectUnknown(tool, ["type", "function"], `${parameter}[${index}]`);
      if (tool.type !== "function")
        unsupported(`${parameter}[${index}].type`, "must be a client-defined function");
      tool = object(tool.function, `${parameter}[${index}].function`);
    } else if (shape === "openai-responses") {
      rejectUnknown(
        tool,
        ["type", "name", "description", "parameters", "strict"],
        `${parameter}[${index}]`,
      );
      if (tool.type !== "function")
        unsupported(`${parameter}[${index}].type`, "must be a client-defined function");
    }
    rejectUnknown(
      tool,
      [
        ...(shape === "openai-responses" ? ["type"] : []),
        "name",
        "description",
        "parameters",
        "input_schema",
        "strict",
      ],
      `${parameter}[${index}]`,
    );
    if (tool.strict !== undefined && typeof tool.strict !== "boolean")
      invalid(`${parameter}[${index}].strict`, "must be a boolean");
    if (tool.strict === true)
      unsupported(`${parameter}[${index}].strict`, "structured output is not safely adaptable");
    if (tool.description !== undefined && typeof tool.description !== "string")
      invalid(`${parameter}[${index}].description`, "must be text");
    // OpenAI lets a function omit `parameters` (no arguments); Anthropic requires input_schema.
    const declared =
      shape !== "anthropic" && tool.parameters === undefined && tool.input_schema === undefined
        ? {}
        : (tool.parameters ?? tool.input_schema);
    const schema = object(declared, `${parameter}[${index}].input_schema`);
    return {
      name: string(tool.name, `${parameter}[${index}].name`),
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      inputSchema: schema,
    };
  });
  const names = new Set<string>();
  for (const [index, tool] of tools.entries()) {
    if (names.has(tool.name)) invalid(`${parameter}[${index}].name`, "must be unique");
    names.add(tool.name);
  }
  return tools;
}

/**
 * Hosted APIs whose tool-name rules the adapter checks before dispatch. Other providers
 * (OpenRouter, any-URL generic accounts) and local runtimes may accept more, so their names
 * are forwarded as sent.
 */
const TOOL_NAME_CHECKED_HOSTS: ReadonlySet<string> = new Set([
  "api.openai.com",
  "api.anthropic.com",
]);

export function checksToolNames(endpointIdentity: string): boolean {
  try {
    return TOOL_NAME_CHECKED_HOSTS.has(new URL(endpointIdentity).hostname);
  } catch {
    return false;
  }
}

/** Tool name rules of each target wire (Anthropic 128, OpenAI 64; letters, digits, `_`, `-`). */
const TARGET_TOOL_NAME: Readonly<Record<ProtocolSurface, { pattern: RegExp; text: string }>> = {
  "anthropic-messages": { pattern: /^[A-Za-z0-9_-]{1,128}$/, text: "^[A-Za-z0-9_-]{1,128}$" },
  "openai-chat": { pattern: /^[A-Za-z0-9_-]{1,64}$/, text: "^[A-Za-z0-9_-]{1,64}$" },
  "openai-responses": { pattern: /^[A-Za-z0-9_-]{1,64}$/, text: "^[A-Za-z0-9_-]{1,64}$" },
};

/**
 * Refuses (400 before dispatch) a declared tool name the target wire rejects, instead of
 * letting the upstream answer an opaque 400 for an adapted request.
 */
export function assertTargetToolNames(
  tools: readonly CanonicalTool[],
  source: ProtocolSurface,
  target: ProtocolSurface,
) {
  const rule = TARGET_TOOL_NAME[target];
  // The path in the client's own request shape.
  const field = source === "openai-chat" ? "function.name" : "name";
  for (const [index, tool] of tools.entries())
    if (!rule.pattern.test(tool.name))
      invalid(`tools[${index}].${field}`, `must match ${rule.text} to be adapted to ${target}`);
}

export function validateToolChoice(
  choice: CanonicalToolChoice | undefined,
  tools: readonly CanonicalTool[],
) {
  if (!choice) return;
  if (tools.length === 0 && choice.type !== "none")
    invalid("tool_choice", "requires at least one declared tool");
  if (choice.type === "tool" && !tools.some((tool) => tool.name === choice.name))
    invalid("tool_choice", `references undeclared tool ${choice.name}`);
}

export function boolean(value: unknown, parameter: string, defaultValue = false): boolean {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") invalid(parameter, "must be a boolean");
  return value;
}

export function parseOpenAiToolChoice(value: unknown): CanonicalToolChoice | undefined {
  if (value === undefined) return undefined;
  if (value === "auto" || value === "none" || value === "required") return { type: value };
  const choice = object(value, "tool_choice");
  rejectUnknown(choice, ["type", "function"], "tool_choice");
  if (choice.type !== "function") unsupported("tool_choice.type");
  const fn = object(choice.function, "tool_choice.function");
  rejectUnknown(fn, ["name"], "tool_choice.function");
  return { type: "tool", name: string(fn.name, "tool_choice.function.name") };
}

export function parseAnthropicToolChoice(value: unknown): CanonicalToolChoice | undefined {
  if (value === undefined) return undefined;
  const choice = object(value, "tool_choice");
  rejectUnknown(choice, ["type", "name", "disable_parallel_tool_use"], "tool_choice");
  if (choice.disable_parallel_tool_use !== true)
    unsupported(
      "tool_choice.disable_parallel_tool_use",
      "must be true to opt into safe single-call adaptation",
    );
  if (choice.type !== "tool" && choice.name !== undefined)
    invalid("tool_choice.name", "is only valid for a named tool choice");
  if (choice.type === "auto" || choice.type === "none" || choice.type === "any")
    return { type: choice.type === "any" ? "required" : choice.type };
  if (choice.type === "tool")
    return { type: "tool", name: string(choice.name, "tool_choice.name") };
  invalid("tool_choice.type", "is invalid");
}

export function sampling(
  body: Record<string, unknown>,
  maxKey: "max_tokens" | "max_output_tokens",
) {
  const result: { temperature?: number; topP?: number; stop?: string[]; maxOutputTokens?: number } =
    {};
  for (const [input, output] of [
    ["temperature", "temperature"],
    ["top_p", "topP"],
  ] as const) {
    if (body[input] !== undefined) {
      if (typeof body[input] !== "number" || !Number.isFinite(body[input]))
        invalid(input, "must be finite");
      if ((body[input] as number) < 0 || (body[input] as number) > 1)
        invalid(input, "must be within the cross-protocol range 0 through 1");
      result[output] = body[input];
    }
  }
  if (body[maxKey] !== undefined) {
    if (!Number.isInteger(body[maxKey]) || (body[maxKey] as number) <= 0)
      invalid(maxKey, "must be a positive integer");
    result.maxOutputTokens = body[maxKey] as number;
  }
  const rawStop = body.stop ?? body.stop_sequences;
  if (rawStop !== undefined) {
    const values = typeof rawStop === "string" ? [rawStop] : rawStop;
    if (!Array.isArray(values) || values.some((item) => typeof item !== "string"))
      invalid("stop", "must contain strings");
    if (values.length === 0 || values.length > 4)
      invalid("stop", "must contain between 1 and 4 strings");
    if (values.some((item) => item.length === 0 || new TextEncoder().encode(item).byteLength > 256))
      invalid("stop", "must contain non-empty strings no larger than 256 bytes");
    result.stop = values as string[];
  }
  return result;
}

const SAFE_IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export function parseImageUrl(value: unknown, parameter: string, detail?: unknown) {
  const url = string(value, parameter);
  if (detail !== undefined && detail !== "auto" && detail !== "low" && detail !== "high")
    invalid(`${parameter}.detail`, "is invalid");
  if (url.startsWith("https://"))
    return { kind: "url" as const, url, ...(detail ? { detail: detail as "auto" } : {}) };
  if (detail !== undefined)
    unsupported(`${parameter}.detail`, "cannot be preserved for base64 images");
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(url);
  if (!match || !SAFE_IMAGE_MIME.has(match[1] ?? ""))
    unsupported(parameter, "must be HTTPS or base64 JPEG, PNG, GIF, or WebP");
  const data = match[2] ?? "";
  if (data.length === 0 || data.length % 4 !== 0) invalid(parameter, "contains invalid base64");
  return { kind: "base64" as const, mediaType: match[1] as "image/jpeg", data };
}

export function validateBase64(value: unknown, parameter: string): string {
  const data = string(value, parameter);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data))
    invalid(parameter, "must be valid base64");
  return data;
}

/**
 * Anthropic's `caller` on a tool use names who called the tool. `{type: "direct"}` (the model
 * itself, what every plain tool use carries) is the only call a client tool result can answer;
 * a call made by a server tool (code execution, ...) is not adaptable.
 */
export function acceptDirectToolCaller(value: unknown, path: string) {
  if (value === undefined || value === null) return;
  if (typeof value !== "object" || Array.isArray(value)) invalid(path, "must be an object");
  const caller = value as Record<string, unknown>;
  rejectUnknown(caller, ["type"], path);
  if (caller.type !== "direct") unsupported(`${path}.type`, "is not a direct model tool call");
}

/**
 * A Responses message's `phase` (`commentary` for a preamble, `final_answer`): its text is
 * visible assistant text either way, so it adapts as text.
 */
export function acceptMessagePhase(item: Record<string, unknown>, path: string) {
  if (item.phase !== undefined && item.phase !== null && typeof item.phase !== "string")
    invalid(`${path}.phase`, "must be text or null");
}
