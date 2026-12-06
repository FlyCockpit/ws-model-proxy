import { z } from "zod";

export const reasoningLevels = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const reasoningLevelSchema = z.enum(reasoningLevels);
export type ReasoningLevel = z.infer<typeof reasoningLevelSchema>;
export type ChatTestReasoningSelection = "unset" | ReasoningLevel;

// The encoder reserves 1,024 tokens for visible output. Keeping the configured
// budget at or below this value means both the budget and `budget + 1024` remain
// exactly representable in JavaScript and on the Rust JSON wire contract.
export const ANTHROPIC_THINKING_BUDGET_MAX = Number.MAX_SAFE_INTEGER - 1024;

export const reasoningEncodingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("openai_reasoning_effort") }).strict(),
  z.object({ kind: z.literal("openai_reasoning_object") }).strict(),
  z.object({ kind: z.literal("openai_output_config_effort") }).strict(),
  z.object({ kind: z.literal("openai_top_level_effort") }).strict(),
  z
    .object({
      kind: z.literal("anthropic_thinking"),
      budgetByLevel: z
        .partialRecord(
          reasoningLevelSchema,
          z.number().int().min(1024).max(ANTHROPIC_THINKING_BUDGET_MAX),
        )
        .optional(),
    })
    .strict(),
  z.object({ kind: z.literal("anthropic_adaptive_thinking") }).strict(),
  z.object({ kind: z.literal("anthropic_output_config_effort") }).strict(),
]);
export type ReasoningEncoding = z.infer<typeof reasoningEncodingSchema>;

export const reasoningConfigSchema = z
  .object({
    supportedLevels: z.array(reasoningLevelSchema).min(1).max(7).optional(),
    defaultLevel: reasoningLevelSchema.optional(),
    encoding: reasoningEncodingSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.supportedLevels === undefined &&
      value.defaultLevel === undefined &&
      value.encoding === undefined
    ) {
      context.addIssue({ code: "custom", message: "reasoningConfig cannot be empty." });
    }
    if (
      value.supportedLevels &&
      new Set(value.supportedLevels).size !== value.supportedLevels.length
    ) {
      context.addIssue({
        code: "custom",
        message: "reasoningConfig.supportedLevels must be unique.",
        path: ["supportedLevels"],
      });
    }
    if (
      value.defaultLevel &&
      value.supportedLevels &&
      !value.supportedLevels.includes(value.defaultLevel)
    ) {
      context.addIssue({
        code: "custom",
        message: "reasoningConfig.defaultLevel must be included in supportedLevels.",
        path: ["defaultLevel"],
      });
    }
  });
export type ReasoningConfig = z.infer<typeof reasoningConfigSchema>;

export const reasoningContractSurfaces = [
  "openaiChatCompletions",
  "openaiResponses",
  "anthropicMessages",
] as const;
export type ReasoningContractSurface = (typeof reasoningContractSurfaces)[number];

const openAiSurfaces = new Set<ReasoningContractSurface>([
  "openaiChatCompletions",
  "openaiResponses",
]);

export function orderReasoningLevels(levels: Iterable<ReasoningLevel>): ReasoningLevel[] {
  const present = new Set(levels);
  return reasoningLevels.filter((level) => present.has(level));
}

export function validateSurfaceReasoningConfig(
  value: { reasoning?: boolean; reasoningConfig?: ReasoningConfig },
  surface: ReasoningContractSurface,
  context: z.RefinementCtx,
) {
  const config = value.reasoningConfig;
  if (!config) return;
  if (value.reasoning !== true) {
    context.addIssue({
      code: "custom",
      message: "reasoningConfig requires reasoning: true.",
      path: ["reasoningConfig"],
    });
  }
  const kind = config.encoding?.kind;
  if (!kind) return;
  const isOpenAiEncoding = kind.startsWith("openai_");
  if (isOpenAiEncoding !== openAiSurfaces.has(surface)) {
    context.addIssue({
      code: "custom",
      message: `${kind} is not valid for ${surface}.`,
      path: ["reasoningConfig", "encoding", "kind"],
    });
  }
}

const allSurfacesReasoningConfigSchema = reasoningConfigSchema.superRefine((value, context) => {
  if (value.encoding !== undefined) {
    context.addIssue({
      code: "custom",
      message:
        "reasoningConfig.encoding is surface-specific; set it under openaiChatCompletions, openaiResponses, or anthropicMessages.",
      path: ["encoding"],
    });
  }
});

