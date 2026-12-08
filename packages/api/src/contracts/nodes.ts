import { z } from "zod";
import {
  AGENT_UPDATE_PHASES,
  agentReleaseVersionSchema,
  nodeBuildSchema,
} from "../lib/agent-update-wire";
import {
  declaredHardwareSchema,
  fabricNameSchema,
  NODE_COMMAND_DEFAULT_TIMEOUT_MS,
  NODE_COMMAND_GET_WAIT_MAX_MS,
  NODE_COMMAND_MAX_MS,
  NODE_COMMAND_MIN_MS,
  NODE_COMMAND_RAN_MODES,
  NODE_SECRET_VALUE_MAX_BYTES,
  nodeFabricMembershipsSchema,
  nodeFeaturesSchema,
  nodeMetricCommandsSchema,
  nodeSecretNameSchema,
  nodeSelfUpdateSchema,
  portRangeSchema,
  RUNTIME_ARGV_MAX,
  RUNTIME_COMMAND_MAX_BYTES,
  RUNTIME_SHELLS,
  runtimeLabelsSchema,
  terminalShellIdSchema,
} from "../lib/runtime-spec";
import {
  ACTOR,
  actorRefSchema,
  CLAIM_STATE,
  confirmDeleteSchema,
  confirmRunSchema,
  ENGINE,
  INSTANCE_PHASE,
  idSchema,
  isoDateSchema,
  NODE_AGENT_UPDATE_POLICY_VALUES,
  NODE_AUDIT_KIND,
  NODE_AUDIT_OUTCOME,
  NODE_COMMAND_STATE,
  NODE_CONNECTION,
  NODE_TRUST,
  nameSchema,
  nodeSlugSchema,
  nodeSlugShapeSchema,
  noInputSchema,
  noteSchema,
  OPERATOR_NEED,
  okSchema,
  pageInputShape,
  pageOf,
  QUEUED_COMMAND_STATE,
  RUNTIME_API,
  sha256Schema,
} from "./common";
import { mutation, query } from "./procedure";
import { refusalReasonSchema } from "./refusals";

// ── Views ──

/** Trust as agents and the web see it (§3.2). The server applies RELAY when `effective` is. */
export const nodeTrustViewSchema = z
  .object({
    /** As the node reports it; null before the first hello (treated as Relay only). */
    reported: z.enum(NODE_TRUST).nullable(),
    effective: z.enum(NODE_TRUST),
    /** A person lowered trust; the node has not confirmed yet. */
    lowerPending: z.boolean(),
    frozen: z.boolean(),
    /** When trust last changed: a pending lowering's request, else the node's last report. */
    changedAt: isoDateSchema.nullable(),
    /**
     * The person whose browser lowering holds the node at Relay only (pending or confirmed).
     * Null: the node set its own trust (`wsmp trust`), or it never changed.
     */
    changedBy: actorRefSchema.nullable(),
  })
  .strict();

/** `browser`: declared by a person; `agent`: declared by an agent (node_update). */
const hardwareSourceSchema = z.enum(["browser", "agent", "node", "detected"]);
function sourced<T extends z.ZodType>(value: T) {
  return z.object({ value: value.nullable(), source: hardwareSourceSchema.nullable() }).strict();
}
export const effectiveHardwareSchema = z
  .object({
    kind: sourced(z.enum(["cpu", "discrete", "unified"])),
    memoryGb: sourced(z.number()),
    acceleratorMemoryGb: sourced(z.number()),
    reservedMemoryGb: sourced(z.number()),
    gpus: z.array(
      z
        .object({
          key: z.string(),
          vendor: z.enum(["nvidia", "amd", "intel", "apple", "other"]),
          index: z.number().int(),
          name: z.string().nullable(),
          /** Null when the GPU shares system memory (`unified`). */
          vramGb: z.number().nullable(),
          /** Shares system memory (GB10, an APU): placement counts it against node memory. */
          unified: z.boolean(),
          reservedVramGb: z.number(),
          source: hardwareSourceSchema,
        })
        .strict(),
    ),
    /** Usable = effective total − reserved − VRAM reserved on unified GPUs (− 2 GiB headroom on unified). */
    usableMemoryGb: z.number(),
    /** What instances on this node reserve now (HELD + HELD_UNKNOWN). */
    reservedNowMemoryGb: z.number(),
    /** Latest node.metrics, when fresh. */
    liveFreeMemoryGb: z.number().nullable(),
    liveFreeAcceleratorGb: z.number().nullable(),
  })
  .strict();

export const detectedServerSchema = z
  .object({
    baseUrl: z.string(),
    engine: z.enum(ENGINE),
    api: z.enum(RUNTIME_API),
    models: z.array(z.string()),
    version: z.string().nullable(),
    /** An always-on runtime already points here. */
    runtimeId: idSchema.nullable(),
  })
  .strict();

