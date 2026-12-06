import { useForm } from "@tanstack/react-form";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  isPerSurfaceReasoningConfig,
  orderReasoningLevels,
  type ReasoningConfig,
  type ReasoningConfigOverride,
  type ReasoningConfigOverrideInput,
  type ReasoningContractSurface,
  type ReasoningEncoding,
  type ReasoningLevel,
  reasoningContractSurfaces,
  reasoningLevels,
} from "@ws-model-proxy/api/lib/reasoning-contract";
import { MODEL_CAPABILITIES, type ModelCapabilityWire } from "@ws-model-proxy/api/lib/runtime-spec";
import type { AppRouterClient } from "@ws-model-proxy/api/routers/index";
import { Button } from "@ws-model-proxy/ui/components/button";
import { Checkbox } from "@ws-model-proxy/ui/components/checkbox";
import { Label } from "@ws-model-proxy/ui/components/label";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@ws-model-proxy/ui/components/sheet";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import type { TFunction } from "i18next";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import z from "zod";

import { NativeSelect } from "@/components/native-select";
import { CapabilityChecks } from "@/components/runtimes/runtime-spec-fields";
import { SegmentedControl } from "@/components/segmented-control";
import { StatusPill } from "@/components/status-pill";
import { refusalText } from "@/lib/refusal-text";
import { orpc } from "@/utils/orpc";

type ServedModel = Awaited<ReturnType<AppRouterClient["runtimes"]["get"]>>["servedModels"][number];
type Capability = ServedModel["capabilities"][number];

const toWire = (capability: Capability) => capability.toLowerCase() as ModelCapabilityWire;
const fromWire = (capability: ModelCapabilityWire) => capability.toUpperCase() as Capability;

const DECLARATIONS = ["unknown", "yes", "no"] as const;
type Declaration = (typeof DECLARATIONS)[number];
const toDeclaration = (value: boolean | null): Declaration =>
  value === null ? "unknown" : value ? "yes" : "no";
const fromDeclaration = (value: Declaration): boolean | null =>
  value === "unknown" ? null : value === "yes";

const REASONING_SCOPES = ["all", "per_surface"] as const;
type ReasoningScope = (typeof REASONING_SCOPES)[number];

type SurfaceDraft = {
  supportedLevels: ReasoningLevel[];
  defaultLevel: ReasoningLevel | "";
  encodingKind: ReasoningEncoding["kind"] | "";
  budgetByLevel?: Partial<Record<ReasoningLevel, number>>;
};

const OPENAI_ENCODINGS = [
  "openai_reasoning_effort",
  "openai_reasoning_object",
  "openai_output_config_effort",
  "openai_top_level_effort",
] as const;

const ANTHROPIC_ENCODINGS = [
  "anthropic_thinking",
  "anthropic_adaptive_thinking",
  "anthropic_output_config_effort",
] as const;

function encodingsForSurface(
  surface: ReasoningContractSurface,
): readonly ReasoningEncoding["kind"][] {
  return surface === "anthropicMessages" ? ANTHROPIC_ENCODINGS : OPENAI_ENCODINGS;
}

const emptySurfaceDraft = (): SurfaceDraft => ({
  supportedLevels: [],
  defaultLevel: "",
  encodingKind: "",
});

function draftFromConfig(config: ReasoningConfig | undefined): SurfaceDraft {
  if (!config) return emptySurfaceDraft();
  return {
    supportedLevels: config.supportedLevels ? orderReasoningLevels(config.supportedLevels) : [],
    defaultLevel: config.defaultLevel ?? "",
    encodingKind: config.encoding?.kind ?? "",
    ...(config.encoding?.kind === "anthropic_thinking" && config.encoding.budgetByLevel
      ? { budgetByLevel: config.encoding.budgetByLevel }
      : {}),
  };
}

