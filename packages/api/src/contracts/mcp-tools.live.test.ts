/**
 * Opt-in live check: every model family accepts the full advertised MCP tool list.
 *
 * MCP clients send all tool schemas with every turn, so one schema a provider rejects fails
 * every turn (see `portable-schema.ts`). This runs ONE real turn per family through OpenRouter
 * with all 28 tools attached (not called) and asserts no 4xx. Skipped unless
 * `LIVE_TOOL_SCHEMAS=1`; reads `MODEL_API_KEY` (and optional `MODEL_BASE_URL`, default
 * OpenRouter, and `MODEL_MAX_USD`, default 1). Never runs in CI. Run it with:
 *
 *   LIVE_TOOL_SCHEMAS=1 MODEL_API_KEY=… pnpm --filter @ws-model-proxy/api exec vitest run \
 *     src/contracts/mcp-tools.live.test.ts
 *
 * `LIVE_TOOL_SCHEMA_MODELS` (comma-separated OpenRouter ids) replaces the default model list.
 * It goes through OpenRouter's Chat Completions translation, so it does not prove what native
 * Gemini `generateContent` or Anthropic `input_schema` clients accept; the lint in
 * `contracts.test.ts` keeps the list in the subset those accept.
 */
import { describe, expect, it } from "vitest";
import { advertisedToolList } from "./mcp-tools";

const live = process.env.LIVE_TOOL_SCHEMAS === "1";

/** One model per family the proxy and its MCP clients reach (OpenRouter ids, 12-08). */
const DEFAULT_MODELS: ReadonlyArray<{ id: string; providers?: string[] }> = [
  { id: "openai/gpt-6.2-sol", providers: ["openai"] },
  { id: "anthropic/claude-haiku-5.5", providers: ["anthropic"] },
  // Gemini proto rejected type arrays for every turn (the incident behind this test).
  { id: "google/gemini-4-neon", providers: ["google-ai-studio", "google-vertex"] },
  { id: "google/gemini-4-hydrogen", providers: ["google-ai-studio", "google-vertex"] },
  { id: "x-ai/grok-4.7" },
  { id: "deepseek/deepseek-v4.1-flash" },
  { id: "mistralai/mistral-small-2603" },
  { id: "qwen/qwen3.8-max-0902" },
  // Multiple standard OpenRouter endpoints support tools for this Llama model.
  { id: "meta-llama/llama-3.3-70b-instruct" },
];

const models = process.env.LIVE_TOOL_SCHEMA_MODELS
  ? process.env.LIVE_TOOL_SCHEMA_MODELS.split(",").map((id) => ({ id: id.trim() }))
  : DEFAULT_MODELS;

const tools = advertisedToolList().map((tool) => ({
  type: "function",
  function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
}));

let spentUsd = 0;
// OpenRouter reports `usage.cost`; another MODEL_BASE_URL may not, so the cap counts only that.
const maxUsd = Number(process.env.MODEL_MAX_USD ?? "1");
const capUsd = Number.isFinite(maxUsd) ? maxUsd : 1;

describe.skipIf(!live)("live: every model family accepts the advertised MCP tools", () => {
  it.each(models)(
    "$id answers one turn with all tools attached",
    async ({ id, providers }) => {
      const key = process.env.MODEL_API_KEY;
      expect(key, "MODEL_API_KEY").toBeTruthy();
      expect(spentUsd, "spend cap reached").toBeLessThan(capUsd);
      const base = (process.env.MODEL_BASE_URL ?? "https://openrouter.ai/api/v1").replace(
        /\/$/,
        "",
      );
      const response = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: id,
          messages: [
            { role: "user", content: "Reply with the single word: ok. Do not call tools." },
          ],
          tools,
          tool_choice: "auto",
          max_tokens: 64,
          // OpenRouter-only fields: cost reporting and pinning the family's own provider.
          ...(new URL(base).hostname === "openrouter.ai"
            ? {
                usage: { include: true },
                ...(providers ? { provider: { only: providers, allow_fallbacks: false } } : {}),
              }
            : {}),
        }),
        signal: AbortSignal.timeout(120_000),
      });
      const text = await response.text();
      let body: { usage?: { cost?: number }; error?: { message?: string } } = {};
      try {
        body = JSON.parse(text) as typeof body;
      } catch {
        // A non-JSON body is reported through the status assertion below.
      }
      spentUsd += body.usage?.cost ?? 0;
      // The diagnostic names the rejected schema; the key is cut out in case an upstream echoes it.
      const redacted = (value: string) => value.replaceAll(key ?? "", "<key>");
      const detail = body.error?.message
        ? redacted(body.error.message)
        : redacted(text).slice(0, 500);
      expect(response.status, `${id}: ${detail}`).toBeLessThan(400);
      expect(body.error === undefined, `${id}: ${detail}`).toBe(true);
    },
    150_000,
  );
});
