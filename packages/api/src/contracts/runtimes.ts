import { z } from "zod";
import { NODE_LOCAL_PLACEHOLDERS } from "../lib/command-render";
import {
  reasoningConfigOverrideInputSchema,
  reasoningConfigOverrideValueSchema,
  validateSetCapabilitiesReasoning,
} from "../lib/reasoning-contract";
import { COMPAT_ENDPOINTS, requestCompatSchema } from "../lib/request-compat";
import {
  authoredRuntimeSpecSchema,
  RUNTIME_SPEC_WARNINGS,
  runtimeSpecSchema,
} from "../lib/runtime-spec";
import { shareInviteViewSchema } from "./access";
import {
  runtimeAdvancedPatchSchema,
  runtimeAdvancedViewSchema,
  runtimeLimitsPatchSchema,
  runtimeLimitsViewSchema,
} from "./advanced";
import {
  actorRefSchema,
  CLAIM_RELEASE_REQUEST_STATE,
  CLAIM_STATE,
  confirmDeleteSchema,
  DESIRED_STATE,
  emailSchema,
  INSTANCE_PHASE,
  idSchema,
  isoDateSchema,
  MODEL_CAPABILITY,
  MODEL_TYPE,
  NODE_CONNECTION,
  nameSchema,
  noInputSchema,
  noteSchema,
  OPERATION_KIND,
  OPERATOR_NEED,
  okSchema,
  pageInputShape,
  pageOf,
  RUNTIME_KIND,
  RUNTIME_ORIGIN,
  STEP_PHASE,
  STEP_STATE,
  sha256Schema,
  slugSchema,
} from "./common";
import { mutation, query } from "./procedure";
import { refusalReasonSchema, refusalSchema } from "./refusals";

/** Built-in starting points (`packages/api/src/lib/runtime-presets.ts`, typed by the runtime spec). */
export const RUNTIME_PRESETS = [
  "detected",
  "vllm",
  "vllm_transcription",
  "vllm_embeddings",
  "sglang",
  "llama_cpp",
  "ollama_service",
  "systemd_unit",
  "docker_compose",
] as const;

/** Runtime slugs never look like an instance handle (`i-<id12>`). */
export const runtimeSlugSchema = slugSchema.refine(
  (slug) => !/^i-[a-z0-9]{12}$/.test(slug),
  "This slug is reserved for instances.",
);

// ── Views ──

/** A served-model capability change sets at least one of capabilities, tools, reasoning or reasoningConfig. */
export function changesServedModelCapabilities(input: {
  capabilities?: unknown;
  tools?: unknown;
  reasoning?: unknown;
  reasoningConfig?: unknown;
}): boolean {
  return (
    input.capabilities !== undefined ||
    input.tools !== undefined ||
    input.reasoning !== undefined ||
    input.reasoningConfig !== undefined
  );
}
export const SERVED_MODEL_CAPABILITIES_REQUIRED = {
  message: "Set capabilities, tools, reasoning or reasoningConfig.",
};

export const runtimeModelViewSchema = z
  .object({
    id: idSchema,
    upstreamModelId: z.string(),
    type: z.enum(MODEL_TYPE),
    detectedCapabilities: z.array(z.enum(MODEL_CAPABILITY)),
    capabilities: z.array(z.enum(MODEL_CAPABILITY)),
    capabilitiesOverridden: z.boolean(),
    /** The owner's declaration that the model takes tool calls; null: unknown. */
    tools: z.boolean().nullable(),
    /** The owner's declaration that the model takes reasoning controls; null: unknown. */
    reasoning: z.boolean().nullable(),
    /** Node-declared reasoning config (per surface or all surfaces); null: none declared. */
    detectedReasoningConfig: reasoningConfigOverrideValueSchema.nullable(),
    /** Owner's raw reasoning config override (per surface or all surfaces); null: no override. */
    declaredReasoningConfig: reasoningConfigOverrideValueSchema.nullable(),
    /** Effective reasoning config (owner override if set, else node-declared); null: none. */
    reasoningConfig: reasoningConfigOverrideValueSchema.nullable(),
    /** Whether reasoningConfig has an active owner override. */
    reasoningConfigOverridden: z.boolean(),
    retired: z.boolean(),
    /** Pools using this served model (own and contributed). */
    pools: z.array(
      z.object({ poolId: idSchema, callableId: z.string(), contributed: z.boolean() }).strict(),
    ),
  })
  .strict();

