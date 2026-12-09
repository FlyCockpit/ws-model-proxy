import { expect, it } from "vitest";
import { normalizeChatFinishReason } from "./chat-finish-reason.js";

it.each([
  ["stop", "stop"],
  ["eos", "stop"],
  ["eos_token", "stop"],
  ["end_turn", "stop"],
  ["stop_sequence", "stop"],
  ["max_tokens", "length"],
  ["max_length", "length"],
  ["model_length", "length"],
  ["length", "length"],
  ["tool_calls", "tool_calls"],
  ["tool_use", "tool_calls"],
  ["function_call", "function_call"],
  ["content_filter", "content_filter"],
])("normalizes Chat finish reason %s", (reason, normalized) => {
  expect(normalizeChatFinishReason(reason)).toBe(normalized);
});

it.each(["abort", "constructor", "__proto__", "toString", "", null, 0, {}])(
  "does not map an unknown reason %j",
  (reason) => {
    expect(normalizeChatFinishReason(reason)).toBeUndefined();
  },
);