export const queuedCommandViewSchema = z
  .object({
    id: idSchema,
    nodeId: idSchema,
    command: z.string(),
    note: z.string().nullable(),
    state: z.enum(QUEUED_COMMAND_STATE),
    agentTokenId: idSchema.nullable(),
    createdAt: isoDateSchema,
    expiresAt: isoDateSchema,
    decidedAt: isoDateSchema.nullable(),
    outcome: z.string().nullable(),
  })
  .strict();

/** A person's hold on a node (owner decision round 3): nothing is placed there. */
export const nodeHoldSchema = z
  .object({
    at: isoDateSchema,
    note: z.string().nullable(),
    /** Set by applying this profile (a "hold node" line); null: a person set it here. */
    profileId: idSchema.nullable(),
  })
  .strict();

export const nodeSummarySchema = z
  .object({
    id: idSchema,
    slug: nodeSlugShapeSchema,
    name: z.string().nullable(),
    connection: z.enum(NODE_CONNECTION),
    lastHeartbeatAt: isoDateSchema.nullable(),
    version: z.string().nullable(),
    rejectedProtocolVersion: z.string().nullable(),
    relayAccess: z.enum(["full", "update_only"]).optional(),
    trust: nodeTrustViewSchema,
    labels: z.array(z.string()),
    hardwareKind: z.enum(["cpu", "discrete", "unified"]).nullable(),
    liveFreeMemoryGb: z.number().nullable(),
    /** Usable memory before claims (`effectiveHardware().usableMemoryGb`). */
    usableMemoryGb: z.number(),
    /** What instances hold here now (HELD + HELD_UNKNOWN), reservations included. */
    reservedNowMemoryGb: z.number(),
    /** Instances with a rank here that are not stopped or failed (reservations not counted). */
    runningInstances: z.number().int(),
    alwaysOnRuntimes: z.number().int(),
    needsYou: z.number().int(),
    hold: nodeHoldSchema.nullable(),
    /** Temporary node: deleted after being offline this long. */
    removeAfterOfflineMs: z.number().int().nullable(),
  })
  .strict();

/**
 * One row of the node list: the summary plus what an agent needs to pick a node without a
 * get per node (MCP drops nulls and empty lists from these rows).
 */
export const nodeListRowSchema = nodeSummarySchema
  .extend({
    hostname: z.string().nullable(),
    /** Fabric memberships: this node's address and how many other nodes share the fabric. */
    fabrics: z.array(
      z.object({ name: z.string(), ip: z.string(), peerCount: z.number().int() }).strict(),
    ),
    gpus: z.array(
      z
        .object({
          vendor: z.enum(["nvidia", "amd", "intel", "apple", "other"]),
          name: z.string().nullable(),
        })
        .strict(),
    ),
    secretNames: z.array(z.string()),
    /**
     * The shells a browser terminal on this node can start, its default first (Windows nodes;
     * empty on Unix nodes, which run the login shell). From the node's last hello.
     */
    terminalShells: z.array(z.string()),
    /**
     * Set only when the node reported that browser terminals are off (`wsmp config
     * set-human-terminal`), in its last hello or state report.
     */
    browserTerminalsOff: z.literal(true).optional(),
  })
  .strict();

export const nodeFabricViewSchema = z
  .object({
    fabricId: idSchema,
    name: z.string(),
    ip: z.string(),
    /** Other nodes in this fabric. */
    peers: z.array(z.object({ nodeId: idSchema, slug: z.string(), ip: z.string() }).strict()),
  })
  .strict();

export const nodeInstanceRefSchema = z
  .object({
    instanceId: idSchema,
    runtimeId: idSchema,
    runtimeSlug: z.string(),
    /**
     * "node 2 of 3" in the UI; 1-based here. For a reservation: which reservation of how many
     * (`launch.reservations`).
     */
    nodeNumber: z.number().int().min(1),
    nodeCount: z.number().int().min(1),
    /** `rank`: runs here; `reservation`: runs elsewhere and holds memory here. */
    role: z.enum(["rank", "reservation"]),
    phase: z.enum(INSTANCE_PHASE),
    reserved: z.enum(CLAIM_STATE),
    needsOperator: z.enum(OPERATOR_NEED).nullable(),
  })
  .strict();

export const nodeDetailSchema = nodeSummarySchema
  .extend({
    hostname: z.string().nullable(),
    features: nodeFeaturesSchema.nullable(),
    hardware: effectiveHardwareSchema,
    declaredHardware: declaredHardwareSchema.nullable(),
    portRange: portRangeSchema,
    metricCommands: nodeMetricCommandsSchema,
    /** True when the node holds what the server last pushed. */
    metricCommandsInSync: z.boolean(),
    fabrics: z.array(nodeFabricViewSchema),
    fabricsInSync: z.boolean(),
    /** From node.info: addresses that look like a fast link (only suggestions). */
    fabricSuggestions: z.array(
      z
        .object({
          ip: z.string(),
          linkSpeedMbps: z.number().int().nullable(),
          rdma: z.boolean(),
          /** Nodes with a fast or RDMA link in the same subnet, RDMA first. */
          peerNodeIds: z.array(idSchema),
        })
        .strict(),
    ),
    commandMaxMs: z.number().int(),
    /** Names and when they were set; values never leave the node. */
    secrets: z.array(z.object({ name: z.string(), updatedAt: isoDateSchema }).strict()),
    heldDefinitions: z.array(
      z
        .object({
          runtimeId: idSchema,
          versionId: idSchema,
          launchHash: sha256Schema,
          /** False when the server's current version differs (frozen or not yet pushed). */
          current: z.boolean(),
        })
        .strict(),
    ),
    instances: z.array(nodeInstanceRefSchema),
    detectedServers: z.array(detectedServerSchema),
    detectedAt: isoDateSchema.nullable(),
    queuedCommands: z.array(queuedCommandViewSchema),
  })
  .strict();

