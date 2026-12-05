/**
 * Update channel v1. Frozen at relay 4.0; see docs/update-channel.md.
 * Every custom refine and regex has pinned accept/reject vectors in v1.test.ts;
 * refinements are not represented by the JSON Schema hashes alone.
 */
import { z } from "zod";

/** How the node's wsmp was installed (the node's install receipt, or its best guess). */
const AGENT_INSTALL_METHODS = [
  "script",
  "script-ps1",
  "homebrew",
  "cargo",
  "binstall",
  "npm",
  "source",
  "unknown",
] as const;

/** `hello.node.build`: tells two builds of one version apart. */
export const nodeBuildSchema = z
  .object({
    commit: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
    installMethod: z.enum(AGENT_INSTALL_METHODS),
    /** The Rust target triple the binary was built for. */
    target: z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/),
  })
  .strict();

/** `hello.node.environment`: sent only when there is something to say. */
export const nodeEnvironmentSchema = z.object({ wsl: z.boolean().optional() }).strict();

/** Phases the node reports in `agent.update.progress`. */
const AGENT_UPDATE_NODE_PHASES = [
  "refused",
  "waiting_idle",
  "downloading",
  "verifying",
  "armed",
  "swapped",
  "restarting",
  "confirmed",
  "rolled_back",
  "failed",
] as const;

/** Why the node refused or failed an update (`reason`, only with `refused` or `failed`). */
const AGENT_UPDATE_REASONS = [
  "not_owner_trust",
  "opted_out",
  "source_build",
  "unsupported_method",
  "busy",
  "signature_mismatch",
  "checksum_mismatch",
  "download_failed",
  "version_mismatch",
  "already_current",
  "in_progress",
  "internal",
] as const;

/**
 * A release version (`1.0.0`, `1.0.1-rc.1`), as `agent.update`'s `version` and a refusal's
 * `availableVersion`: exactly what the node reads as one (`is_release_version` in the CLI's
 * `frames.rs`), so the server never offers or sends a
 * version the node cannot install. At most 64 characters; `MAJOR.MINOR.PATCH` without leading
 * zeros; then nothing, or `-` or `+` followed by at least one of `[0-9A-Za-z.+-]`. Both sides
 * check `agent-release-version-vectors.json`.
 */
export const agentReleaseVersionSchema = z
  .string()
  .max(64)
  .regex(/^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:[-+][0-9A-Za-z.+-]+)?$/);

/** `detail`: at most this many characters (Unicode scalar values, as the node counts them). */
const AGENT_UPDATE_DETAIL_MAX_CHARS = 4000;

/** The dead-man deadline the server sends (`rollbackAfterSecs`). */
const AGENT_UPDATE_ROLLBACK_SECS_MIN = 30;
const AGENT_UPDATE_ROLLBACK_SECS_MAX = 600;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https only, except plain http to the loopback host (tests, development). */
function agentUpdateArtifactUrlAllowed(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

export const relayIdSchema = z.string().trim().min(1).max(128);
/** Row ids (cuid2) and step ids. */
/** Row ids (cuid2) and step ids; 64 chars bound the chunked frames. */
export const rowIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** 16 raw bytes as canonical unpadded base64url (22 chars, zero trailing bits). */
export const base64Url16Schema = z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/);
/** Uncompressed P-256 point (65 bytes, leading 0x04), unpadded base64url. */
export const p256PublicKeySchema = z
  .string()
  .regex(/^B[A-Za-z0-9_-]{85}[AEIMQUYcgkosw048]$/)
  .refine((value) => {
    const bytes = Buffer.from(value, "base64url");
    return bytes.length === 65 && bytes[0] === 0x04;
  }, "Expected a 65-byte uncompressed P-256 public key.");
/** IEEE P1363 P-256 signature, unpadded base64url (64 bytes). */
export const p256SignatureSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{85}[AQgw]$/)
  .refine((value) => Buffer.from(value, "base64url").length === 64, "Expected 64 bytes.");
const isoTimeSchema = z.string().datetime();
/** Shape only (3–63); enrollment refuses reserved names and the node row is authoritative. */
const nodeSlugSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,62}$/);
const NODE_TRUST_VALUES = ["full", "relay"] as const;

