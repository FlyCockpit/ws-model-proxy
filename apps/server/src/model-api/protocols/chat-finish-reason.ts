// I3. Native normalization and both adapted Chat parsers share these aliases.
export const CHAT_FINISH: Readonly<Record<string, string>> = {
  stop: "stop",
  eos: "stop",
  eos_token: "stop",
  end_turn: "stop",
  stop_sequence: "stop",
  length: "length",
  max_tokens: "length",
  max_length: "length",
  model_length: "length",
  tool_calls: "tool_calls",
  tool_use: "tool_calls",
  function_call: "function_call",
  content_filter: "content_filter",
};

export function normalizeChatFinishReason(value: unknown): string | undefined {
  return typeof value === "string" && Object.hasOwn(CHAT_FINISH, value)
    ? CHAT_FINISH[value]
    : undefined;
}