export const nodeAuditEventSchema = z
  .object({
    id: idSchema,
    createdAt: isoDateSchema,
    nodeId: idSchema,
    actor: z.enum(ACTOR),
    agentTokenId: idSchema.nullable(),
    /** The agent token's name, or the OAuth client's name; null for people. */
    agentName: z.string().nullable(),
    kind: z.enum(NODE_AUDIT_KIND),
    /** File path, `hmac-sha256:<hex> <program>` for commands, `runtime:<id>@<version>`. */
    subject: z.string(),
    outcome: z.enum(NODE_AUDIT_OUTCOME),
    reason: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    startedAt: isoDateSchema,
    finishedAt: isoDateSchema.nullable(),
  })
  .strict();

export const enrollmentCodeViewSchema = z
  .object({
    id: idSchema,
    codePrefix: z.string().length(8),
    createdAt: isoDateSchema,
    expiresAt: isoDateSchema,
    suggestedSlug: nodeSlugShapeSchema.nullable(),
    replaceNodeId: idSchema.nullable(),
    maxUses: z.number().int().min(1).max(50),
    usedCount: z.number().int().min(0),
    lastUsedAt: isoDateSchema.nullable(),
    labels: z.array(z.string()),
    removeAfterOfflineMs: z.number().int().nullable(),
    /** Nodes enrolled with this code (null: deleted since). */
    enrolled: z.array(
      z
        .object({ nodeId: idSchema.nullable(), slug: z.string().nullable(), usedAt: isoDateSchema })
        .strict(),
    ),
    revokedAt: isoDateSchema.nullable(),
  })
  .strict();

/** 1 min .. 30 days offline before a temporary node is deleted. */
export const removeAfterOfflineMsSchema = z.number().int().min(60_000).max(2_592_000_000);
/** A node secret value: 1 byte .. 16 KiB of UTF-8, never stored or shown. */
const nodeSecretValueSchema = z
  .string()
  .min(1)
  .refine(
    (value) => new TextEncoder().encode(value).byteLength <= NODE_SECRET_VALUE_MAX_BYTES,
    "At most 16 KiB.",
  );

export const nodeCommandViewSchema = z
  .object({
    commandId: z.string(),
    /**
     * Answering a cancel: it was asked for and the node has not reported the end yet (an
     * offline node gets it when it reconnects). Poll again for the final state.
     */
    cancelRequested: z.boolean().optional(),
    state: z.enum(NODE_COMMAND_STATE),
    exitCode: z.number().int().optional(),
    /** Masked end of the output; null when the node is offline. */
    output: z.string().nullable(),
    truncated: z.boolean().optional(),
    startedAt: isoDateSchema,
    endsBy: isoDateSchema,
    finishedAt: isoDateSchema.optional(),
    /**
     * How the node ran it: the shell that read it (null: none), and `direct` for an argv
     * started as a program. Absent when the node's wsmp does not report it.
     */
    ranWith: z
      .object({ shell: z.string().nullable(), mode: z.enum(NODE_COMMAND_RAN_MODES) })
      .strict()
      .optional(),
  })
  .strict();

/**
 * `node_command_get` on an id from `node_command_queue_for_user`: a person decides when (and
 * whether) it runs, in a browser terminal, so there is no output tail. `outcome` is the refusal
 * reason (REFUSED) or the browser terminal it was typed into (RUN).
 */
export const queuedCommandStatusSchema = z
  .object({
    commandId: idSchema,
    queuedForUser: z.literal(true),
    state: z.enum(QUEUED_COMMAND_STATE),
    nodeId: idSchema,
    createdAt: isoDateSchema,
    expiresAt: isoDateSchema,
    decidedAt: isoDateSchema.nullable(),
    outcome: z.string().nullable(),
  })
  .strict();

export const nodeCredentialViewSchema = z
  .object({
    id: idSchema,
    nodeId: idSchema,
    createdAt: isoDateSchema,
    lastUsedAt: isoDateSchema.nullable(),
    lastRefusedAt: isoDateSchema.nullable(),
    lastRefusedReason: z.string().nullable(),
    revokedAt: isoDateSchema.nullable(),
  })
  .strict();

const commandTextSchema = z
  .string()
  .min(1)
  .refine((value) => new TextEncoder().encode(value).byteLength <= 16_384, "At most 16 KiB.");