function validatePerSurfaceMap(
  value: Partial<Record<ReasoningContractSurface, ReasoningConfig | null | undefined>>,
  context: z.RefinementCtx,
) {
  let hasAny = false;
  for (const surface of reasoningContractSurfaces) {
    const config = value[surface];
    if (config === undefined) continue;
    hasAny = true;
    if (config === null) continue;
    const kind = config.encoding?.kind;
    if (kind !== undefined) {
      const isOpenAiEncoding = kind.startsWith("openai_");
      if (isOpenAiEncoding !== openAiSurfaces.has(surface)) {
        context.addIssue({
          code: "custom",
          message: `${kind} is not valid for ${surface}.`,
          path: [surface, "encoding", "kind"],
        });
      }
    }
  }
  if (!hasAny) {
    context.addIssue({ code: "custom", message: "reasoningConfig cannot be empty." });
  }
}

export const perSurfaceReasoningConfigSchema = z
  .object({
    openaiChatCompletions: reasoningConfigSchema.optional(),
    openaiResponses: reasoningConfigSchema.optional(),
    anthropicMessages: reasoningConfigSchema.optional(),
  })
  .strict()
  .superRefine(validatePerSurfaceMap);

export const perSurfaceReasoningConfigInputSchema = z
  .object({
    openaiChatCompletions: reasoningConfigSchema.nullable().optional(),
    openaiResponses: reasoningConfigSchema.nullable().optional(),
    anthropicMessages: reasoningConfigSchema.nullable().optional(),
  })
  .strict()
  .superRefine(validatePerSurfaceMap);

/** Stored reasoning config override: either one config for all surfaces, or per protocol surface. */
export const reasoningConfigOverrideValueSchema = z.union([
  allSurfacesReasoningConfigSchema,
  perSurfaceReasoningConfigSchema,
]);
export type ReasoningConfigOverride = z.infer<typeof reasoningConfigOverrideValueSchema>;

/** Mutation input for reasoningConfig: all surfaces, per surface (null clears a surface), or null to clear all. */
export const reasoningConfigOverrideInputSchema = z.union([
  allSurfacesReasoningConfigSchema,
  perSurfaceReasoningConfigInputSchema,
]);
export type ReasoningConfigOverrideInput = z.infer<typeof reasoningConfigOverrideInputSchema>;

export function isPerSurfaceReasoningConfig(
  value: ReasoningConfigOverride | ReasoningConfigOverrideInput,
): value is Partial<Record<ReasoningContractSurface, ReasoningConfig | null>> {
  return (
    "openaiChatCompletions" in value || "openaiResponses" in value || "anthropicMessages" in value
  );
}

/** True when a reasoningConfig input sets at least one non-null surface (or all-surfaces) config. */
export function reasoningConfigInputSetsAnyConfig(
  input: ReasoningConfigOverrideInput | null | undefined,
): boolean {
  if (!input) return false;
  if (!isPerSurfaceReasoningConfig(input)) return true;
  return reasoningContractSurfaces.some((surface) => {
    const entry = input[surface];
    return entry !== undefined && entry !== null;
  });
}

/** Validate reasoningConfig against reasoning flag when reasoning is explicitly provided on input. */
export function validateSetCapabilitiesReasoning(
  input: {
    reasoning?: boolean | null;
    reasoningConfig?: ReasoningConfigOverrideInput | null;
  },
  context: z.RefinementCtx,
) {
  if (
    reasoningConfigInputSetsAnyConfig(input.reasoningConfig) &&
    input.reasoning !== undefined &&
    input.reasoning !== true
  ) {
    context.addIssue({
      code: "custom",
      message: "reasoningConfig requires reasoning: true.",
      path: ["reasoningConfig"],
    });
  }
}