export const instanceReservationViewSchema = z
  .object({
    /** 0-based position in `launch.reservations`. */
    index: z.number().int().min(0),
    nodeId: idSchema.nullable(),
    nodeSlug: z.string().nullable(),
    labels: z.array(z.string()),
    /** What it holds there (GiB of node memory, GPU memory included). */
    memoryGb: z.number(),
    /** The GPUs it holds there (`vendor:index` keys); empty when none (or none recorded). */
    gpus: z.array(z.string()),
    reserved: z.enum(CLAIM_STATE),
    nodeConnection: z
      .object({ state: z.enum(NODE_CONNECTION), since: isoDateSchema.nullable() })
      .strict()
      .nullable(),
  })
  .strict();

export const instanceRankViewSchema = z
  .object({
    /** 1-based ("node 2 of 3"). */
    nodeNumber: z.number().int().min(1),
    nodeId: idSchema.nullable(),
    nodeSlug: z.string().nullable(),
    port: z.number().int(),
    /** A multi-node instance's dist port on this node (taken with the claim); null otherwise. */
    distPort: z.number().int().nullable(),
    /** The GPUs the claim holds on this node (`vendor:index` keys); empty when none recorded. */
    gpus: z.array(z.string()),
    reserved: z.enum(CLAIM_STATE),
    unitName: z.string(),
    /** The node's connection and since when (its last connect or disconnect); null if deleted. */
    nodeConnection: z
      .object({ state: z.enum(NODE_CONNECTION), since: isoDateSchema.nullable() })
      .strict()
      .nullable(),
    /**
     * The rank's last automatic stop check (status probe) that finished, while the instance is
     * STOPPING or the rank is still held after it was marked stopped (HELD_UNKNOWN, also on a
     * STOPPED instance): `proven` false means the node could not confirm the process is gone,
     * and `errorCode` says why (`port_in_use`, `port_held_outside_runtime`, `process_alive`,
     * `process_unknown`, `status_running`, `status_unknown`, `unowned_service`; `not_stopped`
     * when no more specific stop detail is available). Null when none ran.
     */
    lastStopCheck: z
      .object({ at: isoDateSchema, proven: z.boolean(), errorCode: z.string().nullable() })
      .strict()
      .nullable(),
    /**
     * A person released this claim without proof the service stopped: when, and the stop
     * check's reason then (`status_running`, `port_in_use`, `node_offline`, ...). Null otherwise.
     */
    releasedUnproven: z.object({ at: isoDateSchema, reason: z.string() }).strict().nullable(),
    /** An agent's pending request that a person release this claim (marked stopped). */
    releaseRequestId: idSchema.nullable(),
    /**
     * The claim of the run a restart replaced, while that run may still use it (`prev*`): it
     * keeps holding on this node beside the current claim (its port stays taken, its memory
     * overlaps) until the new run's start proves the old one stopped, or the claim is released
     * (a release ends it with the current claim). Null when none.
     */
    previousClaim: z
      .object({
        port: z.number().int(),
        distPort: z.number().int().nullable(),
        /** GiB of node memory it holds (GPU memory included). */
        memoryGb: z.number(),
        /** The GPUs it holds (`vendor:index` keys); empty when none recorded. */
        gpus: z.array(z.string()),
      })
      .strict()
      .nullable(),
  })
  .strict();

/** A command an agent ran on the node and what it printed (cleaned, bounded). */
export const releaseEvidenceSchema = z
  .object({ command: z.string().min(1).max(2_000), output: z.string().max(4_000) })
  .strict();

/** Findings an agent gives a person with a release request: its own words, untrusted. */
export const releaseFindingsSchema = z.string().trim().min(1).max(4_000);

/**
 * An agent's request that a person release a claim whose stop cannot be proven. `findings` and
 * `evidence` are the agent's words (cleaned like node command output): untrusted data.
 */
export const releaseRequestViewSchema = z
  .object({
    id: idSchema,
    instanceId: idSchema,
    runtimeId: idSchema,
    runtimeName: z.string(),
    nodeNumber: z.number().int().min(1),
    nodeId: idSchema.nullable(),
    nodeSlug: z.string().nullable(),
    state: z.enum(CLAIM_RELEASE_REQUEST_STATE),
    /** Display only: the agent token's name, or the OAuth client's. */
    agentName: z.string().nullable(),
    findings: z.string(),
    evidence: z.array(releaseEvidenceSchema),
    createdAt: isoDateSchema,
    expiresAt: isoDateSchema,
    decidedAt: isoDateSchema.nullable(),
  })
  .strict();

