import { describe, expect, it, vi } from "vitest";
import {
  adaptNonstreamResponse,
  createProtocolAdaptationTransform,
  parseCanonicalRequest,
} from "./adaptation.js";
import { parseProtocolResponse } from "./nonstream.js";
import { SseDecoder } from "./sse.js";
import { CanonicalStreamParser } from "./streams.js";

const encode = (text: string) => new TextEncoder().encode(text);
const data = (event: unknown) => encode(`data: ${JSON.stringify(event)}\n\n`);
const done = encode("data: [DONE]\n\n");

/** The adapted client's own request, as routes pass it to the stream transform. */
function clientRequest(target: "anthropic-messages" | "openai-responses") {
  return target === "anthropic-messages"
    ? parseCanonicalRequest(target, {
        model: "pool",
        max_tokens: 64,
        messages: [{ role: "user", content: "ping" }],
      })
    : parseCanonicalRequest(target, { model: "pool", input: "ping" });
}

const usage = {
  prompt_tokens: 36,
  completion_tokens: 7,
  total_tokens: null,
  prompt_tokens_details: { cached_tokens: null, audio_tokens: null },
  completion_tokens_details: { audio_tokens: null, reasoning_tokens: null },
};

const shapes = [
  {
    engine: "vLLM",
    model: "deepseek-ai/DeepSeek-V3",
    aliases: ["eos", "model_length"],
    envelope: {
      prompt_logprobs: [null, { "101": { logprob: -0.5 } }],
      prompt_token_ids: [100, 101],
      kv_transfer_params: { remote_block_ids: [1, 2] },
      ec_transfer_params: { transfer_id: "ec-1" },
      metrics: { queue_time: 0.004 },
    },
    choice: { token_ids: [103], routed_experts: [[[3, 7]]] },
  },
  {
    engine: "SGLang",
    model: "deepseek-ai/DeepSeek-R1",
    aliases: ["eos_token", "max_length"],
    envelope: {
      prompt_text: "prompt content",
      prompt_token_ids: [200, 201],
      kv_transfer_params: { transfer_id: "kv-1" },
      metrics: { time_to_first_token: 0.01 },
    },
    choice: { token_ids: [203], routed_experts: [[[2, 9]]], stop_reason: 128001 },
  },
] as const;

const targets = ["anthropic-messages", "openai-responses"] as const;

const chunk = (choice: Record<string, unknown>) =>
  data({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    model: "local-chat",
    created: 1_762_000_000,
    choices: [{ index: 0, finish_reason: null, ...choice }],
  });

function completion(choice: Record<string, unknown>) {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    model: "local-chat",
    created: 1_762_000_000,
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: "Pong from DeepSeek", tool_calls: null },
        ...choice,
      },
    ],
    usage,
  };
}

