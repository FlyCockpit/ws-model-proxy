import { resolveExecutionPath } from "@ws-model-proxy/api/lib/surface-capabilities";
import { describe, expect, it } from "vitest";

import { profileSurfaceRequest } from "./request-feature-profiler.js";
import {
  applyReasoningConfigOverride,
  servedModelCapabilities,
  undeclaredRequestedFeatures,
} from "./served-model-capabilities.js";
import type { TranscriptionRequestProfile } from "./transcription-request.js";
import { transcriptionCapabilityCompatible } from "./transcription-request.js";

const french: TranscriptionRequestProfile = {
  stream: true,
  timestampGranularities: [],
  diarizationRequested: false,
  languageHints: ["fr"],
};

describe("servedModelCapabilities", () => {
  it("passes function tools to a native local Chat endpoint with unknown tool support", () => {
    const capabilities = servedModelCapabilities({ capabilities: ["TEXT_GENERATION"] });
    const request = profileSurfaceRequest({
      tools: [{ type: "function", function: { name: "lookup", parameters: {} } }],
      parallel_tool_calls: false,
    });
    expect(request).toEqual({ tools: true });
    expect(
      resolveExecutionPath({
        capabilities,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request,
      }).mode,
    ).toBe("native");
  });

  it("passes implicit parallel tool requests to a native local Chat endpoint", () => {
    const capabilities = servedModelCapabilities({ capabilities: ["TEXT_GENERATION"] });
    const request = profileSurfaceRequest({
      tools: [{ type: "function", function: { name: "lookup" } }],
    });
    expect(request).toEqual({ tools: true, parallelTools: true });
    expect(
      resolveExecutionPath({
        capabilities,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request,
      }).mode,
    ).toBe("native");
  });

  it("routes transcriptions by the profile the runtime definition declares", () => {
    const capabilities = servedModelCapabilities({
      capabilities: [],
      type: "TRANSCRIPTION",
      embeddingContract: null,
      transcriptionProfile: {
        streaming: true,
        languages: ["fr"],
        realtime: { adapter: "segmented" },
      },
    });
    expect(capabilities.audio?.transcriptions).toEqual({
      supported: true,
      streaming: true,
      languages: ["fr"],
      realtime: { supported: true, adapter: "segmented" },
    });
    const transcriptions = capabilities.audio?.transcriptions;
    expect(
      typeof transcriptions === "object" &&
        transcriptionCapabilityCompatible({ capability: transcriptions, request: french }),
    ).toBe(true);
  });

  it("keeps a model without a profile on the coarse flags", () => {
    const capabilities = servedModelCapabilities({
      capabilities: ["AUDIO_INPUT", "AUDIO_OUTPUT"],
      embeddingContract: null,
      transcriptionProfile: null,
    });
    expect(capabilities.version).toBe(1);
    expect(capabilities.audio).toEqual({ transcriptions: true, speech: true });
  });

  it("keeps speech next to a declared profile", () => {
    const capabilities = servedModelCapabilities({
      capabilities: ["AUDIO_OUTPUT"],
      type: "TRANSCRIPTION",
      embeddingContract: null,
      transcriptionProfile: { languages: ["fr"] },
    });
    expect(capabilities.audio).toEqual({
      transcriptions: { supported: true, languages: ["fr"] },
      speech: true,
    });
  });

  it("ignores a profile left on a model that is no longer a transcription model", () => {
    const capabilities = servedModelCapabilities({
      capabilities: ["TEXT_GENERATION"],
      type: "LLM",
      embeddingContract: null,
      transcriptionProfile: { languages: ["fr"], realtime: { adapter: "segmented" } },
    });
    expect(capabilities.version).toBe(1);
    expect(capabilities.audio).toBeUndefined();
  });
});