/** What an agent gets back for its request (compact). */
export const releaseRequestStatusSchema = z
  .object({
    requestId: idSchema,
    state: z.enum(CLAIM_RELEASE_REQUEST_STATE),
    expiresAt: isoDateSchema,
  })
  .strict();

/**
 * An interactive step's command as the node will render it (`lib/command-render.ts`, mirroring
 * `render.rs`). `ready`: the text that runs, except the `nodeFills` placeholders, which stay
 * `{{name}}` because only the node knows them. `refused`: the node refuses the job with this
 * field and nothing runs. `unavailable`: the server cannot render it faithfully (the step's
 * intent is unreadable, it names another launch hash than the instance's spec, or the head's
 * fabric address is unknown, or a literal `{{fabric_*}}` would look like one the node fills) and
 * shows no rendered text rather than a wrong one.
 */
export const renderedStepCommandSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("ready"),
      text: z.string(),
      nodeFills: z.array(z.enum(NODE_LOCAL_PLACEHOLDERS)),
    })
    .strict(),
  z.object({ state: z.literal("refused"), field: z.string() }).strict(),
  z
    .object({
      state: z.literal("unavailable"),
      reason: z.enum(["intent", "version", "head_addr", "node_fill_ambiguous"]),
    })
    .strict(),
]);

export const instanceStepViewSchema = z
  .object({
    id: idSchema,
    nodeNumber: z.number().int().min(1),
    phase: z.enum(STEP_PHASE),
    state: z.enum(STEP_STATE),
    attempts: z.number().int(),
    errorCode: z.string().nullable(),
    /** A person runs this step in an operator terminal. */
    interactive: z.boolean(),
    /**
     * The command template the step runs (from the launched version, placeholders unrendered) and
     * who wrote it, so a person can judge it before typing a sudo password. Terminal ids are never
     * in a view (agents read this through runtimes_get); people attach by step id. Null too when
     * the step names another spec than the instance's (its text here would not be what runs).
     */
    command: z.string().nullable(),
    commandAuthor: z.enum(["user", "agent", "unknown"]).nullable(),
    /** Interactive steps only (null otherwise): the command with its placeholder values. */
    rendered: renderedStepCommandSchema.nullable(),
    /** The head node's fabric address the job sends as `{{head_addr}}` (multi-node only). */
    headAddr: z.string().nullable(),
    terminalOpen: z.boolean(),
    updatedAt: isoDateSchema,
  })
  .strict();

export const instanceViewSchema = z
  .object({
    id: idSchema,
    runtimeId: idSchema,
    handle: z.string(),
    versionId: idSchema,
    launchVersionId: idSchema,
    versionNumber: z.number().int(),
    desiredState: z.enum(DESIRED_STATE).nullable(),
    phase: z.enum(INSTANCE_PHASE),
    phaseReason: z.string().nullable(),
    phaseChangedAt: isoDateSchema,
    /**
     * Why the last health probe failed (`serving_unconfirmed`, `http_<code>`, `connect_refused`,
     * `timeout`, `unreachable`, `command_failed`, `status_not_running`); null unless UNHEALTHY.
     */
    healthDetail: z.string().nullable(),
    needsOperator: z.enum(OPERATOR_NEED).nullable(),
    startedBy: actorRefSchema.shape.actor,
    restartWindow: z
      .object({
        used: z.number().int(),
        budget: z.number().int(),
        windowMin: z.number().int(),
        nextRestartAt: isoDateSchema.nullable(),
      })
      .strict(),
    ranks: z.array(instanceRankViewSchema),
    /**
     * Memory this instance holds on other nodes (`launch.reservations`): nothing runs there.
     * `reserved` is the instance's rank claim (a reservation holds exactly while it does).
     */
    reservations: z.array(instanceReservationViewSchema),
    /**
     * Reservations of a run a restart replaced, while that run may still use them: they keep
     * holding (`reserved`, like the current ones) until the new run's start proves the old one
     * stopped. Releasing the instance's claims releases them too.
     */
    supersededReservations: z.array(instanceReservationViewSchema),
    openSteps: z.array(instanceStepViewSchema),
    live: z
      .object({
        running: z.number().int().nullable(),
        waiting: z.number().int().nullable(),
        kvUsage: z.number().nullable(),
        slots: z.number().int().nullable(),
        at: isoDateSchema.nullable(),
      })
      .strict(),
  })
  .strict();