export function parseReasoningConfigOverride(value: unknown): ReasoningConfigOverride | null {
  if (value === null || value === undefined) return null;
  const parsed = reasoningConfigOverrideValueSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function reasoningConfigForSurface(
  override: ReasoningConfigOverride | null | undefined,
  surface: ReasoningContractSurface,
): ReasoningConfig | undefined {
  if (!override) return undefined;
  return isPerSurfaceReasoningConfig(override) ? override[surface] : override;
}

/** Merge a field-level reasoning override onto a base/detected config for one surface. */
export function mergeReasoningConfigFields(
  base: ReasoningConfig | undefined,
  override: ReasoningConfig | undefined,
): ReasoningConfig | undefined {
  if (!override) return base;
  if (!base) return override;
  const rawSupportedLevels = override.supportedLevels ?? base.supportedLevels;
  const encoding = override.encoding ?? base.encoding;
  const defaultLevel =
    override.defaultLevel !== undefined
      ? override.defaultLevel
      : base.defaultLevel !== undefined &&
          (!rawSupportedLevels || rawSupportedLevels.includes(base.defaultLevel))
        ? base.defaultLevel
        : undefined;
  // Never emit a schema-invalid config where an explicit override defaultLevel falls outside
  // inherited base supportedLevels.
  const supportedLevels =
    override.supportedLevels === undefined &&
    defaultLevel !== undefined &&
    rawSupportedLevels !== undefined &&
    !rawSupportedLevels.includes(defaultLevel)
      ? undefined
      : rawSupportedLevels;
  return {
    ...(supportedLevels !== undefined ? { supportedLevels } : {}),
    ...(defaultLevel !== undefined ? { defaultLevel } : {}),
    ...(encoding !== undefined ? { encoding } : {}),
  };
}

/** Effective reasoningConfig for one surface: override fields layered over node-declared config. */
export function resolveEffectiveReasoningConfig({
  override,
  detected,
  surface,
}: {
  override?: ReasoningConfigOverride | null;
  detected?: ReasoningConfigOverride | null;
  surface: ReasoningContractSurface;
}): ReasoningConfig | undefined {
  return mergeReasoningConfigFields(
    reasoningConfigForSurface(detected, surface),
    reasoningConfigForSurface(override, surface),
  );
}

/** Effective reasoningConfig across all surfaces (for views): override layered over node-declared. */
export function effectiveReasoningConfigOverride({
  override,
  detected,
}: {
  override?: ReasoningConfigOverride | null;
  detected?: ReasoningConfigOverride | null;
}): ReasoningConfigOverride | null {
  if (!override) return detected ?? null;
  if (!detected) return override;
  const merged: Partial<Record<ReasoningContractSurface, ReasoningConfig>> = {};
  for (const surface of reasoningContractSurfaces) {
    const effective = resolveEffectiveReasoningConfig({ override, detected, surface });
    if (effective) merged[surface] = effective;
  }
  if (!isPerSurfaceReasoningConfig(override)) {
    const entries = Object.values(merged);
    if (
      entries.length === reasoningContractSurfaces.length &&
      entries.every((entry) => JSON.stringify(entry) === JSON.stringify(override))
    ) {
      return override;
    }
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

/** Apply an admin reasoningConfig patch onto an existing stored override. */
export function mergeReasoningConfigOverride(
  existing: ReasoningConfigOverride | null | undefined,
  input: ReasoningConfigOverrideInput | null,
): ReasoningConfigOverride | null {
  if (input === null) return null;
  if (!isPerSurfaceReasoningConfig(input)) return input;
  const base: Partial<Record<ReasoningContractSurface, ReasoningConfig>> = {};
  if (existing) {
    for (const surface of reasoningContractSurfaces) {
      const cfg = reasoningConfigForSurface(existing, surface);
      if (cfg) base[surface] = cfg;
    }
  }
  for (const surface of reasoningContractSurfaces) {
    const next = input[surface];
    if (next === null) delete base[surface];
    else if (next !== undefined) base[surface] = next;
  }
  return Object.keys(base).length > 0 ? base : null;
}

/** True when node-declared reasoningConfig already covers every surface being set by input. */
export function hasDetectedReasoningForInput(
  detected: ReasoningConfigOverride | null | undefined,
  input: ReasoningConfigOverrideInput | null | undefined,
): boolean {
  if (!detected || !input) return false;
  if (!isPerSurfaceReasoningConfig(input)) {
    return reasoningContractSurfaces.every(
      (surface) => reasoningConfigForSurface(detected, surface) !== undefined,
    );
  }
  const setSurfaces = reasoningContractSurfaces.filter((surface) => {
    const entry = input[surface];
    return entry !== undefined && entry !== null;
  });
  return (
    setSurfaces.length > 0 &&
    setSurfaces.every((surface) => reasoningConfigForSurface(detected, surface) !== undefined)
  );
}

export type ChatTestReasoningSurface =
  | "OPENAI_CHAT_COMPLETIONS"
  | "OPENAI_RESPONSES"
  | "ANTHROPIC_MESSAGES";

const defaultBudgets: Record<Exclude<ReasoningLevel, "none">, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
  max: 65536,
};

const budgetLevels = reasoningLevels.filter(
  (level): level is Exclude<ReasoningLevel, "none"> => level !== "none",
);

export function anthropicBudgetToReasoningLevel(
  budget: number,
  config?: ReasoningConfig,
): ReasoningLevel | undefined {
  const custom =
    config?.encoding?.kind === "anthropic_thinking" ? config.encoding.budgetByLevel : undefined;
  const supported = config?.supportedLevels;
  const orderedLevels: Array<Exclude<ReasoningLevel, "none">> = supported
    ? [
        ...budgetLevels.filter((level) => supported.includes(level)),
        ...budgetLevels.filter((level) => !supported.includes(level)),
      ]
    : [...budgetLevels];
  // Check explicit custom budgets first so an explicit mapping always wins over defaults.
  if (custom) {
    for (const level of orderedLevels) {
      if (custom[level] === budget) return level;
    }
  }
  // Fall back to default budgets only for levels not overridden in custom budgetByLevel.
  for (const level of orderedLevels) {
    if (custom?.[level] !== undefined) continue;
    if (defaultBudgets[level] === budget) return level;
  }
  return undefined;
}

function defaultKind(surface: ChatTestReasoningSurface): ReasoningEncoding["kind"] {
  if (surface === "OPENAI_CHAT_COMPLETIONS") return "openai_reasoning_effort";
  if (surface === "OPENAI_RESPONSES") return "openai_reasoning_object";
  return "anthropic_thinking";
}

function assertEncodingSurface(surface: ChatTestReasoningSurface, kind: ReasoningEncoding["kind"]) {
  const openAiSurface = surface !== "ANTHROPIC_MESSAGES";
  if (kind.startsWith("openai_") !== openAiSurface) {
    throw new Error(`Reasoning encoding ${kind} is incompatible with ${surface}.`);
  }
}

export function encodeReasoning({
  surface,
  selection,
  config,
}: {
  surface: ChatTestReasoningSurface;
  selection: ChatTestReasoningSelection;
  config?: ReasoningConfig;
}): Record<string, unknown> {
  if (selection === "unset") return {};
  const encoding = config?.encoding;
  const kind = encoding?.kind ?? defaultKind(surface);
  assertEncodingSurface(surface, kind);
  if (kind === "openai_reasoning_effort") return { reasoning_effort: selection };
  if (kind === "openai_reasoning_object") return { reasoning: { effort: selection } };
  if (kind === "openai_output_config_effort") return { output_config: { effort: selection } };
  if (kind === "openai_top_level_effort") return { effort: selection };
  if (kind === "anthropic_output_config_effort") {
    return { output_config: { effort: selection } };
  }
  if (kind === "anthropic_adaptive_thinking") {
    return selection === "none"
      ? { thinking: { type: "disabled" } }
      : { thinking: { type: "adaptive" }, output_config: { effort: selection } };
  }
  if (selection === "none") return { thinking: { type: "disabled" }, max_tokens: 1024 };
  const budget =
    (encoding?.kind === "anthropic_thinking" ? encoding.budgetByLevel?.[selection] : undefined) ??
    defaultBudgets[selection];
  return {
    thinking: { type: "enabled", budget_tokens: budget },
    max_tokens: budget + 1024,
  };
}

export type ReasoningSelectorState =
  | { hidden: true }
  | {
      hidden: false;
      options: readonly ChatTestReasoningSelection[];
      levelsUnknown: boolean;
      defaultLevel?: ReasoningLevel;
    };

export function reasoningSelectorState({
  surface,
  routingMode,
  reasoning,
}: {
  surface: ChatTestReasoningSurface;
  routingMode: string;
  /**
   * `config` is the inventory shape. The flattened fields are the public
   * visible-model payload shape consumed by Chat Test.
   */
  reasoning: {
    supported?: boolean;
    config?: ReasoningConfig;
    supportedLevels?: readonly ReasoningLevel[];
    defaultLevel?: ReasoningLevel;
  };
}): ReasoningSelectorState {
  if (
    surface === "OPENAI_CHAT_COMPLETIONS" ||
    surface === "OPENAI_RESPONSES" ||
    surface === "ANTHROPIC_MESSAGES"
  ) {
    if (routingMode === "REQUIRE_ADAPTED" || reasoning.supported !== true) return { hidden: true };
    const levels = reasoning.config?.supportedLevels ?? reasoning.supportedLevels;
    const defaultLevel = reasoning.config?.defaultLevel ?? reasoning.defaultLevel;
    return {
      hidden: false,
      options: ["unset", ...(levels ?? reasoningLevels)],
      levelsUnknown: levels === undefined,
      ...(defaultLevel ? { defaultLevel } : {}),
    };
  }
  return { hidden: true };
}
