/**
 * Opt-in live check: a real Chat Completions upstream, adapted to Anthropic Messages and OpenAI
 * Responses, completes without an adapter error, streamed and non-streamed.
 *
 * The incident behind it: a self-hosted DeepSeek (vLLM-style Chat upstream) streamed its whole
 * answer, then the adapter rejected engine metadata and ended the adapted stream with an error.
 * Fixture tests pin the vLLM/SGLang shapes (`engine-shapes`); this runs the adapter over the bytes
 * a real provider sends today. Each model gets ONE streamed and ONE non-streamed request; the
 * streamed bytes are teed into both target adaptations.
 *
 * Skipped unless `LIVE_ADAPTER=1`; reads `MODEL_API_KEY` (and optional `MODEL_BASE_URL`, default
 * OpenRouter, and `MODEL_MAX_USD`, default 1). Never runs in CI. Run it with:
 *
 *   LIVE_ADAPTER=1 MODEL_API_KEY=… pnpm --filter server exec vitest run \
 *     src/model-api/protocols/adapter.live.test.ts
 *
 * `LIVE_ADAPTER_MODELS` (comma-separated ids) replaces the default model list.
 */
import { describe, expect, it } from "vitest";
import {
  adaptNonstreamResponse,
  createProtocolAdaptationTransform,
  parseCanonicalRequest,
} from "./adaptation.js";
import type { ProtocolSurface } from "./canonical.js";

const live = process.env.LIVE_ADAPTER === "1";

/** The incident's model first, then other Chat families whose streams differ in shape. */
const DEFAULT_MODELS = [
  "deepseek/deepseek-v4.1-flash",
  "qwen/qwen3.8-max-0902",
  "meta-llama/llama-3.3-70b-instruct",
];

const models = process.env.LIVE_ADAPTER_MODELS
  ? process.env.LIVE_ADAPTER_MODELS.split(",").map((id) => id.trim())
  : DEFAULT_MODELS;

const targets: ProtocolSurface[] = ["anthropic-messages", "openai-responses"];
const PROMPT = "Count from one to five in words, comma-separated.";

/** The adapted client's own request, as routes pass it to the stream transform. */
function clientRequest(target: "anthropic-messages" | "openai-responses") {
  return target === "anthropic-messages"
    ? parseCanonicalRequest(target, {
        model: "pool",
        max_tokens: 64,
        stream: true,
        messages: [{ role: "user", content: PROMPT }],
      })
    : parseCanonicalRequest(target, { model: "pool", stream: true, input: PROMPT });
}

let spentUsd = 0;
// OpenRouter reports `usage.cost`; another MODEL_BASE_URL may not, so the cap counts only that.
const maxUsd = Number(process.env.MODEL_MAX_USD ?? "1");
const capUsd = Number.isFinite(maxUsd) ? maxUsd : 1;

function base(): string {
  return (process.env.MODEL_BASE_URL ?? "https://openrouter.ai/api/v1").replace(/\/$/, "");
}

async function chat(model: string, stream: boolean): Promise<Response> {
  const key = process.env.MODEL_API_KEY ?? "";
  const openRouter = new URL(base()).hostname === "openrouter.ai";
  return fetch(`${base()}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: PROMPT }],
      max_tokens: 64,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(openRouter ? { usage: { include: true } } : {}),
    }),
    signal: AbortSignal.timeout(120_000),
  });
}

/** The key is cut out of any diagnostic in case an upstream echoes it. */
function redacted(value: string): string {
  const key = process.env.MODEL_API_KEY;
  return key ? value.replaceAll(key, "<key>") : value;
}

async function adaptStream(
  body: ReadableStream<Uint8Array>,
  target: "anthropic-messages" | "openai-responses",
) {
  const output = body.pipeThrough(
    createProtocolAdaptationTransform({
      source: "openai-chat",
      target,
      request: clientRequest(target),
    }),
  );
  return new Response(output).text();
}

function streamedCost(raw: string): number {
  let cost = 0;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: {")) continue;
    try {
      const value = JSON.parse(line.slice(6)) as { usage?: { cost?: number } };
      cost += value.usage?.cost ?? 0;
    } catch {
      // Not a JSON event; the adapter's own verdict is asserted separately.
    }
  }
  return cost;
}

describe.skipIf(!live)("live: a real Chat upstream adapts to Messages and Responses", () => {
  it.each(models)(
    "%s streams through both adapted targets",
    async (model) => {
      expect(process.env.MODEL_API_KEY, "MODEL_API_KEY").toBeTruthy();
      expect(spentUsd, "spend cap reached").toBeLessThan(capUsd);
      const response = await chat(model, true);
      if (!response.ok || !response.body) {
        const text = await response.text();
        throw new Error(`${model}: HTTP ${response.status} ${redacted(text).slice(0, 300)}`);
      }
      const [raw, rest] = response.body.tee();
      const [forMessages, forResponses] = rest.tee();
      const [rawText, messages, responses] = await Promise.all([
        new Response(raw).text(),
        adaptStream(forMessages, "anthropic-messages"),
        adaptStream(forResponses, "openai-responses"),
      ]);
      spentUsd += streamedCost(rawText);
      for (const [target, text] of [
        ["anthropic-messages", messages],
        ["openai-responses", responses],
      ] as const) {
        const detail = `${model} → ${target}: ${redacted(text).slice(-600)}`;
        expect(text, detail).not.toContain("event: error");
        expect(text, detail).toMatch(
          target === "anthropic-messages"
            ? /event: message_stop\r?\n/
            : /event: response\.(?:completed|incomplete)\r?\n/,
        );
        expect(text, detail).toMatch(/text_delta|output_text\.delta/);
      }
    },
    150_000,
  );

  it.each(models)(
    "%s non-streamed reply adapts to both targets",
    async (model) => {
      expect(process.env.MODEL_API_KEY, "MODEL_API_KEY").toBeTruthy();
      expect(spentUsd, "spend cap reached").toBeLessThan(capUsd);
      const response = await chat(model, false);
      const text = await response.text();
      expect(response.status, `${model}: ${redacted(text).slice(0, 300)}`).toBeLessThan(400);
      const body = JSON.parse(text) as { usage?: { cost?: number } };
      spentUsd += body.usage?.cost ?? 0;
      for (const target of targets) {
        const adapted = adaptNonstreamResponse({
          source: "openai-chat",
          target,
          body,
          status: response.status,
          headers: response.headers,
        });
        expect(adapted.ok, `${model} → ${target}`).toBe(true);
      }
    },
    150_000,
  );
});
