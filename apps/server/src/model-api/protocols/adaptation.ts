import {
  parseAnthropicMessagesRequest,
  renderAnthropicMessagesRequest,
} from "./anthropic-messages.js";
import type {
  CanonicalEvent,
  CanonicalRequest,
  CanonicalUsage,
  ProtocolSurface,
} from "./canonical.js";
import { AdapterError, type AdapterLogContext, logAdapterRejection } from "./errors.js";
import { parseProtocolResponse, renderProtocolResponse } from "./nonstream.js";
import { parseOpenAiChatRequest, renderOpenAiChatRequest } from "./openai-chat.js";
import { parseOpenAiResponsesRequest, renderOpenAiResponsesRequest } from "./openai-responses.js";
import { assertTargetToolNames } from "./parse-utils.js";

export { checksToolNames } from "./parse-utils.js";

import type { ReasoningRenderControl } from "./request-controls.js";
import { CanonicalStreamParser, CanonicalStreamRenderer } from "./streams.js";

export function parseCanonicalRequest(surface: ProtocolSurface, body: unknown): CanonicalRequest {
  if (surface === "openai-chat") return parseOpenAiChatRequest(body);
  if (surface === "openai-responses") return parseOpenAiResponsesRequest(body);
  return parseAnthropicMessagesRequest(body);
}

export function renderCanonicalRequest({
  request,
  target,
  model,
  allowLossyDeveloperRoleCollapse = false,
  acceptsTopK = false,
  streamUsage = true,
  reasoning,
  checkToolNames = false,
}: {
  request: CanonicalRequest;
  target: ProtocolSurface;
  model: string;
  allowLossyDeveloperRoleCollapse?: boolean;
  /** Chat targets that accept a top-level `top_k`. Default rejects. */
  acceptsTopK?: boolean;
  /** Chat targets that accept `stream_options.include_usage`. Default asks. */
  streamUsage?: boolean;
  reasoning?: ReasoningRenderControl;
  /**
   * The target is OpenAI's or Anthropic's own API: refuse (400 before dispatch) a tool name
   * its wire rejects instead of an opaque upstream 400. Other providers and local runtimes may
   * accept more, so they are not checked, and a same-surface render forwards the client's names.
   */
  checkToolNames?: boolean;
}): Record<string, unknown> {
  if (checkToolNames && target !== request.source)
    assertTargetToolNames(request.tools, request.source, target);
  if (target === "openai-chat")
    return renderOpenAiChatRequest(request, model, { acceptsTopK, reasoning, streamUsage });
  if (target === "openai-responses")
    return renderOpenAiResponsesRequest(request, model, { reasoning });
  return renderAnthropicMessagesRequest(request, model, {
    allowLossyInstructionRoleCollapse: allowLossyDeveloperRoleCollapse,
    reasoning,
  });
}