describe("declared tool and reasoning support", () => {
  const toolRequest = profileSurfaceRequest({
    tools: [{ type: "function", function: { name: "lookup", parameters: {} } }],
    parallel_tool_calls: false,
  });
  const path = (
    capabilities: ReturnType<typeof servedModelCapabilities>,
    requestedSurface: "OPENAI_CHAT_COMPLETIONS" | "OPENAI_RESPONSES",
    request = toolRequest,
  ) => resolveExecutionPath({ capabilities, requestedSurface, request }).mode;

  it("puts the declarations on Chat Completions and Responses", () => {
    const capabilities = servedModelCapabilities({
      capabilities: ["TEXT_GENERATION", "RESPONSES_API"],
      tools: true,
      reasoning: false,
    });
    expect(capabilities).toMatchObject({
      chatCompletions: { supported: true, tools: true, reasoning: false },
      responses: { supported: true, tools: true, reasoning: false },
    });
  });

  it("leaves undeclared (null) support unknown", () => {
    const capabilities = servedModelCapabilities({
      capabilities: ["TEXT_GENERATION"],
      tools: null,
      reasoning: null,
    });
    expect(capabilities.version === 1 && capabilities.chatCompletions).toEqual({
      supported: true,
      streaming: true,
      vision: false,
      video: false,
      audio: false,
    });
    expect(path(capabilities, "OPENAI_CHAT_COMPLETIONS")).toBe("native");
  });

  it("keeps tool requests off a model declared without tools", () => {
    const declined = servedModelCapabilities({ capabilities: ["TEXT_GENERATION"], tools: false });
    expect(path(declined, "OPENAI_CHAT_COMPLETIONS")).toBe("unavailable");
    // A request without tools still reaches it.
    expect(path(declined, "OPENAI_CHAT_COMPLETIONS", {})).toBe("native");
    const declared = servedModelCapabilities({ capabilities: ["TEXT_GENERATION"], tools: true });
    expect(path(declared, "OPENAI_CHAT_COMPLETIONS")).toBe("native");
  });

  it("keeps reasoning requests off a model declared without reasoning", () => {
    const request = profileSurfaceRequest({ reasoning: { effort: "high" } });
    expect(request).toMatchObject({ reasoning: true });
    const declined = servedModelCapabilities({
      capabilities: ["TEXT_GENERATION", "RESPONSES_API"],
      reasoning: false,
    });
    expect(path(declined, "OPENAI_RESPONSES", request)).toBe("unavailable");
    const unknown = servedModelCapabilities({ capabilities: ["TEXT_GENERATION", "RESPONSES_API"] });
    expect(path(unknown, "OPENAI_RESPONSES", request)).toBe("native");
  });

  it("keeps the declarations on a transcription model's version 2 capabilities", () => {
    const capabilities = servedModelCapabilities({
      capabilities: ["TEXT_GENERATION"],
      type: "TRANSCRIPTION",
      transcriptionProfile: { streaming: true },
      tools: false,
    });
    expect(capabilities.version).toBe(2);
    expect(capabilities.version === 2 && capabilities.chatCompletions?.tools).toBe(false);
  });
  it("applies reasoningConfig override over node-declared config and falls back when cleared", () => {
    const detected = {
      openaiChatCompletions: { supportedLevels: ["low", "medium"], defaultLevel: "low" },
      openaiResponses: { supportedLevels: ["low", "medium", "high"], defaultLevel: "medium" },
    };
    const withDetectedOnly = servedModelCapabilities({
      capabilities: ["TEXT_GENERATION", "RESPONSES_API"],
      detectedReasoningConfig: detected,
    });
    expect(withDetectedOnly.version === 1 && withDetectedOnly.chatCompletions?.reasoning).toBe(
      true,
    );
    expect(
      withDetectedOnly.version === 1 && withDetectedOnly.chatCompletions?.reasoningConfig,
    ).toEqual(detected.openaiChatCompletions);
    expect(withDetectedOnly.version === 1 && withDetectedOnly.responses?.reasoningConfig).toEqual(
      detected.openaiResponses,
    );

    const withPerSurfaceOverride = servedModelCapabilities({
      capabilities: ["TEXT_GENERATION", "RESPONSES_API"],
      reasoning: true,
      detectedReasoningConfig: detected,
      reasoningConfig: {
        openaiChatCompletions: { supportedLevels: ["high", "xhigh"], defaultLevel: "high" },
      },
    });
    expect(
      withPerSurfaceOverride.version === 1 &&
        withPerSurfaceOverride.chatCompletions?.reasoningConfig,
    ).toEqual({ supportedLevels: ["high", "xhigh"], defaultLevel: "high" });
    // Unoverridden surface falls back to node-declared.
    expect(
      withPerSurfaceOverride.version === 1 && withPerSurfaceOverride.responses?.reasoningConfig,
    ).toEqual(detected.openaiResponses);

    const suppressed = servedModelCapabilities({
      capabilities: ["TEXT_GENERATION"],
      reasoning: false,
      detectedReasoningConfig: detected,
    });
    expect(suppressed.version === 1 && suppressed.chatCompletions?.reasoning).toBe(false);
    expect(suppressed.version === 1 && suppressed.chatCompletions?.reasoningConfig).toBeUndefined();

    // v4 inventory: override wins on overridden surface, node-declared stays on other surfaces.
    const v4Base = {
      version: 4 as const,
      protocol: "openai-compatible" as const,
      surfaces: {
        openaiChatCompletions: {
          source: "declared" as const,
          confidence: "exact" as const,
          operations: ["create" as const],
          reasoning: true,
          reasoningConfig: { supportedLevels: ["low" as const], defaultLevel: "low" as const },
        },
        anthropicMessages: {
          source: "declared" as const,
          confidence: "exact" as const,
          operations: ["create" as const],
          protocolVersions: [{ version: "2023-06-01", betaFeatures: [] }],
          reasoning: true,
          reasoningConfig: {
            supportedLevels: ["medium" as const],
            defaultLevel: "medium" as const,
          },
        },
      },
    };
    const v4Overridden = applyReasoningConfigOverride(v4Base, {
      reasoning: true,
      reasoningConfig: {
        openaiChatCompletions: { supportedLevels: ["low", "high"], defaultLevel: "high" },
      },
    });
    expect(
      v4Overridden.version === 4 && v4Overridden.surfaces.openaiChatCompletions?.reasoningConfig,
    ).toEqual({ supportedLevels: ["low", "high"], defaultLevel: "high" });
    expect(
      v4Overridden.version === 4 && v4Overridden.surfaces.anthropicMessages?.reasoningConfig,
    ).toEqual({ supportedLevels: ["medium"], defaultLevel: "medium" });

    // Local ANTHROPIC runtime builds a v4 anthropic-compatible inventory and applies overrides.
    const anthropicLocal = servedModelCapabilities({
      capabilities: ["TEXT_GENERATION", "VISION_INPUT"],
      api: "ANTHROPIC",
      reasoning: true,
      detectedReasoningConfig: {
        anthropicMessages: { supportedLevels: ["low"], defaultLevel: "low" },
      },
      reasoningConfig: {
        anthropicMessages: {
          supportedLevels: ["low", "high"],
          defaultLevel: "high",
          encoding: { kind: "anthropic_thinking" },
        },
      },
    });
    expect(anthropicLocal.version).toBe(4);
    expect(anthropicLocal.protocol).toBe("anthropic-compatible");
    expect(
      anthropicLocal.version === 4 && anthropicLocal.surfaces.anthropicMessages?.reasoningConfig,
    ).toEqual({
      supportedLevels: ["low", "high"],
      defaultLevel: "high",
      encoding: { kind: "anthropic_thinking" },
    });

    // Empty capabilities override on an ANTHROPIC runtime disables anthropicMessages generation.
    const anthropicEmpty = servedModelCapabilities({
      capabilities: [],
      api: "ANTHROPIC",
      reasoning: true,
      reasoningConfig: { anthropicMessages: { supportedLevels: ["low", "high"] } },
    });
    expect(anthropicEmpty.version).toBe(4);
    expect(
      anthropicEmpty.version === 4 && anthropicEmpty.surfaces.anthropicMessages,
    ).toBeUndefined();

    // applyReasoningConfigOverride strips existing v1 reasoningConfig when reasoning becomes false,
    // and preserves existing v1 reasoningConfig on unrelated (tools-only) or single-surface overrides.
    const v1Base = {
      version: 1 as const,
      protocol: "openai-compatible" as const,
      chatCompletions: {
        supported: true,
        reasoning: true,
        reasoningConfig: { supportedLevels: ["low" as const, "high" as const] },
      },
      responses: {
        supported: true,
        reasoning: true,
        reasoningConfig: { supportedLevels: ["medium" as const], defaultLevel: "medium" as const },
      },
    };
    const toolsOnlyV1 = applyReasoningConfigOverride(v1Base, { tools: true });
    expect(toolsOnlyV1.version === 1 && toolsOnlyV1.chatCompletions?.tools).toBe(true);
    expect(toolsOnlyV1.version === 1 && toolsOnlyV1.chatCompletions?.reasoningConfig).toEqual({
      supportedLevels: ["low", "high"],
    });
    expect(toolsOnlyV1.version === 1 && toolsOnlyV1.responses?.reasoningConfig).toEqual({
      supportedLevels: ["medium"],
      defaultLevel: "medium",
    });

    const singleSurfaceV1 = applyReasoningConfigOverride(v1Base, {
      reasoning: true,
      reasoningConfig: { openaiChatCompletions: { supportedLevels: ["high"] } },
    });
    expect(
      singleSurfaceV1.version === 1 && singleSurfaceV1.chatCompletions?.reasoningConfig,
    ).toEqual({ supportedLevels: ["high"] });
    expect(singleSurfaceV1.version === 1 && singleSurfaceV1.responses?.reasoningConfig).toEqual({
      supportedLevels: ["medium"],
      defaultLevel: "medium",
    });

    const strippedV1 = applyReasoningConfigOverride(v1Base, { reasoning: false });
    expect(strippedV1.version === 1 && strippedV1.chatCompletions?.reasoning).toBe(false);
    expect(strippedV1.version === 1 && strippedV1.chatCompletions?.reasoningConfig).toBeUndefined();
    expect(strippedV1.version === 1 && strippedV1.responses?.reasoning).toBe(false);
    expect(strippedV1.version === 1 && strippedV1.responses?.reasoningConfig).toBeUndefined();
  });
});