function pruneBudgetByLevel(
  budgetByLevel: Partial<Record<ReasoningLevel, number>> | undefined,
  allowedLevels: readonly ReasoningLevel[],
): Partial<Record<ReasoningLevel, number>> | undefined {
  if (!budgetByLevel) return undefined;
  const entries = (Object.entries(budgetByLevel) as [ReasoningLevel, number | undefined][]).filter(
    ([level, budget]) =>
      budget !== undefined && (allowedLevels.length === 0 || allowedLevels.includes(level)),
  );
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries) as Partial<Record<ReasoningLevel, number>>;
}

function isSurfaceDraftEmpty(draft: SurfaceDraft): boolean {
  return (
    draft.supportedLevels.length === 0 && draft.defaultLevel === "" && draft.encodingKind === ""
  );
}

function seedAllDraftFromSurfaces(
  surfaces: Record<ReasoningContractSurface, SurfaceDraft>,
): SurfaceDraft {
  const populated = reasoningContractSurfaces
    .map((surface) => surfaces[surface])
    .filter((draft) => draft.supportedLevels.length > 0 || draft.defaultLevel !== "");
  if (populated.length === 0) return emptySurfaceDraft();
  const first = populated[0];
  if (!first) return emptySurfaceDraft();
  const levels = orderReasoningLevels(populated.flatMap((draft) => draft.supportedLevels));
  const defaults = new Set(
    populated.map((draft) => draft.defaultLevel).filter((level) => level !== ""),
  );
  const sharedDefault = defaults.size === 1 ? ([...defaults][0] ?? "") : first.defaultLevel;
  const defaultLevel =
    sharedDefault && (levels.length === 0 || levels.includes(sharedDefault)) ? sharedDefault : "";
  return {
    supportedLevels: levels,
    defaultLevel,
    encodingKind: "",
  };
}

function configFromDraft(draft: SurfaceDraft, allowEncoding: boolean): ReasoningConfig | undefined {
  const supportedLevels =
    draft.supportedLevels.length > 0 ? orderReasoningLevels(draft.supportedLevels) : undefined;
  const defaultLevel =
    draft.defaultLevel && (!supportedLevels || supportedLevels.includes(draft.defaultLevel))
      ? draft.defaultLevel
      : undefined;
  const prunedBudget = supportedLevels
    ? pruneBudgetByLevel(draft.budgetByLevel, supportedLevels)
    : draft.budgetByLevel;
  const encoding: ReasoningEncoding | undefined =
    allowEncoding && draft.encodingKind
      ? draft.encodingKind === "anthropic_thinking" && prunedBudget
        ? { kind: "anthropic_thinking", budgetByLevel: prunedBudget }
        : ({ kind: draft.encodingKind } as ReasoningEncoding)
      : undefined;
  if (!supportedLevels && !defaultLevel && !encoding) return undefined;
  return {
    ...(supportedLevels ? { supportedLevels } : {}),
    ...(defaultLevel ? { defaultLevel } : {}),
    ...(encoding ? { encoding } : {}),
  };
}

function initialReasoningFormState(config: ReasoningConfigOverride | null): {
  reasoningScope: ReasoningScope;
  allReasoning: SurfaceDraft;
  surfaceReasoning: Record<ReasoningContractSurface, SurfaceDraft>;
} {
  if (!config) {
    return {
      reasoningScope: "all",
      allReasoning: emptySurfaceDraft(),
      surfaceReasoning: {
        openaiChatCompletions: emptySurfaceDraft(),
        openaiResponses: emptySurfaceDraft(),
        anthropicMessages: emptySurfaceDraft(),
      },
    };
  }
  if (isPerSurfaceReasoningConfig(config)) {
    return {
      reasoningScope: "per_surface",
      allReasoning: emptySurfaceDraft(),
      surfaceReasoning: {
        openaiChatCompletions: draftFromConfig(config.openaiChatCompletions ?? undefined),
        openaiResponses: draftFromConfig(config.openaiResponses ?? undefined),
        anthropicMessages: draftFromConfig(config.anthropicMessages ?? undefined),
      },
    };
  }
  const shared = draftFromConfig(config);
  return {
    reasoningScope: "all",
    allReasoning: shared,
    surfaceReasoning: {
      openaiChatCompletions: { ...shared, encodingKind: "" },
      openaiResponses: { ...shared, encodingKind: "" },
      anthropicMessages: { ...shared, encodingKind: "" },
    },
  };
}