/** A command a node runs (`node_command_run`): at most what the node accepts (`validate_command`). */
const nodeCommandTextSchema = z
  .string()
  .min(1)
  .refine(
    (value) => new TextEncoder().encode(value).byteLength <= RUNTIME_COMMAND_MAX_BYTES,
    `At most ${RUNTIME_COMMAND_MAX_BYTES} bytes.`,
  );

/** A program and its arguments, each passed to it exactly: no shell parses them. */
const commandArgvSchema = z
  .array(z.string())
  .min(1)
  .max(RUNTIME_ARGV_MAX)
  .refine((argv) => (argv[0] ?? "").trim().length > 0, "The first item is the program.")
  .refine(
    (argv) => new TextEncoder().encode(argv.join(" ")).byteLength <= RUNTIME_COMMAND_MAX_BYTES,
    `At most ${RUNTIME_COMMAND_MAX_BYTES} bytes in all.`,
  )
  .refine((argv) => argv.every((arg) => !arg.includes("\0")), "No NUL characters.");

// ── File tool shapes (relay `file.op` args plus the node) ──

const filePathSchema = z.string().min(1).max(4096);
export const nodeFileReadInputSchema = z
  .object({
    nodeId: idSchema,
    path: filePathSchema,
    op: z.enum(["read", "stat", "list", "search"]).default("read"),
    /** read: first line (negative counts from the end); list: depth. */
    offset: z.number().int().min(-1_000_000).optional(),
    limit: z.number().int().min(1).max(2_000).optional(),
    /** read: continue inside a long line (`more.byteOffset`, with `offset: more.startLine`). */
    byteOffset: z.number().int().min(0).optional(),
    /** search: the pattern; list: a glob. */
    pattern: z.string().min(1).max(1_024).optional(),
    ifNoneMatch: z.string().min(1).max(64).optional(),
  })
  .strict();
export const nodeFileReadOutputSchema = z
  .object({
    op: z.enum(["read", "stat", "list", "search"]),
    etag: z.string().nullable(),
    /** The relay file result for the op (`file-protocol.ts`), large text spilled. */
    result: z.record(z.string(), z.unknown()),
  })
  .strict();
export const nodeFileWriteInputSchema = z
  .object({
    nodeId: idSchema,
    path: filePathSchema,
    op: z.enum(["write", "mkdir", "rename", "delete"]).default("write"),
    content: z.string().optional(),
    encoding: z.enum(["utf-8", "base64"]).optional(),
    to: filePathSchema.optional(),
    ifMatch: z.string().min(1).max(64).optional(),
    note: noteSchema.optional(),
  })
  .strict()
  .refine((input) => (input.op === "write") === (input.content !== undefined), {
    message: "content exactly for write.",
  })
  .refine((input) => (input.op === "rename") === (input.to !== undefined), {
    message: "to exactly for rename.",
  });