describe("undeclaredRequestedFeatures", () => {
  const model = (tools?: boolean, reasoning?: boolean) =>
    servedModelCapabilities({
      capabilities: ["TEXT_GENERATION", "RESPONSES_API"],
      tools,
      reasoning,
    });

  it("counts the requested tool and reasoning needs not declared true", () => {
    const both = { tools: true, reasoning: true };
    expect(undeclaredRequestedFeatures(model(true, true), both)).toBe(0);
    expect(undeclaredRequestedFeatures(model(true), both)).toBe(1);
    expect(undeclaredRequestedFeatures(model(), both)).toBe(2);
    expect(undeclaredRequestedFeatures(model(), { tools: true })).toBe(1);
    expect(undeclaredRequestedFeatures(model(undefined, true), { tools: true })).toBe(1);
  });

  it("is 0 when the request needs neither", () => {
    expect(undeclaredRequestedFeatures(model(), {})).toBe(0);
    expect(undeclaredRequestedFeatures(model(), undefined)).toBe(0);
    expect(undeclaredRequestedFeatures(null, {})).toBe(0);
    // Non-none reasoningLevels also count as needing reasoning.
    expect(undeclaredRequestedFeatures(model(), { reasoningLevels: ["high"] })).toBe(1);
    expect(undeclaredRequestedFeatures(model(undefined, true), { reasoningLevels: ["high"] })).toBe(
      0,
    );
    expect(undeclaredRequestedFeatures(model(), { reasoningLevels: ["none"] })).toBe(0);
  });
});
