/** Shared capability inventory schema for local models and providers. */
import { z } from "zod";
import { embeddingContractSchema } from "./embedding-contract";
import { reasoningConfigSchema, validateSurfaceReasoningConfig } from "./reasoning-contract";
import { realtimeTranscriptionCapabilitiesSchema } from "./transcription-profile";

const booleanSupportSchema = z.boolean().optional();

/** Sampling parameters a target already accepts. `top_k` is the adapted field. */
const samplingExtensionSchema = z
  .object({
    parameters: z.array(z.string().trim().min(1).max(64)).max(32),
  })
  .strict();

const transcriptionCapabilitiesSchema = z
  .object({
    supported: booleanSupportSchema,
    streaming: booleanSupportSchema,
    responseFormats: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    timestampGranularities: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
    diarization: booleanSupportSchema,
    languages: z.array(z.string().trim().min(1).max(64)).max(256).optional(),
    languageDetection: booleanSupportSchema,
    multipleLanguageHints: booleanSupportSchema,
    maxUploadBytes: z
      .number()
      .int()
      .positive()
      .max(2 ** 31 - 1)
      .optional(),
    acceptedMimeTypes: z.array(z.string().trim().min(1).max(255)).max(128).optional(),
    /**
     * Live `/v1/realtime` sessions. Recipes emit it from the transcription profile; absent
     * means none. Only `supported: true` makes a target eligible.
     */
    realtime: realtimeTranscriptionCapabilitiesSchema.optional(),
  })
  .strict();

export type TranscriptionCapabilities = z.infer<typeof transcriptionCapabilitiesSchema>;
const commonCapabilityShape = {
  protocol: z.literal("openai-compatible"),
  models: z
    .object({
      list: booleanSupportSchema,
    })
    .strict()
    .optional(),
  chatCompletions: z
    .object({
      supported: booleanSupportSchema,
      streaming: booleanSupportSchema,
      vision: booleanSupportSchema,
      video: booleanSupportSchema,
      audio: booleanSupportSchema,
      /** Tool calls; absent is unknown, and only false keeps tool requests off the model. */
      tools: booleanSupportSchema,
      /** Reasoning (thinking) controls; absent is unknown, and only false refuses them. */
      reasoning: booleanSupportSchema,
      reasoningConfig: reasoningConfigSchema.optional(),
    })
    .strict()
    .superRefine((value, context) =>
      validateSurfaceReasoningConfig(value, "openaiChatCompletions", context),
    )
    .optional(),
  embeddings: z
    .object({
      supported: booleanSupportSchema,
      contract: embeddingContractSchema.optional(),
    })
    .strict()
    .optional(),
  responses: z
    .object({
      supported: booleanSupportSchema,
      streaming: booleanSupportSchema,
      statefulFollowUps: booleanSupportSchema,
      retrieve: booleanSupportSchema,
      delete: booleanSupportSchema,
      cancel: booleanSupportSchema,
      listInputItems: booleanSupportSchema,
      countTokens: booleanSupportSchema,
      compact: booleanSupportSchema,
      tools: booleanSupportSchema,
      reasoning: booleanSupportSchema,
      reasoningConfig: reasoningConfigSchema.optional(),
    })
    .strict()
    .superRefine((value, context) =>
      validateSurfaceReasoningConfig(value, "openaiResponses", context),
    )
    .optional(),
} as const;