export const nodeFileEditInputSchema = z
  .object({
    nodeId: idSchema,
    path: filePathSchema,
    edits: z
      .array(
        z
          .object({
            old: z.string().min(1),
            new: z.string(),
            count: z.union([z.number().int().min(1).max(10_000), z.literal("all")]).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
    ifMatch: z.string().min(1).max(64),
    note: noteSchema.optional(),
  })
  .strict();
export const nodeFileMutationOutputSchema = z
  .object({ etag: z.string().nullable(), diff: z.string().nullable() })
  .strict();

// ── Procedures ──

// ── wsmp self-update (nodes.agentUpdate.*) ──

export const NODE_AGENT_UPDATE_POLICY = NODE_AGENT_UPDATE_POLICY_VALUES;

/** One update of a node's wsmp. `detail` is node text: show it as plain text only. */
export const agentUpdateViewSchema = z
  .object({
    id: z.string(),
    phase: z.enum(AGENT_UPDATE_PHASES),
    /**
     * `refused` / `failed`: the node's reason code. `timed_out`: the phase it was stuck in.
     */
    reason: z.string().nullable(),
    detail: z.string().nullable(),
    fromVersion: z.string().nullable(),
    toVersion: z.string(),
    force: z.boolean(),
    /**
     * How the node was told to install this update (`self-replace` or `homebrew`), as the
     * server chose it then. Copy about this attempt follows it, not the node's install now.
     */
    strategy: z.string(),
    createdAt: isoDateSchema,
    updatedAt: isoDateSchema,
    endedAt: isoDateSchema.nullable(),
  })
  .strict();

export const nodeAgentUpdateViewSchema = z
  .object({
    relayAccess: z.enum(["full", "update_only"]).optional(),
    nodeId: idSchema,
    slug: z.string(),
    connection: z.enum(NODE_CONNECTION),
    /** Effective trust (a pending lowering is Relay only). */
    trust: z.enum(NODE_TRUST),
    version: z.string().nullable(),
    build: nodeBuildSchema.nullable(),
    wsl: z.boolean(),
    /** Behind the server's wsmp (a newer release is not behind: see `newerThanServer`). */
    outdated: z.boolean(),
    /** The node runs a newer wsmp release than this server (installed anyway, or by hand). */
    newerThanServer: z.boolean(),
    policy: z.enum(NODE_AGENT_UPDATE_POLICY),
    selfUpdate: nodeSelfUpdateSchema.nullable(),
    canUpdate: z.boolean(),
    /** Why not (a refusal reason code), when `canUpdate` is false. */
    blockedReason: refusalReasonSchema.nullable(),
    /** What to run on the node when it cannot update itself (or to recover a Homebrew failure). */
    manualCommand: z.string().nullable(),
    /**
     * "Install anyway": the version the node's Homebrew tap has, which the node offered when it
     * refused this server's version (`start` with this `version` installs it). Null otherwise.
     */
    availableVersion: z.string().nullable(),
    /**
     * `availableVersion` is newer than this server's version (the tap is ahead of the server).
     * False when it is older: the tap does not have this server's version yet.
     */
    availableVersionAhead: z.boolean(),
    /** What Force would stop. */
    runningInstances: z.array(z.object({ id: idSchema, name: z.string() }).strict()),
    latest: agentUpdateViewSchema.nullable(),
  })
  .strict();

/**
 * An "Update all" run. `stoppedReason`: `stopped` (the owner stopped it), or the phase that
 * stopped it: `refused`, `failed`, `rolled_back`, `timed_out` (an unavailable canary is
 * `refused`), or `release_changed` (the server offers another release than the canary
 * validated, after a deploy during the run). `untouchedNodeIds`: passed over, and once stopped
 * every node not reached.
 */
export const agentUpdateBatchViewSchema = z
  .object({
    id: idSchema,
    state: z.enum(["running", "done", "stopped"]),
    canaryNodeId: idSchema,
    nodeIds: z.array(idSchema),
    currentNodeId: idSchema.nullable(),
    stoppedReason: z
      .enum(["stopped", "refused", "failed", "rolled_back", "timed_out", "release_changed"])
      .nullable(),
    untouchedNodeIds: z.array(idSchema),
  })
  .strict();

export const nodesContract = {
  list: query(
    "agent",
    noInputSchema,
    z.object({ nodes: z.array(nodeListRowSchema) }).strict(),
    "Your nodes with trust, hardware summary, fabrics, GPUs, secret names and running counts.",
    ["nodes_get"],
  ),
  get: query(
    "agent",
    z.object({ nodeId: idSchema }).strict(),
    nodeDetailSchema,
    "One node: trust, effective hardware with sources, held definitions, instances, detected servers, queued commands.",
    ["nodes_get"],
  ),
  update: mutation(
    "agent",
    z
      .object({
        nodeId: idSchema,
        labels: runtimeLabelsSchema.optional(),
        portRange: portRangeSchema.optional().describe("[first, last] port, first <= last."),
        /** Replaces the browser/agent declaration; null clears it. */
        hardware: declaredHardwareSchema.nullable().optional(),
        metricCommands: nodeMetricCommandsSchema.optional(),
        /** Replaces this node's fabric memberships (a new name creates the fabric). */
        fabrics: nodeFabricMembershipsSchema.optional(),
        commandMaxMs: z.number().int().min(NODE_COMMAND_MIN_MS).max(NODE_COMMAND_MAX_MS).optional(),
        /** Ask the node to scan for local servers now. */
        rescan: z.boolean().optional(),
        note: noteSchema.optional(),
      })
      .strict(),
    nodeDetailSchema,
    "Labels, port range, declared hardware, metric commands, fabrics, command lifetime, rescan. Full-control nodes only for everyone (trust_relay). Changing the address of a node a running multi-node instance uses on that fabric is refused (fabric_in_use); a port range that leaves out a port a running instance there uses is refused (port_range_in_use). Secrets go through secrets.set / secrets.delete.",
    ["node_update"],
  ),
  /**
   * Node secrets (owner decision round 3). Write-only: the value goes to the node in one
   * `secret.set` frame and is never stored, logged, audited or echoed (these procedures are
   * excluded from generic input/error logging; the audit records the name only). Full control
   * only: at Relay only they are set with `wsmp secret set NAME` on the node (secret_needs_node).
   */
  secrets: {
    set: mutation(
      "agent",
      z
        .object({
          nodeId: idSchema,
          name: nodeSecretNameSchema,
          value: nodeSecretValueSchema,
          note: noteSchema.optional(),
        })
        .strict(),
      z.object({ name: z.string(), updatedAt: isoDateSchema }).strict(),
      "Set a node secret (write-only, never shown again). Full-control nodes only (secret_needs_node).",
      ["node_secret_set"],
    ),
    delete: mutation(
      "agent",
      z
        .object({ nodeId: idSchema, name: nodeSecretNameSchema, note: noteSchema.optional() })
        .strict(),
      okSchema,
      "Delete a node secret. Full-control nodes only (secret_needs_node).",
      ["node_secret_set"],
    ),
  },
  setHold: mutation(
    "human",
    z.object({ nodeId: idSchema, hold: z.boolean(), note: noteSchema.optional() }).strict(),
    nodeSummarySchema,
    "Hold the node (nothing may be placed there, for anyone) or release it. Holding does not stop what runs; apply a profile with a hold line to switch the node over.",
  ),
  setTemporary: mutation(
    "human",
    z
      .object({ nodeId: idSchema, removeAfterOfflineMs: removeAfterOfflineMsSchema.nullable() })
      .strict(),
    nodeSummarySchema,
    "Make a node temporary (deleted, releasing everything, after being offline this long) or keep it (null). People only: a deletion policy. The sweeper deletes it like a person's delete except that profile items pinning its always-on runtimes are removed first (and recorded in the node activity), never leaving it stuck on pinned_by_profile.",
  ),
  fabrics: {
    list: query(
      "session",
      noInputSchema,
      z
        .object({
          fabrics: z.array(
            z
              .object({
                id: idSchema,
                name: z.string(),
                members: z.array(
                  z.object({ nodeId: idSchema, slug: z.string(), ip: z.string() }).strict(),
                ),
              })
              .strict(),
          ),
        })
        .strict(),
      "Your fabrics and their members (agents see them in nodes_get).",
    ),
    rename: mutation(
      "human",
      z.object({ fabricId: idSchema, name: fabricNameSchema }).strict(),
      okSchema,
      "Rename a fabric (runtime definitions naming the old name stop matching it).",
    ),
    delete: mutation(
      "human",
      z.object({ fabricId: idSchema }).strict(),
      okSchema,
      "Delete a fabric and its memberships (refused while a multi-node instance runs on it: fabric_in_use).",
    ),
  },
  rename: mutation(
    "human",
    z.object({ nodeId: idSchema, name: nameSchema.nullable() }).strict(),
    nodeSummarySchema,
    "Set the display name (null = slug).",
  ),
  delete: mutation(
    "human",
    z.object({ nodeId: idSchema }).strict(),
    z.object({ deleted: z.literal(true), stoppedInstances: z.array(idSchema) }).strict(),
    "Delete a node: its always-on runtimes go, every reservation there is released and instances with a part there stop.",
  ),
  /** An agent's delete: nodes that are not live (offline, or a stale heartbeat), audited with the slug and id. */
  deleteOffline: mutation(
    "agent",
    z
      .object({ nodeId: idSchema, confirm: confirmDeleteSchema, note: noteSchema.optional() })
      .strict(),
    z.object({ deleted: z.literal(true), stoppedInstances: z.array(idSchema) }).strict(),
    "Delete a node that is not live (offline, or ONLINE with a stale heartbeat) as nodes.delete does; refused while it is live (node_online), with no override.",
    ["node_delete"],
  ),
  lowerTrustPreview: query(
    "human",
    z.object({ nodeId: idSchema }).strict(),
    z
      .object({
        /** What stays defined and keeps running, frozen (lowering protects against future compromise only). */
        frozenRuntimes: z.array(
          z
            .object({
              runtimeId: idSchema,
              versionId: idSchema,
              name: z.string(),
              agentWritten: z.boolean(),
              running: z.boolean(),
            })
            .strict(),
        ),
        frozenMetricCommands: z.array(
          z.object({ name: z.string(), agentWritten: z.boolean() }).strict(),
        ),
        /** Fabric memberships that freeze with the node (multi-node starts need them). */
        frozenFabrics: z.array(
          z.object({ fabricId: idSchema, name: z.string(), ip: z.string() }).strict(),
        ),
        /** Secrets can then be set only with `wsmp secret set` on the node. */
        secretNames: z.array(z.string()),
        /**
         * Node commands still running: the node kills each one's process tree when trust drops
         * and reports it INTERRUPTED. Their state and output stay readable at Relay (exec.poll),
         * and exec.cancel still works; exec.start is refused.
         */
        runningCommands: z.number().int(),
        /** What stops working: commands, files, browser terminals, definition changes, agent starts/stops. */
        openBrowserTerminals: z.number().int(),
        queuedCommandsRefused: z.number().int(),
      })
      .strict(),
    "What the Lower dialog lists before the click: definitions and metric commands that freeze (agent-written ones flagged), and running commands that stop.",
  ),
  lowerTrust: mutation(
    "human",
    z.object({ nodeId: idSchema }).strict(),
    z
      .object({
        trust: nodeTrustViewSchema,
        /** What keeps running frozen: agent-written definitions and metric commands. */
        frozenAgentWritten: z.array(
          z
            .object({
              kind: z.enum(["runtime", "metric_command"]),
              id: z.string(),
              label: z.string(),
            })
            .strict(),
        ),
      })
      .strict(),
    "Lower to Relay only (sticks on the node; only `wsmp trust full` on the node raises it). Running node commands are killed with their process trees and marked INTERRUPTED.",
  ),
  /**
   * wsmp self-update (plan D4, D7, D8): the owner's own browser session only (human access:
   * never MCP, OAuth or agent tokens; never an admin, never an impersonation), Full-control
   * nodes only, the node's policy ALLOWED. Not for agents.
   */
  agentUpdate: {
    overview: query(
      "human",
      noInputSchema,
      z
        .object({
          server: z
            .object({
              version: z.string(),
              commit: z.string().nullable(),
              sourceBuild: z.boolean(),
            })
            .strict(),
          nodes: z.array(nodeAgentUpdateViewSchema),
          /** The node `startAll` picks with no `canaryNodeId` (fewest running instances, then slug). */
          defaultCanaryNodeId: idSchema.nullable(),
          /** The running "Update all", else the latest one of the last day. */
          batch: agentUpdateBatchViewSchema.nullable(),
        })
        .strict(),
      "Your nodes' wsmp builds against this server's, whether each can update from here (or why not, with the command to run on the node), its latest update and the Update all run.",
    ),
    start: mutation(
      "human",
      z
        .object({
          nodeId: idSchema,
          force: z.boolean().optional(),
          /**
           * Install anyway: the node's `availableVersion` (its Homebrew tap's) instead of this
           * server's version. Refused unless it is exactly what the node offered.
           */
          version: agentReleaseVersionSchema.optional(),
        })
        .strict(),
      agentUpdateViewSchema,
      "Update one node's wsmp to this server's version. A self-replace update rolls back by itself if the new build does not come up; a Homebrew update cannot roll back. Force stops its running instances first; forcing an update that waits for idle resends it forced. `version`: install the version the node's Homebrew tap offered instead (its `availableVersion`).",
    ),
    startAll: mutation(
      "human",
      z.object({ canaryNodeId: idSchema.optional() }).strict(),
      agentUpdateBatchViewSchema,
      "Update every node that can update: the canary first, then the rest one at a time, stopping at the first that does not confirm.",
    ),
    stopAll: mutation(
      "human",
      z.object({ batchId: idSchema }).strict(),
      agentUpdateBatchViewSchema,
      "Stop an Update all run: no further node starts (the update in flight finishes).",
    ),
    setPolicy: mutation(
      "human",
      z.object({ nodeId: idSchema, policy: z.enum(NODE_AGENT_UPDATE_POLICY) }).strict(),
      z.object({ policy: z.enum(NODE_AGENT_UPDATE_POLICY) }).strict(),
      "Allow or turn off browser updates of this node's wsmp.",
    ),
  },
  enrollmentCodes: {
    list: query(
      "session",
      noInputSchema,
      z.object({ codes: z.array(enrollmentCodeViewSchema) }).strict(),
      "Unexpired and recently used enrollment codes.",
    ),
    create: mutation(
      "human",
      z
        .object({
          /** Single-use codes only. */
          suggestedSlug: nodeSlugSchema.optional(),
          /** Default 1 h, at most 7 days. */
          ttlHours: z.number().int().min(1).max(168).default(1),
          /** "Replace node <slug>": moves that node to the identity that uses the code (single use). */
          replaceNodeId: idSchema.optional(),
          /** How many nodes may enroll with it (default 1, at most 50). */
          maxUses: z.number().int().min(1).max(50).default(1),
          /** Added to every node enrolled with it. */
          labels: runtimeLabelsSchema.optional(),
          /** Temporary nodes: every node enrolled with it is removed after being offline for an hour (or removeAfterOfflineMs). */
          temporary: z.boolean().optional(),
          /** Implies temporary. */
          removeAfterOfflineMs: removeAfterOfflineMsSchema.optional(),
        })
        .strict()
        .refine(
          (input) =>
            input.maxUses === 1 ||
            (input.suggestedSlug === undefined && input.replaceNodeId === undefined),
          { message: "A multi-use code takes no suggested slug and replaces no node." },
        )
        .refine(
          (input) =>
            input.replaceNodeId === undefined ||
            (input.labels === undefined &&
              input.removeAfterOfflineMs === undefined &&
              input.temporary !== true),
          { message: "A replace code keeps the node's labels and policy." },
        )
        .refine((input) => input.temporary !== false || input.removeAfterOfflineMs === undefined, {
          message: "removeAfterOfflineMs makes the code temporary.",
        }),
      z
        .object({
          code: enrollmentCodeViewSchema,
          /** `wsmp_enr_` + 26 base32 characters; shown once. */
          secret: z.string().regex(/^wsmp_enr_[A-Z2-7]{26}$/),
          installCommand: z.string(),
          /** The same for Windows, to paste into PowerShell. */
          windowsInstallCommand: z.string(),
        })
        .strict(),
      "Mint an enrollment code (single-use by default, up to 50 nodes; minting is the approval).",
    ),
    revoke: mutation(
      "human",
      z.object({ codeId: idSchema }).strict(),
      okSchema,
      "Revoke a code (nodes already enrolled stay).",
    ),
  },
  credentials: {
    list: query(
      "session",
      z.object({ nodeId: idSchema.optional() }).strict(),
      z.object({ credentials: z.array(nodeCredentialViewSchema) }).strict(),
      "Node credentials (one active per node).",
    ),
    revoke: mutation(
      "human",
      z.object({ credentialId: idSchema }).strict(),
      okSchema,
      "Revoke a node credential; the node must enroll again.",
    ),
  },
  activity: {
    list: query(
      "session",
      z
        .object({
          nodeId: idSchema.optional(),
          kind: z.enum(NODE_AUDIT_KIND).optional(),
          ...pageInputShape,
        })
        .strict(),
      pageOf(nodeAuditEventSchema),
      "What agents and people did on your nodes (metadata only).",
    ),
  },
  terminals: {
    openTicket: mutation(
      "human",
      z
        .object({
          nodeId: idSchema,
          cols: z.number().int().min(1).max(1_000),
          rows: z.number().int().min(1).max(1_000),
          /** One of the node's `terminalShells`; omitted for the node's default. */
          shell: terminalShellIdSchema.optional(),
        })
        .strict(),
      z.object({ ticket: z.string(), terminalId: z.string(), expiresAt: isoDateSchema }).strict(),
      "Open a browser terminal (Full-control nodes only).",
    ),
  },
  queued: {
    list: query(
      "session",
      z
        .object({
          nodeId: idSchema.optional(),
          state: z.enum(QUEUED_COMMAND_STATE).optional(),
        })
        .strict(),
      z.object({ items: z.array(queuedCommandViewSchema) }).strict(),
      "Commands agents queued for you (Terminals page).",
    ),
    enqueue: mutation(
      "agent",
      z
        .object({
          nodeId: idSchema,
          command: commandTextSchema,
          note: noteSchema,
          expiresInHours: z.number().int().min(1).max(168).default(24),
        })
        .strict(),
      queuedCommandViewSchema,
      "Queue a command for a person to run in a browser terminal (Full-control nodes). Agent-only path.",
      ["node_command_queue_for_user"],
    ),
    run: mutation(
      "human",
      z
        .object({
          queuedCommandId: idSchema,
          cols: z.number().int().min(1).max(1_000),
          rows: z.number().int().min(1).max(1_000),
        })
        .strict(),
      z
        .object({
          item: queuedCommandViewSchema,
          ticket: z.string(),
          terminalId: z.string(),
          expiresAt: isoDateSchema,
        })
        .strict(),
      "Open a browser terminal with the command typed; the person presses Enter.",
    ),
    dismiss: mutation(
      "human",
      z.object({ queuedCommandId: idSchema }).strict(),
      queuedCommandViewSchema,
      "Dismiss a queued command.",
    ),
  },
  commands: {
    run: mutation(
      "agent",
      z
        .object({
          nodeId: idSchema,
          /** Text run in `shell`, or an argv: a program and its arguments, passed exactly. */
          command: z.union([nodeCommandTextSchema, commandArgvSchema]),
          /**
           * The text command's interpreter, one the node has (`features.launch.shells`). Absent:
           * `sh` on Linux and macOS, `pwsh` (else `powershell`) on Windows. An argv needs no
           * shell; on Windows one that is not an `.exe`, `.bat` or `.cmd` runs in PowerShell
           * (`pwsh` or `powershell`, never `cmd`).
           */
          shell: z.enum(RUNTIME_SHELLS).optional(),
          /** Absolute path or ~ path to an existing, accessible directory on the node; otherwise bad_cwd. */
          cwd: z.string().min(1).max(4_096).optional(),
          /** Default 1 h; capped by the node's commandMaxMs (at most 24 h). */
          timeoutMs: z
            .number()
            .int()
            .min(1_000)
            .max(NODE_COMMAND_MAX_MS)
            .default(NODE_COMMAND_DEFAULT_TIMEOUT_MS),
          confirm: confirmRunSchema,
          note: noteSchema.optional(),
        })
        .strict(),
      nodeCommandViewSchema,
      "Run a command on a Full-control node; answers within about 15 s, with state running and the output so far if it is still going. The node kills the whole process tree at the end.",
      ["node_command_run"],
    ),
    get: mutation(
      "agent",
      z
        .object({
          /** From node_command_run, or from node_command_queue_for_user (its `id`). */
          commandId: idSchema,
          /** Wait up to this long for it to finish. */
          waitMs: z.number().int().min(0).max(NODE_COMMAND_GET_WAIT_MAX_MS).optional(),
          cancel: z.literal(true).optional(),
        })
        .strict(),
      z.union([nodeCommandViewSchema, queuedCommandStatusSchema]),
      "A command's state and output tail (or a queued command's state); optionally wait for it or cancel it (a queued one is withdrawn, by the credential that queued it).",
      ["node_command_get"],
    ),
  },
  files: {
    read: mutation(
      "agent",
      nodeFileReadInputSchema,
      nodeFileReadOutputSchema,
      "Read, stat, list or search under the node's file roots (Full control).",
      ["node_file_read"],
    ),
    write: mutation(
      "agent",
      nodeFileWriteInputSchema,
      nodeFileMutationOutputSchema,
      "Write, mkdir, rename or delete under the node's file roots (Full control).",
      ["node_file_write"],
    ),
    edit: mutation(
      "agent",
      nodeFileEditInputSchema,
      nodeFileMutationOutputSchema,
      "Exact-text edits with an etag guard (Full control).",
      ["node_file_edit"],
    ),
  },
} as const;