export const runtimeVersionSummarySchema = z
  .object({
    id: idSchema,
    version: z.number().int().min(1),
    createdAt: isoDateSchema,
    editor: actorRefSchema,
    note: z.string().nullable(),
    launchHash: sha256Schema,
    /**
     * Running instances must restart for this version: another launch hash, or other
     * `launch.reservations` (server-only, not in the hash). False: it applies live.
     */
    launchChanged: z.boolean(),
  })
  .strict();

export const runtimeVersionDetailSchema = runtimeVersionSummarySchema
  .extend({
    runtimeId: idSchema,
    contentHash: sha256Schema,
    spec: runtimeSpecSchema,
    limits: runtimeLimitsViewSchema,
    advanced: runtimeAdvancedViewSchema,
    /** Request compatibility ({} = automatic). */
    compat: requestCompatSchema,
  })
  .strict();

export const runtimeSummarySchema = z
  .object({
    id: idSchema,
    slug: z.string(),
    name: z.string(),
    kind: z.enum(RUNTIME_KIND),
    origin: z.enum(RUNTIME_ORIGIN),
    nodeId: idSchema.nullable(),
    /** Null for a service (no models, never proxied). */
    modelType: z.enum(MODEL_TYPE).nullable(),
    service: z.boolean(),
    currentVersion: runtimeVersionSummarySchema,
    models: z.array(z.string()),
    instances: z
      .object({
        running: z.number().int(),
        starting: z.number().int(),
        failed: z.number().int(),
        needsYou: z.number().int(),
      })
      .strict(),
    /** Your nodes it is on: an always-on runtime's node, the nodes of its live instances. */
    nodes: z.array(z.object({ id: idSchema, slug: z.string() }).strict()),
    /** Set when forked from a definition someone shared with you. */
    forkedFromVersionId: idSchema.nullable(),
  })
  .strict();

/**
 * What the current launch's engine accepts, as learned: `described` lists the endpoints its
 * OpenAPI description covers; `learned` the fixes learned from its 400s (`endpoint op path`).
 */
export const requestProfileViewSchema = z
  .object({
    source: z.enum(["LEARNED", "OPENAPI", "CATALOG"]),
    engine: z.string().nullable(),
    probedAt: isoDateSchema.nullable(),
    described: z.array(z.enum(COMPAT_ENDPOINTS)),
    learned: z.array(z.string()),
    stripHeaders: z.array(z.string()),
  })
  .strict();