export const nodeTrustStateSchema = z
  .object({
    value: z.enum(NODE_TRUST_VALUES),
    /** True exactly while `value` is relay: held definitions and metric commands are frozen. */
    frozen: z.boolean(),
  })
  .strict()
  .refine((trust) => trust.frozen === (trust.value === "relay"), {
    message: "frozen is true exactly at relay.",
  });

export const nodeSelfUpdateSchema = z
  .object({
    strategies: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
      .max(8)
      .refine((values) => new Set(values).size === values.length, "strategies are distinct"),
    instancesSurvive: z.boolean(),
    remote: z.enum(["allowed", "off"]),
  })
  .strict();
export const protocolVersionSchema = z.string().regex(/^\d{1,4}\.\d{1,4}$/);
export const helloCoreSchema = z.object({
  type: z.literal("hello"),
  id: relayIdSchema,
  protocolVersion: protocolVersionSchema,
  node: z
    .object({
      slug: nodeSlugSchema,
      /** Display label only (spoofable); normalized by the server. */
      hostname: z.string().max(1024).optional(),
      version: z.string().trim().min(1).max(80).optional(),
      identityPublicKey: p256PublicKeySchema,
      /** Signature over the `hello.challenge` statement with the identity key. */
      identitySignature: p256SignatureSchema,
      /** Browser-terminal key agreement key. */
      terminalPublicKey: p256PublicKeySchema,
      terminalIdentity: z
        .object({ publicKey: p256PublicKeySchema, signature: p256SignatureSchema })
        .strip()
        .optional(),
      /** Commit, install method and target triple. */
      build: nodeBuildSchema.strip(),
      /** Sent only when there is something to say (`wsl: true`). */
      environment: nodeEnvironmentSchema.strip().optional(),
    })
    .refine(
      (node) =>
        node.terminalIdentity === undefined ||
        node.terminalIdentity.publicKey === node.identityPublicKey,
      { message: "terminalIdentity.publicKey must equal identityPublicKey." },
    ),
  trust: nodeTrustStateSchema.strip(),
  features: z.object({ selfUpdate: nodeSelfUpdateSchema.strip() }),
});
export const agentUpdateFrameSchema = z
  .object({
    type: z.literal("agent.update"),
    updateId: base64Url16Schema,
    version: agentReleaseVersionSchema,
    artifactUrl: z
      .string()
      .max(2048)
      .refine(agentUpdateArtifactUrlAllowed, "https only (http to loopback for tests)."),
    sha256: sha256HexSchema,
    signature: z.string().min(1).max(4096).nullable(),
    force: z.boolean(),
    rollbackAfterSecs: z
      .number()
      .int()
      .min(AGENT_UPDATE_ROLLBACK_SECS_MIN)
      .max(AGENT_UPDATE_ROLLBACK_SECS_MAX),
  })
  .strict();

/**
 * The server stored how an update ended (server → node): the node stops reporting that end,
 * which it otherwise sends again after each `hello.ok`.
 */
export const agentUpdateAckFrameSchema = z
  .object({
    type: z.literal("agent.update.ack"),
    updateId: base64Url16Schema,
  })
  .strict();

/**
 * Where an update is (node → server). `confirmed` and `rolled_back` come from the binary that
 * runs after the restart, on a later session. `reason` exactly with `refused` and `failed`
 * (as the CLI's `frames.rs`). `detail` is node text (a manual command or a log
 * tail): stored and shown as plain text only.
 */