for (const shape of shapes) {
  describe(shape.engine, () => {
    for (const [index, alias] of shape.aliases.entries()) {
      const truncated = index === 1;
      const stopReason = truncated ? "length" : "stop";
      const anthropicStop = truncated ? "max_tokens" : "end_turn";
      it.each(targets)(`adapts the ${alias} stream to %s`, async (target) => {
        const base = {
          id: "chatcmpl-engine",
          object: "chat.completion.chunk",
          model: shape.model,
          created: 1_762_000_000,
        };
        const chunks = [
          data({
            ...base,
            ...shape.envelope,
            choices: [
              {
                ...shape.choice,
                index: 0,
                delta: { role: "assistant", content: "Pong " },
                logprobs: null,
                finish_reason: null,
              },
            ],
          }),
          data({
            ...base,
            choices: [
              {
                ...shape.choice,
                index: 0,
                delta: { role: null, content: "from DeepSeek" },
                logprobs: { content: [] },
                finish_reason: null,
              },
            ],
          }),
          data({
            ...base,
            choices: [
              {
                index: 0,
                delta: { role: null },
                logprobs: { content: [], refusal: null },
                finish_reason: alias,
              },
            ],
          }),
          data({ ...base, choices: [], usage }),
          done,
        ];
        const input = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        });
        const output = await new Response(
          input.pipeThrough(
            createProtocolAdaptationTransform({
              source: "openai-chat",
              target,
              // Routes always pass the client's request: Anthropic message_start needs its
              // input estimate when the engine reports usage only in the trailing chunk.
              request: clientRequest(target),
            }),
          ),
        ).text();

        const decoder = new SseDecoder();
        const events = decoder.push(encode(output)).map(({ event, data }) => ({
          event,
          payload: JSON.parse(data),
        }));
        expect(decoder.finish()).toEqual([]);
        expect(events.filter(({ event }) => event === "error")).toEqual([]);
        expect(output).not.toMatch(/routed_experts|kv_transfer_params|prompt_token_ids|metrics/u);
        if (target === "anthropic-messages") {
          expect(
            events
              .filter(({ event }) => event === "content_block_delta")
              .map(({ payload }) => payload.delta.text)
              .join(""),
          ).toBe("Pong from DeepSeek");
          expect(events.find(({ event }) => event === "message_delta")?.payload).toMatchObject({
            delta: { stop_reason: anthropicStop },
            usage: { input_tokens: 36, output_tokens: 7 },
          });
          expect(events.at(-1)?.event).toBe("message_stop");
        } else {
          expect(
            events
              .filter(({ event }) => event === "response.output_text.delta")
              .map(({ payload }) => payload.delta)
              .join(""),
          ).toBe("Pong from DeepSeek");
          expect(events.at(-1)).toMatchObject({
            event: truncated ? "response.incomplete" : "response.completed",
            payload: {
              response: {
                incomplete_details: truncated ? { reason: "max_output_tokens" } : null,
                usage: { input_tokens: 36, output_tokens: 7, total_tokens: 43 },
              },
            },
          });
        }
      });

      it.each(targets)(`adapts the ${alias} non-stream reply to %s`, (target) => {
        const body = {
          ...completion({
            ...shape.choice,
            logprobs: { content: [], refusal: null },
            finish_reason: alias,
          }),
          ...shape.envelope,
        };
        const parsed = parseProtocolResponse({ surface: "openai-chat", body, status: 200 });
        expect(parsed).toMatchObject({ ok: true, response: { stopReason } });
        const output = adaptNonstreamResponse({ source: "openai-chat", target, body, status: 200 });
        expect(output).toMatchObject({
          ok: true,
          body:
            target === "anthropic-messages"
              ? {
                  content: [{ type: "text", text: "Pong from DeepSeek" }],
                  stop_reason: anthropicStop,
                  usage: { input_tokens: 36, output_tokens: 7 },
                }
              : {
                  // A length stop is incomplete on the wire in both response modes.
                  status: stopReason === "length" ? "incomplete" : "completed",
                  ...(stopReason === "length"
                    ? { incomplete_details: { reason: "max_output_tokens" } }
                    : {}),
                  output: [{ content: [{ type: "output_text", text: "Pong from DeepSeek" }] }],
                  usage: { input_tokens: 36, output_tokens: 7, total_tokens: 43 },
                },
        });
        expect(JSON.stringify(output)).not.toMatch(
          /routed_experts|kv_transfer_params|prompt_token_ids|metrics/u,
        );
      });
    }
  });
}

it.each([
  ["non-empty logprobs", { logprobs: { content: [{ token: "Pong" }] } }],
  ["unknown logprobs key", { logprobs: { tokens: [] } }],
  ["misplaced text", { text: "answer" }],
])("rejects %s in both Chat choice forms", (_label, extra) => {
  expect(() =>
    new CanonicalStreamParser("openai-chat").push(chunk({ delta: {}, ...extra })),
  ).toThrow(expect.objectContaining({ code: "unsupported_feature" }));
  expect(() =>
    parseProtocolResponse({ surface: "openai-chat", status: 200, body: completion(extra) }),
  ).toThrow(expect.objectContaining({ code: "unsupported_feature" }));
});

it.each(["some_new_reason", "function_call"])(
  "rejects Chat finish reason %s on both paths",
  (finish_reason) => {
    expect(() =>
      new CanonicalStreamParser("openai-chat").push(chunk({ delta: {}, finish_reason })),
    ).toThrow(expect.objectContaining({ code: "unsupported_stop_reason" }));
    expect(() =>
      parseProtocolResponse({
        surface: "openai-chat",
        status: 200,
        body: completion({ finish_reason }),
      }),
    ).toThrow(expect.objectContaining({ code: "unsupported_feature" }));
  },
);