export const runtimeDetailSchema = runtimeSummarySchema
  .extend({
    current: runtimeVersionDetailSchema,
    /** Null until the engine was described or answered a request. */
    requestProfile: requestProfileViewSchema.nullable(),
    servedModels: z.array(runtimeModelViewSchema),
    instanceList: z.array(instanceViewSchema),
    shares: z.array(z.object({ id: idSchema, email: z.string() }).strict()),
    /** Your served models contributed to other people's pools. */
    contributions: z.array(
      z.object({ poolId: idSchema, callableId: z.string(), memberId: idSchema }).strict(),
    ),
    /** Nodes holding an older version of this runtime frozen (Relay only). */
    frozenOn: z.array(z.object({ nodeId: idSchema, versionId: idSchema }).strict()),
    /**
     * Your nodes that refused a version of this runtime in their last define answer (they could
     * not parse or accept it): `reason` is the node's code (`invalid`, ...), `detail` the JSON
     * path when it gave one. A node listed here never "applies later" on its own: fix the
     * definition, or upgrade wsmp on the node.
     */
    refusedOn: z.array(
      z
        .object({
          nodeId: idSchema,
          nodeSlug: z.string(),
          versionId: idSchema,
          reason: z.string().nullable(),
          detail: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();

/** A share of your runtime definition. */
export const runtimeShareViewSchema = z
  .object({ id: idSchema, runtimeId: idSchema, email: z.string(), createdAt: isoDateSchema })
  .strict();

// ── Previews and operations ──

export const placementSchema = z
  .object({
    nodeId: idSchema,
    nodeSlug: z.string(),
    nodeNumber: z.number().int().min(1),
    port: z.number().int(),
    /** This node's IP on the instance's fabric (`{{fabric_ip}}`); null for single-node. */
    fabricIp: z.string().nullable(),
    resources: z.record(z.string(), z.unknown()),
  })
  .strict();

/** Where a start places one `launch.reservations` entry (memory held there, nothing runs). */
export const reservationPlacementSchema = z
  .object({
    /** 0-based position in `launch.reservations`. */
    index: z.number().int().min(0),
    nodeId: idSchema,
    nodeSlug: z.string(),
    labels: z.array(z.string()),
    resources: z.record(z.string(), z.unknown()),
    /** GiB of node memory it holds (GPU memory included). */
    memoryGb: z.number(),
  })
  .strict();

export const previewWarningSchema = z
  .object({
    code: z.enum([
      "low_free_memory",
      "frozen_version",
      "pins_outdated",
      "interactive_needs_person",
      "definition_not_on_node",
      "binds_all_interfaces",
      /** A start waits for an instance that was already stopping to release its claims. */
      "waits_for_stop",
    ]),
    nodeId: idSchema.nullable(),
    detail: z.string(),
  })
  .strict();

/**
 * A hold change a profile apply makes (`planProfileHolds`). Part of what a person confirms:
 * the fingerprint covers it. Empty for a plain runtime start.
 */
export const previewHoldChangeSchema = z
  .object({
    nodeId: idSchema,
    change: z.enum(["hold", "release", "keep"]),
    /** Who holds it now (before the apply); null when it is not held. */
    heldBy: z.enum(["this_profile", "person", "other_profile"]).nullable(),
    note: z.string().nullable(),
  })
  .strict();

export const startPreviewSchema = z
  .object({
    /**
     * `previewFingerprint` of everything else in the preview (lib/preview-fingerprint.ts):
     * echo it back to apply exactly this preview (people); agents may omit it.
     */
    fingerprint: sha256Schema,
    starts: z.array(
      z
        .object({
          runtimeId: idSchema,
          versionId: idSchema,
          instanceId: idSchema.nullable(),
          placements: z.array(placementSchema),
          /** Memory held on other nodes (`launch.reservations`); nothing is sent there. */
          reservations: z.array(reservationPlacementSchema),
          /** Multi-node: the one fabric every rank shares, with the head's IP (`head_addr`). */
          fabric: z
            .object({ fabricId: idSchema, name: z.string(), headAddr: z.string() })
            .strict()
            .nullable(),
          /** Multi-node: `{{dist_port}}`, one port free on every rank's node. */
          distPort: z.number().int().nullable(),
        })
        .strict(),
    ),
    /** Instances that will be stopped to make room. */
    stops: z.array(
      z
        .object({
          instanceId: idSchema,
          runtimeId: idSchema,
          reason: z.enum(["preempted", "profile_owned_node"]),
        })
        .strict(),
    ),
    kept: z.array(idSchema),
    /** Node holds this apply sets, releases or leaves (profiles only). */
    holds: z.array(previewHoldChangeSchema),
    warnings: z.array(previewWarningSchema),
    /** Why it cannot run (e.g. trust_relay for an agent, definition_frozen, no_shared_fabric, node_held). */
    refusals: z.array(refusalSchema),
  })
  .strict();

export const operationViewSchema = z
  .object({
    id: idSchema,
    kind: z.enum(OPERATION_KIND),
    createdAt: isoDateSchema,
    actor: actorRefSchema,
    instances: z.array(instanceViewSchema),
  })
  .strict();

export const previewOrOperationSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("preview"), preview: startPreviewSchema }).strict(),
  z.object({ mode: z.literal("applied"), operation: operationViewSchema }).strict(),
]);

export const defineResultSchema = z
  .object({
    nodeId: idSchema,
    status: z.enum(["applied", "unchanged", "rejected", "pending", "skipped_trust_relay"]),
    reason: z.string().nullable(),
    /** `rejected` only: the JSON path the node could not parse or accept (never spec text). */
    detail: z.string().nullable().optional(),
  })
  .strict();

const limitsInput = runtimeLimitsPatchSchema.optional();
const advancedInput = runtimeAdvancedPatchSchema.optional();
/** Replaces the whole setting; null returns it to automatic. */
const compatInput = requestCompatSchema.nullable().optional();

// ── Procedures ──

/** What creating a runtime returns, from a spec or a fork. */
export const runtimeCreateOutputSchema = z
  .object({
    runtime: runtimeSummarySchema,
    version: runtimeVersionSummarySchema,
    define: z.array(defineResultSchema),
    warnings: z.array(z.enum(RUNTIME_SPEC_WARNINGS)),
  })
  .strict();

export const runtimesContract = {
  list: query(
    "agent",
    noInputSchema,
    z.object({ runtimes: z.array(runtimeSummarySchema) }).strict(),
    "Your runtimes with current version and instance counts. Allowlisted agents exclude instances with a rank or reservation on a hidden node.",
    ["runtimes_get"],
  ),
  get: query(
    "agent",
    z.object({ runtimeId: idSchema }).strict(),
    runtimeDetailSchema,
    "One runtime: current version (limits with sources), served models, instances, shares, contributions. Allowlisted agents see matching instance rows and counts excluding hidden nodes.",
    ["runtimes_get"],
  ),
  versions: {
    list: query(
      "agent",
      z.object({ runtimeId: idSchema, ...pageInputShape }).strict(),
      pageOf(runtimeVersionSummarySchema),
      "Version history with notes and hashes.",
      ["runtimes_get"],
    ),
    get: query(
      "agent",
      z.object({ versionId: idSchema }).strict(),
      runtimeVersionDetailSchema,
      "One version's full definition.",
      ["runtimes_get"],
    ),
  },
  presets: {
    list: query(
      "agent",
      noInputSchema,
      z
        .object({
          presets: z.array(
            z
              .object({
                id: z.enum(RUNTIME_PRESETS),
                kind: z.enum(RUNTIME_KIND),
                spec: runtimeSpecSchema,
                /** Fields the caller must fill (`models[0].id`, `launch.commands[0].start`, ...). */
                fill: z.array(z.string()),
              })
              .strict(),
          ),
        })
        .strict(),
      "Built-in starting points.",
      ["runtimes_get", "runtime_create"],
    ),
  },
  create: mutation(
    "agent",
    z
      .object({
        slug: runtimeSlugSchema,
        name: nameSchema,
        kind: z.enum(RUNTIME_KIND),
        /** ALWAYS_ON: the node it lives on (Full control for agents). */
        nodeId: idSchema.optional(),
        /**
         * The built-in starting point the spec came from (from presets.list). Recorded and shown
         * only; `spec` is always complete and is what gets validated.
         */
        preset: z.enum(RUNTIME_PRESETS).optional(),
        spec: authoredRuntimeSpecSchema,
        limits: limitsInput,
        advanced: advancedInput,
        compat: compatInput,
        note: noteSchema.optional(),
      })
      .strict()
      .refine((input) => (input.kind === "ALWAYS_ON") === (input.nodeId !== undefined), {
        message:
          "nodeId is only for always-on runtimes (which require it); to pin a startable runtime use spec.launch.labels, runtime_start nodeIds, or a profile.",
        path: ["nodeId"],
      })
      .refine((input) => (input.kind === "STARTABLE") === (input.spec.launch !== undefined), {
        message: "A startable runtime has launch; an always-on one has address.",
        path: ["spec"],
      }),
    runtimeCreateOutputSchema,
    "Create a runtime (version 1) and push it to the nodes that need it. Warns (never refuses) when it binds 0.0.0.0 or ::.",
    ["runtime_create"],
  ),
  update: mutation(
    "agent",
    z
      .object({
        runtimeId: idSchema,
        name: nameSchema.optional(),
        spec: authoredRuntimeSpecSchema.optional(),
        limits: limitsInput,
        advanced: advancedInput,
        compat: compatInput,
        /** Forget what was learned about the engine's requests; it is learned again. */
        relearn: z.boolean().optional(),
        note: noteSchema.optional(),
        /** Restart instances whose launch changed (agents: Full-control nodes only). */
        restartRunning: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        version: runtimeVersionSummarySchema,
        adoptedLive: z.array(idSchema),
        needsRestart: z.array(
          z
            .object({
              instanceId: idSchema,
              /** `launch_changed` without `restartRunning`; else why its restart was refused. */
              reason: refusalReasonSchema,
            })
            .strict(),
        ),
        restarted: z.array(idSchema),
        define: z.array(defineResultSchema),
        warnings: z.array(z.enum(RUNTIME_SPEC_WARNINGS)),
      })
      .strict(),
    "New version. Same launch hash: adopted live. A launch change to an always-on runtime on a Relay-only node is refused (launch_change_on_relay_only), on a node-origin runtime always (launch_change_on_node_origin). With MCP capability overrides, the overrides and the new version commit in one transaction or not at all.",
    ["runtime_update"],
  ),
  delete: mutation(
    "agent",
    z.object({ runtimeId: idSchema, confirm: confirmDeleteSchema.optional() }).strict(),
    z.object({ deleted: z.literal(true), removedMembers: z.array(idSchema) }).strict(),
    "Delete a runtime (refused while instances run, or while a profile pins it). Removes its pool members.",
    ["runtime_delete"],
  ),
  start: mutation(
    "agent",
    z
      .object({
        runtimeId: idSchema,
        versionId: idSchema.optional(),
        nodeIds: z.array(idSchema).min(1).max(64).optional(),
        count: z.number().int().min(1).max(64).optional(),
        /** Restart this instance (resets its restart window); the placement is its own. */
        instanceId: idSchema.optional(),
        preview: z.boolean().optional(),
        fingerprint: sha256Schema.optional(),
      })
      .strict()
      .refine((input) => !(input.nodeIds && input.count), {
        message: "Give nodeIds or count, not both.",
      }),
    previewOrOperationSchema,
    "Start, or restart with instanceId (or preview); may stop others to make room. People must echo the preview fingerprint (preview_required / preview_stale); agents may omit it and need no confirmation. Agents: refused on Relay-only nodes (trust_relay).",
    ["runtime_start"],
  ),
  stop: mutation(
    "agent",
    z.union([
      z.object({ instanceId: idSchema }).strict(),
      z.object({ runtimeId: idSchema, nodeId: idSchema.optional() }).strict(),
    ]),
    operationViewSchema,
    "Stop instances. Agents: refused on Relay-only nodes.",
    ["runtime_stop"],
  ),
  steps: {
    /** Open (or rejoin) the operator terminal of an interactive step; works on Relay-only nodes. */
    attach: mutation(
      "human",
      z
        .object({
          stepId: idSchema,
          cols: z.number().int().min(1).max(1_000),
          rows: z.number().int().min(1).max(1_000),
        })
        .strict(),
      z
        .object({
          step: instanceStepViewSchema,
          ticket: z.string(),
          terminalId: z.string(),
          expiresAt: isoDateSchema,
        })
        .strict(),
      "Attach to the operator terminal of a step waiting for you.",
    ),
    reopen: mutation(
      "human",
      z.object({ stepId: idSchema }).strict(),
      instanceStepViewSchema,
      "Run an interactive step's command again in a fresh terminal (after it closed without success).",
    ),
    cancel: mutation(
      "human",
      z.object({ stepId: idSchema }).strict(),
      instanceStepViewSchema,
      "Give up on an interactive step: it fails and the instance follows its stop/restart rules.",
    ),
  },
  instances: {
    markStopped: mutation(
      "agent",
      z
        .object({
          instanceId: idSchema,
          nodeNumber: z.number().int().min(1).optional(),
          /** Agents repeat it (recovery, like node_delete); people confirm in a dialog. */
          confirm: z.literal("MARK_STOPPED").optional(),
          note: noteSchema.optional(),
        })
        .strict(),
      instanceViewSchema,
      "Mark stopped an instance whose stop cannot be proven: resources stay counted until a probe proves the stop. Agents: Full-control nodes only (trust_relay), with confirm MARK_STOPPED; audited on the node.",
      ["runtime_stop"],
    ),
    /**
     * People only: "I've checked, release it". Frees the resources and ports of a node's part
     * marked stopped (HELD_UNKNOWN) whose stop the node cannot prove; the old process may still
     * run. Audited on the node (`claim_released`).
     */
    releaseUnproven: mutation(
      "human",
      z
        .object({
          instanceId: idSchema,
          nodeNumber: z.number().int().min(1),
          note: noteSchema.optional(),
        })
        .strict(),
      instanceViewSchema,
      "Release the resources of a node's part marked stopped whose stop cannot be proven (the person checked the node).",
    ),
  },
  /** Agents ask; only a person approves (the same release as `instances.releaseUnproven`). */
  releaseRequests: {
    list: query(
      "session",
      z.object({ instanceId: idSchema.optional() }).strict(),
      z.object({ items: z.array(releaseRequestViewSchema) }).strict(),
      "Pending agent requests to release a claim whose stop cannot be proven.",
    ),
    create: mutation(
      "agent",
      z
        .object({
          instanceId: idSchema,
          nodeNumber: z.number().int().min(1).default(1),
          findings: releaseFindingsSchema,
          evidence: z.array(releaseEvidenceSchema).max(8).optional(),
        })
        .strict(),
      releaseRequestStatusSchema,
      "Ask a person to release a node's part marked stopped whose stop the node cannot prove, with what you checked. Full-control nodes only (trust_relay); one pending request per part; expires in 24 h.",
      ["runtime_stop"],
    ),
    withdraw: mutation(
      "agent",
      z.object({ instanceId: idSchema, nodeNumber: z.number().int().min(1).default(1) }).strict(),
      releaseRequestStatusSchema,
      "Take back your own pending release request.",
      ["runtime_stop"],
    ),
    approve: mutation(
      "human",
      z.object({ requestId: idSchema, note: noteSchema.optional() }).strict(),
      instanceViewSchema,
      "Approve an agent's release request: the same release as releaseUnproven.",
    ),
    decline: mutation(
      "human",
      z.object({ requestId: idSchema }).strict(),
      releaseRequestViewSchema,
      "Decline an agent's release request; the claim stays held.",
    ),
  },
  models: {
    setCapabilities: mutation(
      "agent",
      z
        .object({
          runtimeModelId: idSchema,
          /** null: use the detected capabilities again. Absent: unchanged. */
          capabilities: z.array(z.enum(MODEL_CAPABILITY)).nullable().optional(),
          /** Takes tool calls. null: unknown (tool requests still route here). Absent: unchanged. */
          tools: z.boolean().nullable().optional(),
          /** Takes reasoning controls. null: unknown. Absent: unchanged. */
          reasoning: z.boolean().nullable().optional(),
          /**
           * Reasoning config override for all surfaces or per protocol surface
           * (`openaiChatCompletions`, `openaiResponses`, `anthropicMessages`).
           * Requires `reasoning: true`. null clears the override back to node-declared.
           */
          reasoningConfig: reasoningConfigOverrideInputSchema.nullable().optional(),
          note: noteSchema.optional(),
        })
        .strict()
        .refine(changesServedModelCapabilities, SERVED_MODEL_CAPABILITIES_REQUIRED)
        .superRefine(validateSetCapabilitiesReasoning),
      runtimeModelViewSchema,
      "Override a served model's capabilities, or declare whether it takes tool calls, reasoning, and reasoning levels.",
      ["runtime_update"],
    ),
  },
  detected: {
    add: mutation(
      "session",
      z
        .object({
          nodeId: idSchema,
          baseUrl: z.string().url().max(2_048),
          slug: runtimeSlugSchema.optional(),
          name: nameSchema.optional(),
        })
        .strict(),
      runtimeSummarySchema,
      "Add a detected local server as an always-on runtime (agents use runtime_create preset detected).",
    ),
  },
  shares: {
    list: query(
      "agent",
      z.object({ runtimeId: idSchema.optional() }).strict(),
      z
        .object({
          sharedByMe: z.array(runtimeShareViewSchema),
          sharedWithMe: z.array(
            z
              .object({
                id: idSchema,
                runtimeId: idSchema,
                ownerEmail: z.string(),
                name: z.string(),
                /** An always-on fork names its node; a startable one starts on any. */
                kind: z.enum(RUNTIME_KIND),
                currentVersion: runtimeVersionSummarySchema,
              })
              .strict(),
          ),
        })
        .strict(),
      "Runtime definitions you share and that are shared with you.",
      ["runtimes_get"],
    ),
    create: mutation(
      "human",
      z.object({ runtimeId: idSchema, email: emailSchema }).strict(),
      z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("share"), share: runtimeShareViewSchema }).strict(),
        z
          .object({
            kind: z.literal("invite"),
            invite: shareInviteViewSchema,
            /** Shown once, only when no e-mail could be sent: copy it to the person. */
            link: z.string().nullable(),
          })
          .strict(),
      ]),
      "Share a runtime definition (read-only, all versions), as access.shares.create does a pool: directly only with an account whose mailbox was proved; any other e-mail (an unknown one included, answered alike) gets an invite that needs its link (access.invites resend/revoke).",
    ),
    delete: mutation(
      "human",
      z.object({ shareId: idSchema }).strict(),
      okSchema,
      "Stop sharing a runtime definition (forks stay).",
    ),
  },
  fork: mutation(
    "agent",
    z
      .object({
        runtimeId: idSchema,
        versionId: idSchema.optional(),
        slug: runtimeSlugSchema,
        name: nameSchema,
        nodeId: idSchema.optional(),
        /** Applied on top of the copied definition, exactly as on create. */
        limits: limitsInput,
        advanced: advancedInput,
        compat: compatInput,
        note: noteSchema.optional(),
      })
      .strict(),
    runtimeCreateOutputSchema,
    "Copy a definition shared with you into your own runtime (version 1; agents: onto your Full-control nodes). Takes limits, advanced and note like create.",
    ["runtime_create"],
  ),
} as const;