export const agentUpdateProgressFrameSchema = z
  .object({
    type: z.literal("agent.update.progress"),
    updateId: base64Url16Schema,
    phase: z.enum(AGENT_UPDATE_NODE_PHASES),
    reason: z.enum(AGENT_UPDATE_REASONS).optional(),
    detail: z
      .string()
      .refine(
        (detail) => Array.from(detail).length <= AGENT_UPDATE_DETAIL_MAX_CHARS,
        "detail is at most 4000 characters.",
      )
      .optional(),
    /**
     * With `refused` / `version_mismatch` only: the version the node could install instead (its
     * Homebrew tap's). The node checks its tap's version before installing, so a refusal
     * carrying it proves the node can be sent
     * that version ("Install anyway"). A value the node could not install (not a release
     * version as the node reads one) is dropped: no offer, the refusal itself still stored.
     */
    availableVersion: agentReleaseVersionSchema.optional().catch(undefined),
  })
  .strict()
  .refine(
    (frame) =>
      (frame.phase === "refused" || frame.phase === "failed") === (frame.reason !== undefined),
    { message: "A reason exactly for refused and failed." },
  )
  .refine(
    (frame) =>
      frame.availableVersion === undefined ||
      (frame.phase === "refused" && frame.reason === "version_mismatch"),
    { message: "availableVersion only with a version_mismatch refusal." },
  );

const RELAY_PROTOCOL_ERROR_CODES = [
  "upgrade_cli",
  "upgrade_server",
  "identity_mismatch",
  "access_denied",
  "malformed",
  "internal",
] as const;

export const helloChallengeSchema = z
  .object({
    type: z.literal("hello.challenge"),
    nonce: base64Url16Schema,
    /** Canonical public origin mixed into the hello identity statement. */
    origin: z.string().url().max(2048),
  })
  .strict();
export const helloOkSchema = z
  .object({
    type: z.literal("hello.ok"),
    id: relayIdSchema,
    protocolVersion: protocolVersionSchema,
    nodeId: rowIdSchema,
    /**
     * `expect`: a `runtime.define` diff follows before any job, so the node does not report
     * missing definitions yet. `none`: the node is Relay only, or nothing differs.
     */
    definitionSync: z.enum(["expect", "none"]),
    access: z.literal("update_only").optional(),
    serverProtocolVersion: protocolVersionSchema.optional(),
  })
  .strict()
  .refine((frame) => (frame.access === undefined) === (frame.serverProtocolVersion === undefined), {
    message: "Update-only access and serverProtocolVersion must be present together.",
  })
  .refine((frame) => frame.access === undefined || frame.definitionSync === "none", {
    message: "Update-only sessions do not sync definitions.",
  });
export const protocolErrorSchema = z
  .object({
    type: z.literal("protocol.error"),
    failure: z.literal("protocol_error"),
    code: z.enum(RELAY_PROTOCOL_ERROR_CODES),
    message: z.string().min(1).max(1000),
    supportedVersions: z.array(z.string().regex(/^\d{1,4}\.\d{1,4}$/)).max(8),
    requestId: relayIdSchema.optional(),
  })
  .strict();
export const heartbeatPongSchema = z
  .object({ type: z.literal("heartbeat.pong"), id: relayIdSchema, receivedAt: isoTimeSchema })
  .strict();
export const trustLowerSchema = z
  .object({ type: z.literal("trust.lower"), id: relayIdSchema, requestedAt: isoTimeSchema })
  .strict();
export const heartbeatSchema = z
  .object({ type: z.literal("heartbeat"), id: relayIdSchema, sentAt: isoTimeSchema.optional() })
  .strict();
export const nodeStateCoreSchema = z.object({
  type: z.literal("node.state"),
  trust: nodeTrustStateSchema.strip(),
  features: z.object({ selfUpdate: nodeSelfUpdateSchema.strip() }),
});

export const updateChannelNodeSchema = z.discriminatedUnion("type", [
  helloCoreSchema,
  heartbeatSchema,
  nodeStateCoreSchema,
  agentUpdateProgressFrameSchema,
]);
export const updateChannelServerSchema = z.discriminatedUnion("type", [
  helloChallengeSchema,
  helloOkSchema,
  protocolErrorSchema,
  heartbeatPongSchema,
  trustLowerSchema,
  agentUpdateFrameSchema,
  agentUpdateAckFrameSchema,
]);
export function updateOnlyHelloOk(
  id: string,
  nodeId: string,
  protocolVersion: string,
  serverProtocolVersion: string,
) {
  return helloOkSchema.parse({
    type: "hello.ok",
    id,
    nodeId,
    protocolVersion,
    serverProtocolVersion,
    access: "update_only",
    definitionSync: "none",
  });
}