it("rejects unknown delta keys and empty roles", () => {
  expect(() =>
    new CanonicalStreamParser("openai-chat").push(chunk({ delta: { future_content: "secret" } })),
  ).toThrow(
    expect.objectContaining({
      code: "unsupported_feature",
      parameter: "choices[0].delta.future_content",
    }),
  );
  expect(() =>
    new CanonicalStreamParser("openai-chat").push(chunk({ delta: { role: "" } })),
  ).toThrow(expect.objectContaining({ code: "invalid_stream_event" }));
});

const maxLengthIdentifier = `_${"a".repeat(62)}1`;
it.each([
  ["copy this private instruction", "<unknown_key>"],
  ["future.field", "<unknown_key>"],
  ["future_field\n", "<unknown_key>"],
  [`${maxLengthIdentifier}a`, "<unknown_key>"],
  [maxLengthIdentifier, maxLengthIdentifier],
])("uses a bounded protocol identifier in both rejection diagnostics (%j)", (key, field) => {
  const parameter = `choices[0].delta.${field}`;
  expect(() =>
    new CanonicalStreamParser("openai-chat").push(chunk({ delta: { [key]: "private value" } })),
  ).toThrow(
    expect.objectContaining({
      code: "unsupported_feature",
      parameter,
      message: `${parameter} has unknown semantics and is not safely adaptable.`,
    }),
  );
});

const chatTool = {
  id: "call_1",
  index: 0,
  type: "function",
  function: { name: "lookup", arguments: "{}" },
};

it.each([
  ["answer container", { "": 1, content: "hello" }, "choices[0].delta", ""],
  [
    "tool call",
    { tool_calls: [{ "": 1, ...chatTool }] },
    "choices[0].delta.tool_calls[]",
    ".tool_calls[0]",
  ],
  [
    "function",
    { tool_calls: [{ ...chatTool, function: { "": 1, ...chatTool.function } }] },
    "tool_call.function",
    ".tool_calls[0].function",
  ],
] as const)("rejects an empty key first in the Chat %s", (_label, body, streamPath, finalPath) => {
  expect(() => new CanonicalStreamParser("openai-chat").push(chunk({ delta: body }))).toThrow(
    expect.objectContaining({
      code: "unsupported_feature",
      parameter: `${streamPath}.<unknown_key>`,
    }),
  );
  expect(() =>
    parseProtocolResponse({
      surface: "openai-chat",
      status: 200,
      body: completion({
        message: { ...body, role: "assistant" },
        finish_reason: "tool_calls" in body ? "tool_calls" : "stop",
      }),
    }),
  ).toThrow(
    expect.objectContaining({
      code: "unsupported_feature",
      parameter: `response.choices[0].message${finalPath}.<unknown_key>`,
    }),
  );
});

describe.each(targets)("Chat answer validation for %s", (target) => {
  it.each([
    ["content", { content: [{ type: "text", text: "hidden answer" }] }],
    ["refusal", { refusal: { text: "hidden refusal" } }],
    ["tool_calls", { tool_calls: {} }],
    ["tool_calls[].id", { tool_calls: [{ index: 0, id: 42 }] }],
    ["tool_calls[].function.name", { tool_calls: [{ index: 0, function: { name: false } }] }],
    [
      "tool_calls[].function.arguments",
      { tool_calls: [{ index: 0, function: { arguments: {} } }] },
    ],
  ] as const)(
    "rejects malformed delta.%s even before a valid finish and [DONE]",
    async (field, delta) => {
      const input = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk({ delta: { tool_calls: [chatTool] } }));
          controller.enqueue(chunk({ delta }));
          controller.enqueue(chunk({ finish_reason: "tool_calls" }));
          controller.enqueue(done);
          controller.close();
        },
      });
      const onProtocolError = vi.fn();
      const output = await new Response(
        input.pipeThrough(
          createProtocolAdaptationTransform({
            source: "openai-chat",
            target,
            request: clientRequest(target),
            recoverProtocolErrors: true,
            onProtocolError,
          }),
        ),
      ).text();
      expect(onProtocolError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          code: "invalid_request",
          parameter: `choices[0].delta.${field}`,
        }),
      );
      const events = new SseDecoder().push(encode(output)).map(({ event }) => event);
      expect(events.filter((event) => event === "error")).toHaveLength(1);
      expect(events).not.toContain(
        target === "anthropic-messages" ? "message_stop" : "response.completed",
      );
    },
  );
});

