import { parseEmbeddingContract } from "@ws-model-proxy/api/lib/embedding-contract";
import {
  type OpenAiCompatibleCapabilities,
  openAiCapabilitiesFromCoarse,
} from "@ws-model-proxy/api/lib/openai-compatible-capabilities";
import {
  mergeReasoningConfigFields,
  parseReasoningConfigOverride,
  type ReasoningConfig,
  type ReasoningConfigOverride,
  type ReasoningContractSurface,
  resolveEffectiveReasoningConfig,
} from "@ws-model-proxy/api/lib/reasoning-contract";
import type { SurfaceRequestRequirements } from "@ws-model-proxy/api/lib/surface-capabilities";
import { transcriptionProfileSchema } from "@ws-model-proxy/api/lib/transcription-profile";

function mergeSurfaceFeature<
  T extends { reasoning?: boolean; reasoningConfig?: ReasoningConfig; tools?: boolean },
>(
  feature: T | undefined,
  surface: ReasoningContractSurface,
  options: {
    tools: boolean | undefined;
    reasoning: boolean | undefined;
    override: ReasoningConfigOverride | null;
    detected: ReasoningConfigOverride | null;
  },
): T | undefined {
  if (!feature) return undefined;
  const { tools, reasoning, override, detected } = options;
  const baseTools = tools !== undefined ? tools : feature.tools;
  if (reasoning === false) {
    const { reasoningConfig: _dropped, ...withoutConfig } = feature;
    return {
      ...withoutConfig,
      ...(baseTools === undefined ? {} : { tools: baseTools }),
      reasoning: false,
    } as T;
  }
  const overrideConfig = resolveEffectiveReasoningConfig({ override, detected: null, surface });
  const baseConfig =
    feature.reasoningConfig ??
    resolveEffectiveReasoningConfig({ override: null, detected, surface });
  const effectiveConfig = mergeReasoningConfigFields(baseConfig, overrideConfig);
  const effectiveReasoning = reasoning === true ? true : effectiveConfig ? true : feature.reasoning;
  const { reasoningConfig: _prev, ...withoutConfig } = feature;
  return {
    ...withoutConfig,
    ...(baseTools === undefined ? {} : { tools: baseTools }),
    ...(effectiveReasoning === undefined ? {} : { reasoning: effectiveReasoning }),
    ...(effectiveReasoning === true && effectiveConfig ? { reasoningConfig: effectiveConfig } : {}),
  } as T;
}

/**
 * Apply admin reasoning overrides on top of a capability inventory (v1/v2/v3/v4).
 * Effective config = admin override (if set for the surface or all surfaces), else
 * base/node-declared config. An explicit `reasoning: false` suppresses any reasoningConfig.
 */
export function applyReasoningConfigOverride(
  capabilities: OpenAiCompatibleCapabilities,
  options: {
    tools?: boolean | null;
    reasoning?: boolean | null;
    reasoningConfig?: unknown;
    detectedReasoningConfig?: unknown;
  },
): OpenAiCompatibleCapabilities {
  const tools = options.tools ?? undefined;
  const reasoning = options.reasoning ?? undefined;
  const override = parseReasoningConfigOverride(options.reasoningConfig);
  const detected = parseReasoningConfigOverride(options.detectedReasoningConfig);
  if (tools === undefined && reasoning === undefined && override === null && detected === null) {
    return capabilities;
  }
  const mergeOpts = { tools, reasoning, override, detected };
  if (capabilities.version === 3 || capabilities.version === 4) {
    const nextSurfaces = {
      ...(capabilities.surfaces.openaiChatCompletions
        ? {
            openaiChatCompletions: mergeSurfaceFeature(
              capabilities.surfaces.openaiChatCompletions,
              "openaiChatCompletions",
              mergeOpts,
            ),
          }
        : {}),
      ...(capabilities.surfaces.openaiResponses
        ? {
            openaiResponses: mergeSurfaceFeature(
              capabilities.surfaces.openaiResponses,
              "openaiResponses",
              mergeOpts,
            ),
          }
        : {}),
      ...(capabilities.surfaces.anthropicMessages
        ? {
            anthropicMessages: mergeSurfaceFeature(
              capabilities.surfaces.anthropicMessages,
              "anthropicMessages",
              mergeOpts,
            ),
          }
        : {}),
    };
    return {
      ...capabilities,
      surfaces: nextSurfaces,
    } as OpenAiCompatibleCapabilities;
  }
  return {
    ...capabilities,
    ...(capabilities.chatCompletions
      ? {
          chatCompletions: mergeSurfaceFeature(
            capabilities.chatCompletions,
            "openaiChatCompletions",
            mergeOpts,
          ),
        }
      : {}),
    ...(capabilities.responses
      ? {
          responses: mergeSurfaceFeature(capabilities.responses, "openaiResponses", mergeOpts),
        }
      : {}),
  };
}

/**
 * A served model's request capabilities: its effective coarse capabilities (the owner's
 * override, else detected), with its embedding vector-space contract and, for speech-to-text,
 * for a TRANSCRIPTION model, the transcription profile its runtime definition declares (`models[].transcription`: the
 * language hints, response formats, streaming and so on requests are routed by). A declared
 * profile means the model serves `/v1/audio/transcriptions` even without `audio_input`, and its
 * `realtime` block is what `/v1/models` advertises as live (sessions route through
 * `realtime/routing.ts`, which reads the same profile).
 * The owner's `tools`, `reasoning` and `reasoningConfig` declarations apply to the enabled
 * surfaces (effective reasoningConfig = owner override if set, else node-declared); null
 * (undeclared) stays unknown, which routing lets through.
 */