function formatSurfaceSummary(
  config: ReasoningConfig,
  t: TFunction<readonly ["dashboard"]>,
): string | null {
  const levelLabel = (level: ReasoningLevel) =>
    t(`dashboard:runtime.capabilities.reasoningConfig.levels.${level}`);
  if (config.supportedLevels?.length) {
    const levels = orderReasoningLevels(config.supportedLevels).map(levelLabel).join(", ");
    return config.defaultLevel ? `${levels} (${levelLabel(config.defaultLevel)})` : levels;
  }
  if (config.defaultLevel) {
    return t("dashboard:runtime.capabilities.reasoningConfig.defaultOnly", {
      level: levelLabel(config.defaultLevel),
    });
  }
  if (config.encoding) {
    return t(`dashboard:runtime.capabilities.reasoningConfig.encodings.${config.encoding.kind}`);
  }
  return null;
}

function reasoningConfigSummary(
  config: ReasoningConfigOverride | null,
  t: TFunction<readonly ["dashboard"]>,
): string | null {
  if (!config) return null;
  if (!isPerSurfaceReasoningConfig(config)) {
    return formatSurfaceSummary(config, t);
  }
  const parts: string[] = [];
  for (const surface of reasoningContractSurfaces) {
    const entry = config[surface];
    if (!entry) continue;
    const summary = formatSurfaceSummary(entry, t);
    if (!summary) continue;
    const label = t(`dashboard:runtime.capabilities.reasoningConfig.shortSurfaces.${surface}`);
    parts.push(`${label}: ${summary}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** The same capabilities, in any order. */
function sameCapabilities(a: readonly Capability[], b: readonly Capability[]): boolean {
  const other = new Set(b);
  return a.length === b.length && a.every((capability) => other.has(capability));
}

/**
 * A served model's capabilities: what the node detected, or the owner's override. People set
 * the override here; "Use detected" returns to what the node reports. Whether the model takes
 * tool calls and reasoning (and its reasoning levels) is the owner's declaration.
 */
export function ServedModelCapabilities({ model }: { model: ServedModel }) {
  const { t } = useTranslation(["dashboard"]);
  const [open, setOpen] = useState(false);
  const levelsSummary = reasoningConfigSummary(model.reasoningConfig, t);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="text-sm text-muted-foreground">
        {t("dashboard:runtime.capabilities.title")}
      </span>
      {model.capabilities.length === 0 ? (
        <span className="text-sm text-muted-foreground">
          {t("dashboard:runtime.capabilities.none")}
        </span>
      ) : (
        model.capabilities.map((capability) => (
          <StatusPill key={capability} tone="muted">
            {t(`dashboard:runtime.capabilities.values.${toWire(capability)}`)}
          </StatusPill>
        ))
      )}
      <StatusPill tone={model.capabilitiesOverridden ? "info" : "muted"}>
        {model.capabilitiesOverridden
          ? t("dashboard:runtime.capabilities.overridden")
          : t("dashboard:runtime.capabilities.detected")}
      </StatusPill>
      {model.tools === null ? null : (
        <StatusPill tone="muted">
          {model.tools
            ? t("dashboard:runtime.capabilities.tools.yes")
            : t("dashboard:runtime.capabilities.tools.no")}
        </StatusPill>
      )}
      {model.reasoning === null ? null : (
        <StatusPill tone="muted">
          {model.reasoning
            ? t("dashboard:runtime.capabilities.reasoning.yes")
            : t("dashboard:runtime.capabilities.reasoning.no")}
        </StatusPill>
      )}
      {levelsSummary ? (
        <StatusPill tone={model.reasoningConfigOverridden ? "info" : "muted"}>
          {t("dashboard:runtime.capabilities.reasoningConfig.summary", { summary: levelsSummary })}
        </StatusPill>
      ) : null}
      <Button type="button" variant="ghost" size="touch" onClick={() => setOpen(true)}>
        {t("dashboard:runtime.capabilities.change")}
      </Button>
      {open ? <CapabilityForm model={model} onDone={() => setOpen(false)} /> : null}
    </div>
  );
}

const surfaceDraftSchema = z.object({
  supportedLevels: z.array(z.enum(reasoningLevels)),
  defaultLevel: z.union([z.literal(""), z.enum(reasoningLevels)]),
  encodingKind: z.union([
    z.literal(""),
    z.enum([...OPENAI_ENCODINGS, ...ANTHROPIC_ENCODINGS] as const),
  ]),
  budgetByLevel: z.partialRecord(z.enum(reasoningLevels), z.number().int()).optional(),
});

const schema = z.object({
  capabilities: z.array(z.enum(MODEL_CAPABILITIES)),
  tools: z.enum(DECLARATIONS),
  reasoning: z.enum(DECLARATIONS),
  reasoningScope: z.enum(REASONING_SCOPES),
  allReasoning: surfaceDraftSchema,
  surfaceReasoning: z.object({
    openaiChatCompletions: surfaceDraftSchema,
    openaiResponses: surfaceDraftSchema,
    anthropicMessages: surfaceDraftSchema,
  }),
});

/** Single-surface (or all-surfaces) reasoning level checkboxes, default picker, and optional encoding. */
function ReasoningConfigEditor({
  idBase,
  draft,
  surface,
  onChange,
}: {
  idBase: string;
  draft: SurfaceDraft;
  surface?: ReasoningContractSurface;
  onChange: (next: SurfaceDraft) => void;
}) {
  const { t } = useTranslation(["dashboard"]);
  const defaultSelectId = `${idBase}-default`;
  const encodingSelectId = `${idBase}-encoding`;
  const defaultOptions = draft.supportedLevels.length > 0 ? draft.supportedLevels : reasoningLevels;
  const encodings = surface ? encodingsForSurface(surface) : null;
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-3">
      {surface ? (
        <span className="text-sm font-medium">
          {t(`dashboard:runtime.capabilities.reasoningConfig.surfaces.${surface}`)}
        </span>
      ) : null}
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">
          {t("dashboard:runtime.capabilities.reasoningConfig.supportedLevels")}
        </span>
        <div className="grid min-w-0 grid-cols-2 gap-x-3 sm:grid-cols-4">
          {reasoningLevels.map((level) => {
            const id = `${idBase}-level-${level}`;
            const checked = draft.supportedLevels.includes(level);
            return (
              <div key={level} className="flex min-h-11 min-w-0 items-center gap-2">
                <Checkbox
                  id={id}
                  checked={checked}
                  onCheckedChange={(next) => {
                    const nextLevels =
                      next === true
                        ? orderReasoningLevels([...draft.supportedLevels, level])
                        : draft.supportedLevels.filter((item) => item !== level);
                    const nextDefault =
                      draft.defaultLevel &&
                      (next !== true && level === draft.defaultLevel
                        ? true
                        : nextLevels.length > 0 && !nextLevels.includes(draft.defaultLevel))
                        ? ""
                        : draft.defaultLevel;
                    const nextBudget =
                      next !== true && draft.budgetByLevel
                        ? pruneBudgetByLevel(
                            Object.fromEntries(
                              Object.entries(draft.budgetByLevel).filter(([key]) => key !== level),
                            ) as Partial<Record<ReasoningLevel, number>>,
                            nextLevels,
                          )
                        : nextLevels.length > 0
                          ? pruneBudgetByLevel(draft.budgetByLevel, nextLevels)
                          : draft.budgetByLevel;
                    const { budgetByLevel: _dropped, ...draftRest } = draft;
                    onChange({
                      ...draftRest,
                      supportedLevels: nextLevels,
                      defaultLevel: nextDefault,
                      ...(nextBudget ? { budgetByLevel: nextBudget } : {}),
                    });
                  }}
                />
                <Label htmlFor={id} className="min-w-0 break-words">
                  {t(`dashboard:runtime.capabilities.reasoningConfig.levels.${level}`)}
                </Label>
              </div>
            );
          })}
        </div>
      </div>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={defaultSelectId} className="text-xs font-medium text-muted-foreground">
            {t("dashboard:runtime.capabilities.reasoningConfig.defaultLevel")}
          </Label>
          <NativeSelect
            id={defaultSelectId}
            value={draft.defaultLevel}
            onChange={(event) =>
              onChange({
                ...draft,
                defaultLevel: event.target.value as ReasoningLevel | "",
              })
            }
          >
            <option value="">
              {t("dashboard:runtime.capabilities.reasoningConfig.defaultNone")}
            </option>
            {defaultOptions.map((level) => (
              <option key={level} value={level}>
                {t(`dashboard:runtime.capabilities.reasoningConfig.levels.${level}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
        {encodings ? (
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor={encodingSelectId} className="text-xs font-medium text-muted-foreground">
              {t("dashboard:runtime.capabilities.reasoningConfig.encoding")}
            </Label>
            <NativeSelect
              id={encodingSelectId}
              value={draft.encodingKind}
              onChange={(event) =>
                onChange({
                  ...draft,
                  encodingKind: event.target.value as ReasoningEncoding["kind"] | "",
                })
              }
            >
              <option value="">
                {t("dashboard:runtime.capabilities.reasoningConfig.encodingAuto")}
              </option>
              {encodings.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`dashboard:runtime.capabilities.reasoningConfig.encodings.${kind}`)}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The "Capabilities" side sheet, mounted only while open; its actions stay pinned at the bottom. */
function CapabilityForm({ model, onDone }: { model: ServedModel; onDone: () => void }) {
  const { t } = useTranslation(["dashboard", "common"]);
  const formId = useId();
  const queryClient = useQueryClient();
  const set = useMutation({
    ...orpc.runtimes.models.setCapabilities.mutationOptions(),
    meta: { skipGlobalErrorToast: true },
  });
  const save = async (
    input: Pick<
      Parameters<typeof set.mutateAsync>[0],
      "capabilities" | "tools" | "reasoning" | "reasoningConfig"
    >,
  ) => {
    try {
      await set.mutateAsync({ runtimeModelId: model.id, ...input });
      await queryClient.invalidateQueries({ queryKey: orpc.runtimes.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.models.key() });
      toast.success(t("dashboard:runtime.capabilities.saved"));
      onDone();
    } catch (error) {
      toast.error(refusalText(error));
    }
  };
  const [baseline] = useState(() => {
    const initialReasoning = initialReasoningFormState(model.reasoningConfig);
    return {
      initialReasoning,
      initialAllSnapshot: JSON.stringify(initialReasoning.allReasoning),
      initialSurfaceSnapshots: {
        openaiChatCompletions: JSON.stringify(
          initialReasoning.surfaceReasoning.openaiChatCompletions,
        ),
        openaiResponses: JSON.stringify(initialReasoning.surfaceReasoning.openaiResponses),
        anthropicMessages: JSON.stringify(initialReasoning.surfaceReasoning.anthropicMessages),
      } satisfies Record<ReasoningContractSurface, string>,
      declaredSurfaces: new Set<ReasoningContractSurface>(
        model.declaredReasoningConfig
          ? isPerSurfaceReasoningConfig(model.declaredReasoningConfig)
            ? reasoningContractSurfaces.filter(
                (surface) =>
                  model.declaredReasoningConfig &&
                  isPerSurfaceReasoningConfig(model.declaredReasoningConfig) &&
                  model.declaredReasoningConfig[surface] !== undefined,
              )
            : [...reasoningContractSurfaces]
          : [],
      ),
    };
  });
  const { initialReasoning, initialAllSnapshot, initialSurfaceSnapshots, declaredSurfaces } =
    baseline;

  type FormValues = z.infer<typeof schema>;
  const buildSubmitPayload = (
    value: FormValues,
    overrides?: {
      capabilities?: null;
      reasoningConfig?: null;
    },
  ): Pick<
    Parameters<typeof set.mutateAsync>[0],
    "capabilities" | "tools" | "reasoning" | "reasoningConfig"
  > => {
    const capabilities = value.capabilities.map(fromWire);
    // Declaring tools alone must not turn the detected capabilities into an override.
    const capabilitiesChanged =
      model.capabilitiesOverridden || !sameCapabilities(capabilities, model.capabilities);
    const nextTools = fromDeclaration(value.tools);
    const nextReasoning = fromDeclaration(value.reasoning);
    let reasoningConfig: ReasoningConfigOverrideInput | null | undefined =
      overrides && "reasoningConfig" in overrides ? overrides.reasoningConfig : undefined;

    if (reasoningConfig === undefined && nextReasoning === true) {
      if (value.reasoningScope === "all") {
        const allChanged =
          initialReasoning.reasoningScope !== "all" ||
          JSON.stringify(value.allReasoning) !== initialAllSnapshot;
        if (allChanged) {
          const allConfig = configFromDraft(value.allReasoning, false);
          if (allConfig) reasoningConfig = allConfig;
          // Only treat an empty "all" draft as clearing an override when the form started in
          // "all" scope; switching from "per_surface" to "all" without choosing levels must not
          // silently wipe existing per-surface overrides (use "Clear override" instead).
          else if (initialReasoning.reasoningScope === "all" && model.reasoningConfigOverridden)
            reasoningConfig = null;
        }
      } else {
        // Per-surface mode: send ONLY surfaces the user actually changed so untouched
        // node-declared surfaces stay node-controlled instead of turning into overrides.
        const perSurface: Partial<Record<ReasoningContractSurface, ReasoningConfig | null>> = {};
        let anyEntry = false;
        for (const surface of reasoningContractSurfaces) {
          const surfaceChanged =
            JSON.stringify(value.surfaceReasoning[surface]) !== initialSurfaceSnapshots[surface];
          if (!surfaceChanged) continue;
          const built = configFromDraft(value.surfaceReasoning[surface], true);
          if (built) {
            perSurface[surface] = built;
            anyEntry = true;
          } else if (declaredSurfaces.has(surface)) {
            perSurface[surface] = null;
            anyEntry = true;
          }
        }
        if (anyEntry) reasoningConfig = perSurface;
      }
    }

    const toolsChanged = nextTools !== model.tools;
    const reasoningChanged = nextReasoning !== model.reasoning;
    const needsCapabilities = overrides?.capabilities === null || capabilitiesChanged;
    const payload: Pick<
      Parameters<typeof set.mutateAsync>[0],
      "capabilities" | "tools" | "reasoning" | "reasoningConfig"
    > = {
      ...(needsCapabilities
        ? { capabilities: overrides?.capabilities === null ? null : capabilities }
        : {}),
      ...(toolsChanged ? { tools: nextTools } : {}),
      ...(reasoningChanged ? { reasoning: nextReasoning } : {}),
      ...(reasoningConfig !== undefined ? { reasoningConfig } : {}),
    };
    // Ensure a no-op save still sends the current tools/reasoning declaration (matches prior behavior).
    if (
      payload.capabilities === undefined &&
      payload.tools === undefined &&
      payload.reasoning === undefined &&
      payload.reasoningConfig === undefined
    ) {
      payload.tools = nextTools;
      payload.reasoning = nextReasoning;
    }
    return payload;
  };

  const form = useForm({
    defaultValues: {
      capabilities: model.capabilities.map(toWire),
      tools: toDeclaration(model.tools),
      reasoning: toDeclaration(model.reasoning),
      reasoningScope: initialReasoning.reasoningScope,
      allReasoning: initialReasoning.allReasoning,
      surfaceReasoning: initialReasoning.surfaceReasoning,
    },
    validators: { onSubmit: schema },
    onSubmit: ({ value }) => save(buildSubmitPayload(value)),
  });
  const declarationItems = DECLARATIONS.map((value) => ({
    value,
    label: t(`dashboard:runtime.capabilities.declaration.${value}`),
  }));
  const scopeItems = REASONING_SCOPES.map((value) => ({
    value,
    label: t(`dashboard:runtime.capabilities.reasoningConfig.scope.${value}`),
  }));
  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !set.isPending) onDone();
      }}
    >
      <SheetContent size="wide" className="overflow-x-hidden pt-(--safe-area-top)">
        <SheetHeader>
          <SheetTitle className="text-base font-semibold">
            {t("dashboard:runtime.capabilities.dialogTitle", { model: model.upstreamModelId })}
          </SheetTitle>
          <SheetDescription className="text-sm">
            {t("dashboard:runtime.capabilities.dialogHint")}
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          <form
            id={formId}
            className="flex min-w-0 flex-col gap-4 pb-4"
            onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void form.handleSubmit();
            }}
          >
            <p className="text-sm text-muted-foreground">
              {t("dashboard:runtime.capabilities.detectedList", {
                list:
                  model.detectedCapabilities
                    .map((capability) =>
                      t(`dashboard:runtime.capabilities.values.${toWire(capability)}`),
                    )
                    .join(", ") || t("dashboard:runtime.capabilities.none"),
              })}
            </p>
            <form.Field name="capabilities">
              {(field) => (
                <CapabilityChecks
                  idBase={`capability-${model.id}`}
                  value={field.state.value}
                  onChange={field.handleChange}
                />
              )}
            </form.Field>
            {(["tools", "reasoning"] as const).map((name) => (
              <form.Field key={name} name={name}>
                {(field) => (
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="text-sm font-medium">
                      {t(`dashboard:runtime.capabilities.${name}.label`)}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {t(`dashboard:runtime.capabilities.${name}.hint`)}
                    </span>
                    <SegmentedControl
                      value={field.state.value}
                      onChange={field.handleChange}
                      items={declarationItems}
                      ariaLabel={t(`dashboard:runtime.capabilities.${name}.label`)}
                    />
                  </div>
                )}
              </form.Field>
            ))}
            <form.Subscribe
              selector={(state) => ({
                reasoning: state.values.reasoning,
                scope: state.values.reasoningScope,
              })}
            >
              {({ reasoning, scope }) =>
                reasoning === "yes" || model.reasoningConfigOverridden ? (
                  <div className="flex min-w-0 flex-col gap-3 border-t border-border pt-4">
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-sm font-medium">
                          {t("dashboard:runtime.capabilities.reasoningConfig.label")}
                        </span>
                        <span className="text-sm text-muted-foreground">
                          {t("dashboard:runtime.capabilities.reasoningConfig.hint")}
                        </span>
                      </div>
                      {model.reasoningConfigOverridden ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="touch"
                          disabled={set.isPending}
                          onClick={() =>
                            save(buildSubmitPayload(form.state.values, { reasoningConfig: null }))
                          }
                        >
                          {t("dashboard:runtime.capabilities.reasoningConfig.clearOverride")}
                        </Button>
                      ) : null}
                    </div>
                    {reasoning === "yes" ? (
                      <>
                        <form.Field name="reasoningScope">
                          {(field) => (
                            <SegmentedControl
                              value={field.state.value}
                              onChange={(nextScope) => {
                                field.handleChange(nextScope);
                                if (
                                  nextScope === "all" &&
                                  isSurfaceDraftEmpty(form.state.values.allReasoning)
                                ) {
                                  const seeded = seedAllDraftFromSurfaces(
                                    form.state.values.surfaceReasoning,
                                  );
                                  if (!isSurfaceDraftEmpty(seeded)) {
                                    form.setFieldValue("allReasoning", seeded);
                                  }
                                } else if (
                                  nextScope === "per_surface" &&
                                  !isSurfaceDraftEmpty(form.state.values.allReasoning) &&
                                  JSON.stringify(form.state.values.allReasoning) !==
                                    initialAllSnapshot &&
                                  reasoningContractSurfaces.every(
                                    (surface) =>
                                      isSurfaceDraftEmpty(
                                        form.state.values.surfaceReasoning[surface],
                                      ) ||
                                      (initialReasoning.reasoningScope === "all" &&
                                        JSON.stringify(
                                          form.state.values.surfaceReasoning[surface],
                                        ) === initialSurfaceSnapshots[surface]),
                                  )
                                ) {
                                  const shared: SurfaceDraft = {
                                    supportedLevels: [
                                      ...form.state.values.allReasoning.supportedLevels,
                                    ],
                                    defaultLevel: form.state.values.allReasoning.defaultLevel,
                                    encodingKind: "",
                                  };
                                  for (const surface of reasoningContractSurfaces) {
                                    form.setFieldValue(`surfaceReasoning.${surface}`, {
                                      ...shared,
                                      supportedLevels: [...shared.supportedLevels],
                                    });
                                  }
                                }
                              }}
                              items={scopeItems}
                              ariaLabel={t(
                                "dashboard:runtime.capabilities.reasoningConfig.scopeLabel",
                              )}
                            />
                          )}
                        </form.Field>
                        {scope === "all" ? (
                          <form.Field name="allReasoning">
                            {(field) => (
                              <ReasoningConfigEditor
                                idBase={`reasoning-all-${model.id}`}
                                draft={field.state.value}
                                onChange={field.handleChange}
                              />
                            )}
                          </form.Field>
                        ) : (
                          <div className="flex min-w-0 flex-col gap-3">
                            {reasoningContractSurfaces.map((surface) => (
                              <form.Field key={surface} name={`surfaceReasoning.${surface}`}>
                                {(field) => (
                                  <ReasoningConfigEditor
                                    idBase={`reasoning-${surface}-${model.id}`}
                                    surface={surface}
                                    draft={field.state.value}
                                    onChange={field.handleChange}
                                  />
                                )}
                              </form.Field>
                            ))}
                          </div>
                        )}
                      </>
                    ) : null}
                  </div>
                ) : null
              }
            </form.Subscribe>
          </form>
        </SheetBody>
        <SheetFooter>
          {model.capabilitiesOverridden ? (
            <Button
              type="button"
              variant="outline"
              size="touch"
              disabled={set.isPending}
              onClick={() =>
                // Keep any Tools / Reasoning / Reasoning levels edits made in this sheet.
                save(buildSubmitPayload(form.state.values, { capabilities: null }))
              }
            >
              {t("dashboard:runtime.capabilities.useDetected")}
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="touch"
              disabled={set.isPending}
              onClick={onDone}
            >
              {t("common:actions.cancel")}
            </Button>
          )}
          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(submitting) => (
              <Button
                type="submit"
                form={formId}
                size="touch"
                disabled={submitting || set.isPending}
              >
                {submitting ? t("common:actions.saving") : t("common:actions.save")}
              </Button>
            )}
          </form.Subscribe>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