// Image URLs and base64 are omitted: an accepted underestimate.
export function estimateInputTokens(request: CanonicalRequest): number {
  const parts: string[] = [];
  for (const instruction of request.instructions)
    for (const part of instruction.content) parts.push(part.text);
  for (const message of request.messages)
    for (const part of message.content) if (part.type === "text") parts.push(part.text);
  for (const message of request.messages)
    for (const part of message.content)
      if (part.type === "tool_call") parts.push(part.name, part.arguments);
  for (const message of request.messages)
    for (const part of message.content)
      if (part.type === "tool_result")
        for (const partText of part.content) parts.push(partText.text);
  for (const tool of request.tools) {
    parts.push(tool.name);
    if (tool.description !== undefined) parts.push(tool.description);
    parts.push(JSON.stringify(tool.inputSchema));
  }
  if (request.toolChoice?.type === "tool") parts.push(request.toolChoice.name);
  const bytes = new TextEncoder().encode(parts.join("\n")).byteLength;
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

function withAnthropicInitialUsage(
  event: CanonicalEvent,
  target: ProtocolSurface,
  request: CanonicalRequest | undefined,
): CanonicalEvent {
  if (
    target !== "anthropic-messages" ||
    event.type !== "message_start" ||
    event.usage?.inputTokens !== undefined ||
    !request
  )
    return event;
  return {
    ...event,
    usage: { inputTokens: estimateInputTokens(request), outputTokens: 0 },
  };
}

export function adaptNonstreamResponse({
  source,
  target,
  body,
  status,
  headers,
  logContext,
}: {
  source: ProtocolSurface;
  target: ProtocolSurface;
  body: unknown;
  status: number;
  headers?: Headers;
  logContext?: AdapterLogContext;
}) {
  try {
    const parsed = parseProtocolResponse({ surface: source, body, status, headers });
    return parsed.ok
      ? {
          ok: true as const,
          metadata: parsed.metadata,
          body: renderProtocolResponse(target, parsed.response),
        }
      : { ok: false as const, metadata: parsed.metadata, error: parsed.error };
  } catch (error) {
    // Callers map a rejection to a generic 502 without the parameter.
    logAdapterRejection(error, { source, target }, logContext);
    throw error;
  }
}

export function createProtocolAdaptationTransform({
  source,
  target,
  signal,
  maxEventBytes,
  maxAggregateBytes,
  recoverProtocolErrors = false,
  recoverBeforeOutput = false,
  onProtocolError,
  request,
  logContext,
}: {
  source: ProtocolSurface;
  target: ProtocolSurface;
  signal?: AbortSignal;
  maxEventBytes?: number;
  maxAggregateBytes?: number;
  recoverProtocolErrors?: boolean;
  /**
   * Also render the terminal error when nothing was output yet. For callers
   * that already committed response headers and cannot retry elsewhere.
   */
  recoverBeforeOutput?: boolean;
  onProtocolError?: (error: unknown) => void;
  request?: CanonicalRequest;
  logContext?: AdapterLogContext;
}): TransformStream<Uint8Array, Uint8Array> {
  const parser = new CanonicalStreamParser(source, { signal, maxEventBytes, maxAggregateBytes });
  const renderer = new CanonicalStreamRenderer(target, {
    signal,
    maxAggregateBytes,
    // A Chat client gets OpenAI's usage chunk only when it asked for one.
    usageChunk: request?.source !== "openai-chat" || request.streamUsage === true,
  });
  let failed = false;
  let hasOutput = false;
  let observedUsage: CanonicalUsage = {};
  // Cache counts are a subset of input and travel with it: an event that
  // carries input replaces them, and an output-only event keeps them.
  const mergeUsage = (usage: CanonicalUsage) => {
    if (usage.inputTokens !== undefined) {
      const { cacheReadTokens: _read, cacheWriteTokens: _write, ...rest } = observedUsage;
      observedUsage = {
        ...rest,
        inputTokens: usage.inputTokens,
        ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(usage.cacheWriteTokens !== undefined
          ? { cacheWriteTokens: usage.cacheWriteTokens }
          : {}),
      };
    }
    if (usage.outputTokens !== undefined)
      observedUsage = { ...observedUsage, outputTokens: usage.outputTokens };
  };
  const withCumulativeUsage = (event: CanonicalEvent): CanonicalEvent => {
    if (event.type === "usage") {
      mergeUsage(event.usage);
      return { ...event, usage: observedUsage };
    }
    if (event.type === "message_start" && event.usage) {
      mergeUsage(event.usage);
      return { ...event, usage: observedUsage };
    }
    return event;
  };
  const prepare = (event: CanonicalEvent) =>
    withAnthropicInitialUsage(withCumulativeUsage(event), target, request);
  const recover = (error: unknown, controller: TransformStreamDefaultController<Uint8Array>) => {
    // I5/I6. One rule decides whether a rejection owns the attempt's outcome: it does iff it
    // happens before the client-facing stream carried its terminal event (source order).
    // Later records (after a complete reply) are logged but neither recorded nor claimed.
    const decisive = !renderer.terminated;
    // Every parser and renderer failure passes here, recovered or rethrown.
    logAdapterRejection(
      error,
      { source, target },
      decisive ? logContext : { ...logContext, onRejection: undefined },
    );
    if (error instanceof AdapterError && error.code === "cancelled") throw error;
    if (!recoverProtocolErrors || (!hasOutput && !recoverBeforeOutput)) throw error;
    failed = true;
    if (!decisive) return;
    try {
      for (const output of renderer.push({
        type: "error",
        error: {
          code: "protocol_error",
          message: "The upstream stream violated the adapted protocol.",
          upstreamStatus: 502,
        },
      }))
        controller.enqueue(output);
    } catch {
      // A stop is already rendered and the target allows no error after it; the reply
      // still lacks its terminal, so the rejection owns the outcome all the same. The body
      // is not errored here: that would cancel a still-open source and turn this rejection
      // into a cancellation (the missing wire terminal is a recorded follow-up).
    }
    onProtocolError?.(error);
  };
  return new TransformStream({
    transform(chunk, controller) {
      if (failed) return;
      try {
        for (const event of parser.push(chunk))
          for (const output of renderer.push(prepare(event))) {
            hasOutput = true;
            controller.enqueue(output);
          }
      } catch (error) {
        recover(error, controller);
      }
    },
    flush(controller) {
      if (failed) return;
      try {
        for (const event of parser.finish())
          for (const output of renderer.push(prepare(event))) {
            hasOutput = true;
            controller.enqueue(output);
          }
        renderer.finish();
      } catch (error) {
        recover(error, controller);
      }
    },
  });
}