export function servedModelCapabilities(model: {
  capabilities: readonly string[];
  /** RuntimeVersion.api: ANTHROPIC runtimes expose native `anthropicMessages` (v4). */
  api?: "OPENAI" | "ANTHROPIC" | null;
  /** RuntimeModel.type: only a TRANSCRIPTION model's profile counts. */
  type?: string;
  embeddingContract?: unknown;
  transcriptionProfile?: unknown;
  /** RuntimeModel.declaredTools: null or absent is unknown. */
  tools?: boolean | null;
  /** RuntimeModel.declaredReasoning: null or absent is unknown. */
  reasoning?: boolean | null;
  /** RuntimeModel.detectedReasoningConfig: node-declared reasoning config. */
  detectedReasoningConfig?: unknown;
  /** RuntimeModel.declaredReasoningConfig: owner reasoning config override. */
  reasoningConfig?: unknown;
  /** Optional node-declared capability inventory (v3/v4) to layer overrides onto. */
  baseCapabilities?: OpenAiCompatibleCapabilities | null;
}): OpenAiCompatibleCapabilities {
  if (model.baseCapabilities) {
    return applyReasoningConfigOverride(model.baseCapabilities, {
      tools: model.tools,
      reasoning: model.reasoning,
      reasoningConfig: model.reasoningConfig,
      detectedReasoningConfig: model.detectedReasoningConfig,
    });
  }
  if (model.api === "ANTHROPIC") {
    const coarse = model.capabilities;
    const text = coarse.includes("TEXT_GENERATION");
    const vision = coarse.includes("VISION_INPUT");
    const audioInput = coarse.includes("AUDIO_INPUT");
    const video = coarse.includes("VIDEO_INPUT");
    const anthropicInventory: OpenAiCompatibleCapabilities = {
      version: 4,
      protocol: "anthropic-compatible",
      surfaces:
        text || vision || video || audioInput
          ? {
              anthropicMessages: {
                source: "declared",
                confidence: "high",
                streaming: true,
                operations: ["create"],
                protocolVersions: [{ version: "2023-06-01", betaFeatures: [] }],
                ...(vision ? { inputImages: true } : {}),
                ...(audioInput ? { inputAudio: true } : {}),
                ...(video ? { inputVideo: true } : {}),
              },
            }
          : {},
    };
    return applyReasoningConfigOverride(anthropicInventory, {
      tools: model.tools,
      reasoning: model.reasoning,
      reasoningConfig: model.reasoningConfig,
      detectedReasoningConfig: model.detectedReasoningConfig,
    });
  }
  let capabilities = openAiCapabilitiesFromCoarse(model.capabilities);
  const contract = parseEmbeddingContract(model.embeddingContract);
  if (capabilities.version === 1 && capabilities.embeddings && contract)
    capabilities = { ...capabilities, embeddings: { ...capabilities.embeddings, contract } };
  const profile =
    model.type === "TRANSCRIPTION"
      ? transcriptionProfileSchema.safeParse(model.transcriptionProfile)
      : null;
  if (capabilities.version === 1 && profile?.success) {
    const { realtime, ...file } = profile.data;
    // Version 2 carries a transcription profile (version 1 only booleans).
    const { audio, ...rest } = capabilities;
    capabilities = {
      ...rest,
      version: 2,
      audio: {
        transcriptions: {
          supported: true,
          ...file,
          ...(realtime ? { realtime: { supported: true, ...realtime } } : {}),
        },
        ...(audio?.speech === true ? { speech: true } : {}),
      },
    };
  }
  return applyReasoningConfigOverride(capabilities, {
    tools: model.tools,
    reasoning: model.reasoning,
    reasoningConfig: model.reasoningConfig,
    detectedReasoningConfig: model.detectedReasoningConfig,
  });
}

/**
 * How many of the request's tool and reasoning needs this served model is not declared to
 * meet (0, 1 or 2). Pools route to the lowest count first, so a member declared to take tools
 * wins over an unknown one; a member declared without them never gets here (routing refuses it).
 */
export function undeclaredRequestedFeatures(
  capabilities: OpenAiCompatibleCapabilities | null | undefined,
  request: Pick<SurfaceRequestRequirements, "tools" | "reasoning" | "reasoningLevels"> | undefined,
): number {
  const needsReasoning = Boolean(
    request?.reasoning || request?.reasoningLevels?.some((level) => level !== "none"),
  );
  if (!request || (!request.tools && !needsReasoning)) return 0;
  const surfaces: Array<{ tools?: boolean; reasoning?: boolean } | undefined> = !capabilities
    ? []
    : capabilities.version === 3 || capabilities.version === 4
      ? Object.values(capabilities.surfaces).filter((surface) =>
          surface
            ? "operations" in surface
              ? surface.operations.includes("create")
              : surface.supported === true
            : false,
        )
      : [capabilities.chatCompletions, capabilities.responses].filter(
          (surface) => surface?.supported === true,
        );
  let undeclared = 0;
  if (request.tools && !surfaces.some((surface) => surface?.tools === true)) undeclared += 1;
  if (needsReasoning && !surfaces.some((surface) => surface?.reasoning === true)) undeclared += 1;
  return undeclared;
}