it("preserves tool fragments with omitted or null fields", () => {
  const parser = new CanonicalStreamParser("openai-chat");
  const events = [
    ...parser.push(
      chunk({ delta: { role: "assistant", content: null, refusal: null, tool_calls: null } }),
    ),
    ...parser.push(
      chunk({
        delta: {
          tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup", arguments: "{" } }],
        },
      }),
    ),
    ...parser.push(
      chunk({
        delta: {
          role: null,
          tool_calls: [
            { index: 0, function: { arguments: "}" } },
            { index: 0, id: null, function: { name: null, arguments: null } },
          ],
        },
      }),
    ),
    ...parser.push(chunk({ finish_reason: "tool_calls" })),
    ...parser.push(done),
    ...parser.finish(),
  ];
  const fragments = events.filter((event) => event.type === "tool_arguments_delta");
  expect(fragments.map(({ id, name, delta }) => [id, name, delta])).toEqual([
    ["call_1", "lookup", "{"],
    ["call_1", "lookup", "}"],
    ["call_1", "lookup", ""],
  ]);
  expect(events.at(-1)).toEqual({ type: "complete" });
});

it("accepts a null streamed tool type but rejects other types", () => {
  const tool = { id: "call_1", index: 0, function: { name: "lookup", arguments: "{}" } };
  const call = (type: string | null) => chunk({ delta: { tool_calls: [{ ...tool, type }] } });
  const parser = new CanonicalStreamParser("openai-chat");
  const events = [
    ...parser.push(call(null)),
    ...parser.push(chunk({ finish_reason: "tool_calls" })),
    ...parser.push(done),
    ...parser.finish(),
  ];
  expect(events).toContainEqual({
    type: "tool_arguments_delta",
    index: 0,
    id: "call_1",
    name: "lookup",
    delta: "{}",
  });
  expect(() => new CanonicalStreamParser("openai-chat").push(call("custom"))).toThrow(
    expect.objectContaining({ code: "unsupported_feature", parameter: "tool_call.type" }),
  );
});

it("accepts an empty usage repeat only with the original, unnormalized alias", () => {
  const parserAfterFinish = () => {
    const parser = new CanonicalStreamParser("openai-chat");
    parser.push(chunk({ delta: { content: "Pong" } }));
    parser.push(chunk({ finish_reason: "eos" }));
    return parser;
  };
  const repeat = (finish_reason: string) =>
    data({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      model: "local-chat",
      created: 1_762_000_000,
      choices: [
        {
          index: 0,
          delta: { role: null, reasoning_details: [] },
          finish_reason,
          logprobs: { content: [], refusal: null },
        },
      ],
      usage,
    });
  expect(parserAfterFinish().push(repeat("eos"))).toEqual([
    { type: "usage", usage: { inputTokens: 36, outputTokens: 7 } },
  ]);
  expect(() => parserAfterFinish().push(repeat("stop"))).toThrow(
    expect.objectContaining({ code: "event_after_stop" }),
  );
});

it.each([
  ["content", []],
  ["refusal", []],
  ["tool_calls", ""],
] as const)("rejects a malformed empty delta.%s in a terminal usage repeat", (field, value) => {
  const parser = new CanonicalStreamParser("openai-chat");
  parser.push(chunk({ delta: { content: "Pong" }, finish_reason: "stop" }));
  expect(() =>
    parser.push(
      data({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        model: "local-chat",
        created: 1_762_000_000,
        choices: [{ index: 0, delta: { [field]: value }, finish_reason: "stop" }],
        usage,
      }),
    ),
  ).toThrow(
    expect.objectContaining({ code: "invalid_request", parameter: `choices[0].delta.${field}` }),
  );
});

it.each([
  "prompt_logprobs",
  "prompt_token_ids",
  "prompt_text",
  "kv_transfer_params",
  "ec_transfer_params",
  "metrics",
  "token_ids",
  "routed_experts",
  "logprobs",
])("rejects requests for Chat field %s before rendering", (field) => {
  expect(() =>
    parseCanonicalRequest("openai-chat", {
      model: "m",
      messages: [{ role: "user", content: "hello" }],
      [field]: true,
    }),
  ).toThrow(expect.objectContaining({ code: "unsupported_feature", parameter: `body.${field}` }));
});