const v1CapabilitiesSchema = z
  .object({
    version: z.literal(1),
    ...commonCapabilityShape,
    sampling: samplingExtensionSchema.optional(),
    audio: z
      .object({
        transcriptions: booleanSupportSchema,
        translations: booleanSupportSchema,
        speech: booleanSupportSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

const v2CapabilitiesSchema = z
  .object({
    version: z.literal(2),
    ...commonCapabilityShape,
    sampling: samplingExtensionSchema.optional(),
    audio: z
      .object({
        transcriptions: transcriptionCapabilitiesSchema.optional(),
        translations: transcriptionCapabilitiesSchema.optional(),
        speech: booleanSupportSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

const baseSurfaceFeatureSchema = z
  .object({
    source: z.enum(["declared", "probe", "dashboard", "provider"]),
    confidence: z.enum(["exact", "high", "estimated", "unknown"]),
    supported: booleanSupportSchema,
    streaming: booleanSupportSchema,
    // Relay inventory is accepted as a whole; out-of-range declarations are
    // ignored by declaredContextWindow rather than rejecting registration.
    maxContextTokens: z.number().int().positive().optional(),
    inputImages: booleanSupportSchema,
    outputImages: booleanSupportSchema,
    inputAudio: booleanSupportSchema,
    outputAudio: booleanSupportSchema,
    inputVideo: booleanSupportSchema,
    outputVideo: booleanSupportSchema,
    tools: booleanSupportSchema,
    parallelTools: booleanSupportSchema,
    structuredOutput: booleanSupportSchema,
    reasoning: booleanSupportSchema,
    reasoningConfig: reasoningConfigSchema.optional(),
    hostedTools: booleanSupportSchema,
    protocolVersion: z.string().trim().min(1).max(64).optional(),
    betaFeatures: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  })
  .strict();

/**
 * `streamUsage: false` marks a Chat endpoint that rejects
 * `stream_options.include_usage`; adapted streams then omit it. Absent means true.
 */
const chatStreamUsageShape = { streamUsage: booleanSupportSchema } as const;

const surfaceFeatureSchema = baseSurfaceFeatureSchema
  .extend(chatStreamUsageShape)
  .superRefine((value, context) =>
    validateSurfaceReasoningConfig(value, "openaiChatCompletions", context),
  );

const anthropicSurfaceFeatureSchema = baseSurfaceFeatureSchema
  .extend({ countTokens: booleanSupportSchema })
  .superRefine((value, context) =>
    validateSurfaceReasoningConfig(value, "anthropicMessages", context),
  );

const responsesSurfaceFeatureSchema = baseSurfaceFeatureSchema
  .extend({
    responsesLifecycle: z
      .object({
        statefulFollowUps: booleanSupportSchema,
        retrieve: booleanSupportSchema,
        delete: booleanSupportSchema,
        cancel: booleanSupportSchema,
        listInputItems: booleanSupportSchema,
        countTokens: booleanSupportSchema,
        compact: booleanSupportSchema,
      })
      .strict()
      .optional(),
  })
  .superRefine((value, context) =>
    validateSurfaceReasoningConfig(value, "openaiResponses", context),
  );

const capabilityOperationSchema = {
  openaiChatCompletions: z.enum(["create"]),
  openaiResponses: z.enum([
    "create",
    "statefulFollowUps",
    "retrieve",
    "delete",
    "cancel",
    "listInputItems",
    "countTokens",
    "compact",
  ]),
  anthropicMessages: z.enum(["create", "countTokens"]),
} as const;

function uniqueOperations<T extends z.ZodTypeAny>(operation: T) {
  return z
    .array(operation)
    .min(1)
    .max(16)
    .refine((operations) => new Set(operations).size === operations.length, {
      message: "Capability operations must be unique.",
    });
}

const v4SurfaceFeatureShape = {
  source: z.enum(["declared", "probe", "dashboard", "provider"]),
  confidence: z.enum(["exact", "high", "estimated", "unknown"]),
  streaming: booleanSupportSchema,
  // See the v3 surface equivalent above.
  maxContextTokens: z.number().int().positive().optional(),
  inputImages: booleanSupportSchema,
  outputImages: booleanSupportSchema,
  inputAudio: booleanSupportSchema,
  outputAudio: booleanSupportSchema,
  inputVideo: booleanSupportSchema,
  outputVideo: booleanSupportSchema,
  tools: booleanSupportSchema,
  parallelTools: booleanSupportSchema,
  structuredOutput: booleanSupportSchema,
  reasoning: booleanSupportSchema,
  reasoningConfig: reasoningConfigSchema.optional(),
  hostedTools: booleanSupportSchema,
} as const;

const anthropicProtocolVersionSchema = z
  .object({
    version: z.string().trim().min(1).max(64),
    betaFeatures: z
      .array(z.string().trim().min(1).max(128))
      .max(64)
      .refine((betas) => new Set(betas).size === betas.length, {
        message: "Anthropic beta features must be unique.",
      })
      .default([]),
  })
  .strict();

const v4CapabilitiesSchema = z
  .object({
    version: z.literal(4),
    protocol: z.enum(["openai-compatible", "anthropic-compatible"]),
    models: z.never().optional(),
    chatCompletions: z.never().optional(),
    responses: z.never().optional(),
    embeddings: z
      .object({
        supported: booleanSupportSchema,
        contract: embeddingContractSchema.optional(),
      })
      .strict()
      .optional(),
    audio: z
      .object({
        transcriptions: transcriptionCapabilitiesSchema.optional(),
        translations: transcriptionCapabilitiesSchema.optional(),
        speech: booleanSupportSchema,
      })
      .strict()
      .optional(),
    sampling: samplingExtensionSchema.optional(),
    surfaces: z
      .object({
        openaiChatCompletions: z
          .object({
            ...v4SurfaceFeatureShape,
            ...chatStreamUsageShape,
            operations: uniqueOperations(capabilityOperationSchema.openaiChatCompletions),
          })
          .strict()
          .superRefine((value, context) =>
            validateSurfaceReasoningConfig(value, "openaiChatCompletions", context),
          )
          .optional(),
        openaiResponses: z
          .object({
            ...v4SurfaceFeatureShape,
            operations: uniqueOperations(capabilityOperationSchema.openaiResponses),
          })
          .strict()
          .superRefine((value, context) =>
            validateSurfaceReasoningConfig(value, "openaiResponses", context),
          )
          .optional(),
        anthropicMessages: z
          .object({
            ...v4SurfaceFeatureShape,
            operations: uniqueOperations(capabilityOperationSchema.anthropicMessages),
            protocolVersions: z
              .array(anthropicProtocolVersionSchema)
              .min(1)
              .max(16)
              .refine(
                (versions) =>
                  new Set(versions.map(({ version }) => version)).size === versions.length,
                { message: "Anthropic protocol versions must be unique." },
              ),
          })
          .strict()
          .superRefine((value, context) =>
            validateSurfaceReasoningConfig(value, "anthropicMessages", context),
          )
          .optional(),
      })
      .strict(),
    source: z.enum(["declared", "probe", "dashboard", "provider"]).optional(),
    confidence: z.enum(["exact", "high", "estimated", "unknown"]).optional(),
  })
  .strict()
  .superRefine((inventory, context) => {
    const hasOpenAi =
      inventory.surfaces.openaiChatCompletions !== undefined ||
      inventory.surfaces.openaiResponses !== undefined;
    // OpenRouter may claim Messages on an openai-compatible inventory; the
    // provider-type allowlist rejects that claim on OpenAI and generic
    // openai-compatible gateways until a probe exists.
    // Anthropic-compatible inventories stay Anthropic-only.
    if (inventory.protocol === "anthropic-compatible" && hasOpenAi)
      context.addIssue({
        code: "custom",
        message: "Anthropic-compatible inventories cannot declare OpenAI surfaces.",
        path: ["surfaces"],
      });
  });

/**
 * Version 3 is the provider-independent inventory. The legacy operation fields
 * remain present so v1/v2 readers and non-generation routes can be migrated
 * independently without losing their existing meaning.
 */
const v3CapabilitiesSchema = z
  .object({
    version: z.literal(3),
    ...commonCapabilityShape,
    protocol: z.enum(["openai-compatible", "anthropic-compatible"]),
    surfaces: z
      .object({
        openaiChatCompletions: surfaceFeatureSchema.optional(),
        openaiResponses: responsesSurfaceFeatureSchema.optional(),
        anthropicMessages: anthropicSurfaceFeatureSchema.optional(),
      })
      .strict(),
    source: z.enum(["declared", "probe", "dashboard", "provider"]).optional(),
    confidence: z.enum(["exact", "high", "estimated", "unknown"]).optional(),
    sampling: samplingExtensionSchema.optional(),
    audio: z
      .object({
        transcriptions: transcriptionCapabilitiesSchema.optional(),
        translations: transcriptionCapabilitiesSchema.optional(),
        speech: booleanSupportSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

export const openAiCompatibleCapabilitiesSchema = z.discriminatedUnion("version", [
  v1CapabilitiesSchema,
  v2CapabilitiesSchema,
  v3CapabilitiesSchema,
  v4CapabilitiesSchema,
]);

export type OpenAiCompatibleCapabilities = z.infer<typeof openAiCompatibleCapabilitiesSchema>;

export function normalizeTranscriptionCapabilities(
  value: boolean | TranscriptionCapabilities | null | undefined,
): TranscriptionCapabilities | undefined {
  if (typeof value === "boolean") return { supported: value };
  return value ?? undefined;
}

export function audioOperationSupported(
  value: boolean | TranscriptionCapabilities | null | undefined,
): boolean | undefined {
  return typeof value === "boolean" ? value : value?.supported;
}

export function parseOpenAiCompatibleCapabilities(
  value: unknown,
): OpenAiCompatibleCapabilities | null {
  const parsed = openAiCompatibleCapabilitiesSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function openAiCapabilitiesFromCoarse(
  coarse: readonly string[],
): OpenAiCompatibleCapabilities {
  const text = coarse.includes("TEXT_GENERATION");
  const vision = coarse.includes("VISION_INPUT");
  const video = coarse.includes("VIDEO_INPUT");
  const audioInput = coarse.includes("AUDIO_INPUT");
  const audioOutput = coarse.includes("AUDIO_OUTPUT");
  const embedding = coarse.includes("EMBEDDING");
  const responses = coarse.includes("RESPONSES_API");
  return {
    version: 1,
    protocol: "openai-compatible",
    models: { list: true },
    ...(text || vision || video || audioInput
      ? {
          chatCompletions: {
            supported: true,
            streaming: true,
            vision,
            video,
            audio: audioInput,
          },
        }
      : {}),
    ...(embedding ? { embeddings: { supported: true } } : {}),
    ...(responses ? { responses: { supported: true, streaming: true } } : {}),
    ...(audioInput || audioOutput
      ? {
          audio: {
            ...(audioInput ? { transcriptions: true } : {}),
            ...(audioOutput ? { speech: true } : {}),
          },
        }
      : {}),
  };
}

export function supportsChatCompletions({
  capabilities,
  coarse,
}: {
  capabilities: OpenAiCompatibleCapabilities | null | undefined;
  coarse?: readonly string[] | null;
}): boolean {
  if (capabilities) {
    if (capabilities.version === 4)
      return capabilities.surfaces.openaiChatCompletions?.operations.includes("create") === true;
    return capabilities.chatCompletions?.supported === true;
  }
  return Array.isArray(coarse) && coarse.includes("TEXT_GENERATION");
}
