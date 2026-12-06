import { randomBytes } from "node:crypto";
import type { NodeFileServices } from "@ws-model-proxy/api/context";
import {
  type AgentAccess,
  agentHasScope,
  agentNodeAllowed,
} from "@ws-model-proxy/auth/agent-scopes";
import {
  FILE_BODY_MAX_BYTES,
  FILE_OP_DEADLINE_MS,
  type FileErrorCode,
  type FileOp,
  type FileOpResult,
  type FileRejectDetail,
  type FileRejectReason,
  type FileResultFrame,
  isMutatingFileOp,
} from "./file-protocol.js";
import { fileOpFrameSchema, type ServerToNodeControlFrame } from "./frames.js";
import {
  closeNodeAgentAccess,
  judgeNodeAgentAccess,
  type NodeAccessRefusal,
  type NodeAgentAccessVerdict,
  narrowOpenNodeAgentAccess,
  readNodeAgentAccess,
  revokeOpenNodeAgentAccess,
  revokeOpenNodeAgentAccessForUser,
} from "./node-access.js";
import { type NodeAuditKind, type NodeAuditOutcome, recordNodeAuditEvent } from "./node-audit.js";
import { encodeRelayServerControlMessage } from "./protocol.js";
import { relaySessionManager, type TrackedFileOp } from "./session-manager.js";

/**
 * Node file ops (relay 4.0): the server side of `file.op`. One request runs admission
 * (`node-access.ts`: FULL agent token, node at Full control, file roots configured), the
 * limits below, and then sends the frame; the node's `file.result` / `file.rejected` (and
 * `file.data` for a spilled text field) settles it. Ops are never queued, never retried, and
 * file content is never logged or persisted here. There are no supervised (person-confirmed)
 * file writes any more: a node at Relay only refuses every agent file op.
 */

// Limits are code constants, not env vars (the #88 precedent).
export const FILE_OPS_PER_MINUTE_PER_USER = 120;
export const FILE_MUTATIONS_PER_MINUTE_PER_USER = 30;
export const FILE_OPS_PER_NODE = 4;
export const FILE_OPS_PER_USER = 16;
/** The server deadline; the node's own budgets (search 25 s, hash 20 s) are shorter. */
export { FILE_OP_DEADLINE_MS } from "./file-protocol.js";

const RATE_WINDOW_MS = 60_000;
/** Advice for a `limit` caused by concurrency (an op is normally short). */
const CONCURRENCY_RETRY_AFTER_MS = 1_000;
/**
 * After an MCP abort the node drops the op without an answer, so its record (and
 * concurrency slot) is released after this grace, with an unknown outcome for a
 * mutation.
 */
const ABORT_GRACE_MS = 5_000;
/** A `file.op` control frame is at most 64 KiB (`RELAY_JSON_CONTROL_MAX_BYTES`). */
const FILE_OP_FRAME_MAX_BYTES = 64 * 1024;

type FileOpFrame = Extract<ServerToNodeControlFrame, { type: "file.op" }>;

export type FileOpErrorCode = NodeAccessRefusal | FileErrorCode;

export type FileOpFailure = {
  ok: false;
  code: FileOpErrorCode;
  detail?: FileRejectDetail;
  /** `limit`: when a retry can succeed. */
  retryAfterMs?: number;
  /** A mutating op whose result the server does not know: `file_stat` and compare etags. */
  outcome?: "unknown";
  /** `upgrade_wsmp`: the relay protocol the refused node spoke. */
  rejectedProtocolVersion?: string;
  /** `path_denied` by the server's root check: the node's file roots (absolute paths). */
  roots?: string[];
};

export type FileOpSuccess = {
  ok: true;
  op: FileOp;
  result: FileOpResult["result"];
};

export type FileOpOutcome = FileOpSuccess | FileOpFailure;

type FileOpRecord = TrackedFileOp & {
  audit: FileAudit;
  userId: string;
  tokenId: string;
  mutating: boolean;
  tokenExpiresAt: number | null;
  startedAt: number;
  settled: boolean;
  /** The caller stopped waiting (MCP abort); the record stays until the node answers or the deadline. */
  callerGone: boolean;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  /** Removes the caller's AbortSignal listener when the op settles. */
  abortCleanup: (() => void) | null;
  /** A `file.result` whose text field follows as `file.data`. */
  awaitingData: FileResultFrame | null;
  resolve(outcome: FileOpOutcome): void;
};

const pendingById = new Map<string, FileOpRecord>();

// ---------------------------------------------------------------------------
// Rate limiter: a sliding one-minute window per user, in process (one replica
// is the supported topology, like the other MCP limiters).

const opTimesByUser = new Map<string, number[]>();
const mutationTimesByUser = new Map<string, number[]>();

function prune(times: number[], now: number): number[] {
  const cutoff = now - RATE_WINDOW_MS;
  let first = 0;
  while (first < times.length && (times[first] ?? 0) <= cutoff) first += 1;
  return first === 0 ? times : times.slice(first);
}

function windowFor(map: Map<string, number[]>, userId: string, now: number): number[] {
  const times = prune(map.get(userId) ?? [], now);
  if (times.length === 0) map.delete(userId);
  else map.set(userId, times);
  return times;
}

/** Charges one op to the user's budget, or says when to retry. */
function takeRateSlot(
  userId: string,
  mutating: boolean,
  now: number,
): { ok: true } | { ok: false; retryAfterMs: number } {
  const ops = windowFor(opTimesByUser, userId, now);
  const mutations = windowFor(mutationTimesByUser, userId, now);
  const retryAfter = (times: number[]) => Math.max(1, (times[0] ?? now) + RATE_WINDOW_MS - now);
  if (ops.length >= FILE_OPS_PER_MINUTE_PER_USER) {
    return { ok: false, retryAfterMs: retryAfter(ops) };
  }
  if (mutating && mutations.length >= FILE_MUTATIONS_PER_MINUTE_PER_USER) {
    return { ok: false, retryAfterMs: retryAfter(mutations) };
  }
  opTimesByUser.set(userId, [...ops, now]);
  if (mutating) mutationTimesByUser.set(userId, [...mutations, now]);
  return { ok: true };
}

/** Gives back the slot of an op that was never sent (nothing reached the node). */
function refundRateSlot(userId: string, mutating: boolean, at: number): void {
  for (const map of mutating ? [opTimesByUser, mutationTimesByUser] : [opTimesByUser]) {
    const times = map.get(userId);
    if (!times) continue;
    const index = times.lastIndexOf(at);
    if (index >= 0) times.splice(index, 1);
    if (times.length === 0) map.delete(userId);
  }
}

function pendingCounts(userId: string, nodeId: string): { user: number; node: number } {
  let user = 0;
  let node = 0;
  for (const record of pendingById.values()) {
    if (record.userId !== userId) continue;
    user += 1;
    if (record.nodeId === nodeId) node += 1;
  }
  return { user, node };
}

// ---------------------------------------------------------------------------
// Audit (NodeAuditEvent). Metadata only: the kind, the requested path, the etag
// the caller expected and the etag or size the result carries, the byte count
// of a write, the outcome and a stable reason code. Never content, diffs or
// masked text. Every op that reaches `runFileOp` is recorded exactly once:
// refusals before dispatch by `runFileOp` itself, dispatched ops by `settle`.

const FILE_AUDIT_KINDS: Readonly<Record<FileOp, NodeAuditKind>> = {
  read: "file_read",
  stat: "file_stat",
  list: "file_list",
  search: "file_search",
  edit: "file_edit",
  write: "file_write",
  rename: "file_rename",
  mkdir: "file_mkdir",
  delete: "file_delete",
};

/**
 * The node id an event names before admission resolved the caller's `nodeId` to one of their
 * own nodes (caller-supplied text is never stored as a node id).
 */
export const NODE_AUDIT_UNKNOWN_NODE = "unknown";

type FileAudit = {
  userId: string;
  tokenId: string;
  /** Which credential `tokenId` names: an agent token or an OAuth grant. */
  credentialKind: FileOpCredentialKind;
  nodeId: string;
  kind: NodeAuditKind;
  path: string;
  etagBefore: string | null;
  bytes: number | null;
  startedAt: Date;
  /** The admission verdict resolved `nodeId` to one of the caller's own nodes. */
  nodeVerified: boolean;
  /** The op was registered: `settle` records it. */
  registered: boolean;
  recorded: boolean;
  op: FileOp;
};

function stringField(source: unknown, key: string): string | null {
  if (source === null || typeof source !== "object") return null;
  const value: unknown = Reflect.get(source, key);
  return typeof value === "string" ? value : null;
}

/** The path an event names: a rename's `from -> to`, `path`, `root` or the first of `paths`. */
function auditPathOf(args: unknown): string {
  // A rename names both ends: where a file went matters as much as where it came from.
  const from = stringField(args, "from");
  const to = stringField(args, "to");
  if (from !== null && to !== null) return `${from} -> ${to}`;
  const direct =
    stringField(args, "path") ?? stringField(args, "root") ?? stringField(args, "from");
  if (direct !== null) return direct;
  if (args !== null && typeof args === "object") {
    const paths: unknown = Reflect.get(args, "paths");
    if (Array.isArray(paths) && typeof paths[0] === "string") return paths[0];
  }
  return "";
}

function newFileAudit(input: RunFileOpInput): FileAudit {
  return {
    userId: input.userId,
    tokenId: input.tokenId,
    credentialKind: input.credentialKind ?? "agent_token",
    nodeId: input.nodeId,
    kind: FILE_AUDIT_KINDS[input.op],
    path: auditPathOf(input.args),
    etagBefore: stringField(input.args, "expectedEtag"),
    bytes: input.op === "write" && input.body ? input.body.byteLength : null,
    startedAt: new Date(),
    nodeVerified: false,
    registered: false,
    recorded: false,
    op: input.op,
  };
}

/** Codes of an op that started or was refused by the server's own state, not by the file. */
const CANCELLED_CODES: ReadonlySet<string> = new Set([
  "cancelled",
  "timeout",
  "node_offline",
  "token_inactive",
]);

function auditOutcomeOf(
  audit: FileAudit,
  outcome: FileOpOutcome,
): { outcome: NodeAuditOutcome; reason: string | null } {
  if (outcome.ok) return { outcome: "completed", reason: null };
  if (outcome.outcome === "unknown") return { outcome: "unknown", reason: outcome.code };
  if (!audit.registered) return { outcome: "refused", reason: outcome.code };
  if (NODE_ANSWERED.has(outcome)) {
    // The node answered: its trust/root/load refusals ran nothing, its own `cancelled` is a
    // cancellation, everything else (including its own timeout) is a failure of the op.
    if (REFUSED_BY_NODE_CODES.has(outcome.code)) {
      return { outcome: "refused", reason: outcome.code };
    }
    return {
      outcome: outcome.code === "cancelled" ? "cancelled" : "failed",
      reason: outcome.code,
    };
  }
  return {
    outcome: CANCELLED_CODES.has(outcome.code) ? "cancelled" : "failed",
    reason: outcome.code,
  };
}

/**
 * A request refused before `runFileOp` (an input the relay cannot carry, or a node the
 * procedure found Relay only): recorded as a refusal with `reason` (default
 * `invalid_input`). Unless the caller verified that `nodeId` is one of the user's own nodes
 * (`nodeVerified`), the row stores {@link NODE_AUDIT_UNKNOWN_NODE}.
 */
export function auditRefusedFileInput(input: {
  userId: string;
  tokenId: string;
  credentialKind?: FileOpCredentialKind;
  nodeId: string;
  op: FileOp;
  args: unknown;
  reason?: "invalid_input" | "trust_relay";
  nodeVerified?: boolean;
}): void {
  const audit = newFileAudit({ ...input, expiresAt: null });
  audit.nodeVerified = input.nodeVerified === true;
  recordFileAudit(audit, { ok: false, code: input.reason ?? "invalid_input" });
}

/** The ONE call site of `recordNodeAuditEvent` for file ops. Never throws. */
function recordFileAudit(audit: FileAudit, outcome: FileOpOutcome): void {
  if (audit.recorded) return;
  audit.recorded = true;
  const { outcome: auditOutcome, reason } = auditOutcomeOf(audit, outcome);
  let etagAfter: string | null = null;
  let bytes = audit.bytes;
  if (outcome.ok) {
    etagAfter = stringField(outcome.result, "etag");
    const size: unknown = Reflect.get(outcome.result, "size");
    const sized = audit.kind === "file_write" || audit.kind === "file_read";
    if (bytes === null && sized && typeof size === "number") bytes = size;
  }
  recordNodeAuditEvent({
    userId: audit.userId,
    nodeId: audit.nodeVerified ? audit.nodeId : NODE_AUDIT_UNKNOWN_NODE,
    actor: "AGENT",
    agentTokenId: audit.credentialKind === "agent_token" ? audit.tokenId : null,
    mcpGrantId: audit.credentialKind === "oauth_grant" ? audit.tokenId : null,
    kind: audit.kind,
    // The row's subject is never empty (a CHECK): an input without a path says so.
    subject: audit.path === "" ? "(no path)" : audit.path,
    etagBefore: audit.etagBefore,
    etagAfter,
    bytes,
    outcome: auditOutcome,
    reason,
    startedAt: audit.startedAt,
    finishedAt: new Date(),
  });
}

// ---------------------------------------------------------------------------
// The single settle point. Every path that ends an op (result, rejection,
// timeout, session loss, revoke, malformed answer) goes through here exactly
// once.

function settle(record: FileOpRecord, outcome: FileOpOutcome): void {
  if (record.settled) return;
  record.settled = true;
  if (record.deadlineTimer) clearTimeout(record.deadlineTimer);
  record.deadlineTimer = null;
  record.abortCleanup?.();
  record.abortCleanup = null;
  pendingById.delete(record.opId);
  relaySessionManager.forgetFileOp(record.nodeId, record.opId);
  recordFileAudit(record.audit, outcome);
  record.resolve(outcome);
}

/**
 * A failure the SERVER produced (timeout, session loss, revoke, malformed
 * answer): for a mutating op the result is unknown, because the node may have
 * committed before it stopped.
 */
function serverFailure(record: FileOpRecord, code: FileOpErrorCode): FileOpFailure {
  return { ok: false, code, ...(record.mutating ? { outcome: "unknown" as const } : {}) };
}

/** Failures the node itself answered with (rather than the server ending the op), for the audit. */
const NODE_ANSWERED = new WeakSet<object>();

/** The node's own trust/root/load and filesystem safety refusals: nothing changed. */
const REFUSED_BY_NODE_CODES: ReadonlySet<string> = new Set([
  "unsupported",
  "unsafe_filesystem",
  "limit",
  "trust_relay",
  "no_roots",
]);

function nodeAnswered<T extends FileOpFailure>(failure: T): T {
  NODE_ANSWERED.add(failure);
  return failure;
}

function rejectionFailure(
  reason: FileRejectReason,
  detail: FileRejectDetail | undefined,
  mutating: boolean,
  ambiguousNotFound: boolean,
): FileOpFailure {
  // The node's own refusals are definitive (nothing was committed), with one
  // exception: after its commit point the file library can still fail (a
  // directory sync, a post-rename check) and the CLI cannot send a result that
  // is too big. For a mutation those two say nothing about whether the change
  // was made, so the outcome is unknown and the agent must file_stat first.
  // Ops whose cleanup runs after the commit can also fail with `not_found`
  // (the source vanished): for rename and delete that code is ambiguous.
  // A failed exchange undo reported as a `replaced` conflict keeps the same
  // conservative mapping; `uncertain_outcome` carries the recovery locations.
  const replacedConflict = reason === "conflict" && detail?.currentEtag === "replaced";
  if (
    mutating &&
    (reason === "io_error" ||
      reason === "uncertain_outcome" ||
      replacedConflict ||
      (ambiguousNotFound && reason === "not_found"))
  ) {
    return nodeAnswered({
      ok: false,
      code: reason,
      outcome: "unknown",
      ...(reason === "uncertain_outcome" && detail ? { detail } : {}),
    });
  }
  if (reason === "bad_frame") return nodeAnswered({ ok: false, code: "io_error" });
  return nodeAnswered({ ok: false, code: reason, ...(detail ? { detail } : {}) });
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** A `file.result` whose spilled text arrived (or never spilled): validate and settle. */
function finishResult(record: FileOpRecord, frame: FileResultFrame, spilled: string | null) {
  if (frame.op !== record.op) {
    settle(record, serverFailure(record, "io_error"));
    return;
  }
  // An answer that lands after the credential expired is not delivered.
  if (record.tokenExpiresAt !== null && Date.now() >= record.tokenExpiresAt) {
    settle(record, serverFailure(record, "token_inactive"));
    return;
  }
  const result = { ...frame.result };
  if (frame.dataField !== undefined && spilled !== null) result[frame.dataField] = spilled;
  settle(record, { ok: true, op: record.op, result: result as FileOpResult["result"] });
}

function newRecord(input: {
  audit: FileAudit;
  opId: string;
  userId: string;
  tokenId: string;
  nodeId: string;
  op: FileOp;
  tokenExpiresAt: number | null;
  resolve: (outcome: FileOpOutcome) => void;
}): FileOpRecord {
  const record: FileOpRecord = {
    audit: input.audit,
    opId: input.opId,
    nodeId: input.nodeId,
    op: input.op,
    userId: input.userId,
    tokenId: input.tokenId,
    mutating: isMutatingFileOp(input.op),
    tokenExpiresAt: input.tokenExpiresAt,
    startedAt: Date.now(),
    settled: false,
    callerGone: false,
    deadlineTimer: null,
    abortCleanup: null,
    awaitingData: null,
    resolve: input.resolve,
    markResult(frame) {
      if (record.settled || record.awaitingData) return;
      if (frame.dataField === undefined) {
        finishResult(record, frame, null);
        return;
      }
      // The text follows as file.data; the deadline keeps running.
      record.awaitingData = frame;
    },
    markData(body) {
      const frame = record.awaitingData;
      if (record.settled || !frame) return;
      record.awaitingData = null;
      if (frame.bodyBytes === undefined || body.byteLength !== frame.bodyBytes) {
        settle(record, serverFailure(record, "io_error"));
        return;
      }
      let text: string;
      try {
        text = utf8.decode(body);
      } catch {
        settle(record, serverFailure(record, "io_error"));
        return;
      }
      finishResult(record, frame, text);
    },
    markRejected(reason, detail) {
      settle(
        record,
        rejectionFailure(
          reason,
          detail,
          record.mutating,
          record.op === "rename" || record.op === "delete",
        ),
      );
    },
    markMalformed() {
      settle(record, serverFailure(record, "io_error"));
    },
    markLost(cause) {
      settle(record, serverFailure(record, cause));
    },
  };
  return record;
}

export type FileOpCredentialKind = "agent_token" | "oauth_grant";

export type RunFileOpInput = {
  userId: string;
  /** The agent token id, or the OAuth grant id when `credentialKind` is "oauth_grant". */
  tokenId: string;
  credentialKind?: FileOpCredentialKind;
  expiresAt: Date | null;
  nodeId: string;
  op: FileOp;
  /** The relay args for `op` (a write's content is `body`, not in the args). */
  args: unknown;
  /** Write content bytes (at most 1 MiB); required for `write`, absent otherwise. */
  body?: Uint8Array;
  signal?: AbortSignal;
};

function invalid(): FileOpFailure {
  return { ok: false, code: "invalid_input" };
}

/** Every path a (strictly parsed) `file.op` names. */
function requestedPaths(frame: FileOpFrame): string[] {
  switch (frame.op) {
    case "stat":
      return frame.args.paths;
    case "search":
      return [frame.args.root];
    case "rename":
      return [frame.args.from, frame.args.to];
    default:
      return [frame.args.path];
  }
}

/** The `/`-separated components of an absolute path, or null (relative, `~`, `.` or `..`). */
function absoluteComponents(path: string): string[] | null {
  if (!path.startsWith("/") || path.includes("\0")) return null;
  const parts = path.split("/").filter((part) => part !== "");
  if (parts.some((part) => part === "." || part === "..")) return null;
  return parts;
}

/**
 * Whether `path` is lexically a file root or beneath one, component by component. The roots
 * are the node's canonical absolute directories (`wsmp config set-file-roots`); a `~/` path,
 * a relative path or any `.`/`..` component is refused here, before anything is sent.
 */
function underFileRoots(path: string, roots: readonly string[]): boolean {
  const target = absoluteComponents(path);
  if (target === null) return false;
  return roots.some((root) => {
    const base = absoluteComponents(root);
    if (base === null || base.length === 0 || base.length > target.length) return false;
    return base.every((part, index) => target[index] === part);
  });
}

/**
 * Run one file op on a node and wait for its outcome. Checks run in the admission order
 * (token, node, owner, trust, live node and roots), then the input and the limits; the frame
 * is sent in the same synchronous step that registers the op (nothing awaits between the
 * admission verdict and the dispatch).
 */
export async function runFileOp(input: RunFileOpInput): Promise<FileOpOutcome> {
  const audit = newFileAudit(input);
  let outcome: FileOpOutcome;
  try {
    outcome = await runFileOpChecked(input, audit);
  } catch (error) {
    recordFileAudit(audit, { ok: false, code: "io_error" });
    throw error;
  }
  // Refused before dispatch: no record exists, so record it here. A registered
  // op is recorded by `settle` (possibly after this caller already got its answer).
  if (!audit.registered) recordFileAudit(audit, outcome);
  return outcome;
}

async function runFileOpChecked(input: RunFileOpInput, audit: FileAudit): Promise<FileOpOutcome> {
  const mutating = isMutatingFileOp(input.op);
  if (input.signal?.aborted) return { ok: false, code: "cancelled" };

  const reads = await readNodeAgentAccess(
    {
      userId: input.userId,
      tokenId: input.tokenId,
      credentialKind: input.credentialKind ?? "agent_token",
      expiresAt: input.expiresAt,
      nodeId: input.nodeId,
    },
    mutating ? "file_write" : "file_read",
  );
  // Never start new work for an aborted request.
  if (input.signal?.aborted) {
    closeNodeAgentAccess(reads);
    return { ok: false, code: "cancelled" };
  }
  const verdict: NodeAgentAccessVerdict = judgeNodeAgentAccess(
    reads,
    mutating ? "file_write" : "file_read",
  );
  // From the verdict to the dispatch nothing awaits (see `Admission` in node-access.ts).
  // The verdict resolved the node to one of the caller's own unless it said the node is
  // unknown or the token/owner is out (checked before ownership).
  audit.nodeVerified =
    verdict.ok || (verdict.error !== "unknown_node" && verdict.error !== "token_inactive");
  if (!verdict.ok) {
    return {
      ok: false,
      code: verdict.error,
      ...(verdict.rejectedProtocolVersion
        ? { rejectedProtocolVersion: verdict.rejectedProtocolVersion }
        : {}),
    };
  }

  // Input: the strict relay frame, the 64 KiB control-frame cap, well-formed text.
  const opId = randomBytes(16).toString("base64url");
  if (mutating && input.op === "write") {
    if (!input.body || input.body.byteLength > FILE_BODY_MAX_BYTES) return invalid();
  } else if (input.body !== undefined) {
    return invalid();
  }
  const parsed = fileOpFrameSchema.safeParse({
    type: "file.op",
    opId,
    op: input.op,
    args: input.args,
    ...(input.op === "write" ? { bodyBytes: input.body?.byteLength ?? 0 } : {}),
  });
  if (!parsed.success) return invalid();
  const frame: FileOpFrame = parsed.data;
  try {
    if (
      new TextEncoder().encode(encodeRelayServerControlMessage(frame)).byteLength >
      FILE_OP_FRAME_MAX_BYTES
    ) {
      return invalid();
    }
  } catch {
    return invalid();
  }
  // Every path the op names must lie under one of the live session's file roots. The node
  // resolves and checks them again (symlinks, its deny list); this check never relies on it.
  if (!requestedPaths(frame).every((path) => underFileRoots(path, verdict.fileRoots ?? []))) {
    return { ok: false, code: "path_denied", roots: [...(verdict.fileRoots ?? [])] };
  }

  const counts = pendingCounts(input.userId, input.nodeId);
  if (counts.node >= FILE_OPS_PER_NODE || counts.user >= FILE_OPS_PER_USER) {
    return { ok: false, code: "limit", retryAfterMs: CONCURRENCY_RETRY_AFTER_MS };
  }
  const slotAt = Date.now();
  const slot = takeRateSlot(input.userId, mutating, slotAt);
  if (!slot.ok) return { ok: false, code: "limit", retryAfterMs: slot.retryAfterMs };

  return await new Promise<FileOpOutcome>((resolve) => {
    const record = newRecord({
      audit,
      opId,
      userId: input.userId,
      tokenId: input.tokenId,
      nodeId: input.nodeId,
      op: input.op,
      // The earliest expiry the credential carries (its row and the one it was admitted with).
      tokenExpiresAt: [verdict.token.expiresAt, input.expiresAt]
        .filter((date): date is Date => date !== null)
        .reduce<number | null>(
          (earliest, date) =>
            earliest === null ? date.getTime() : Math.min(earliest, date.getTime()),
          null,
        ),
      resolve,
    });
    pendingById.set(opId, record);
    audit.registered = true;
    let dispatched = false;
    try {
      dispatched = relaySessionManager.dispatchFileOp(record, frame, input.body);
    } catch {
      dispatched = false;
    }
    if (!dispatched) {
      // Nothing was sent, so the node will never answer: drop the record from both maps the
      // dispatch could have filled (a send throw leaves the session entry behind) and resolve
      // without an unknown outcome.
      pendingById.delete(opId);
      record.settled = true;
      audit.registered = false;
      refundRateSlot(input.userId, mutating, slotAt);
      relaySessionManager.forgetFileOp(record.nodeId, opId);
      resolve({ ok: false, code: "node_offline" });
      return;
    }
    // The op ends at its deadline, or at the credential's expiry if that is
    // sooner: an expiring token keeps no authority until the minute sweep.
    const untilExpiry =
      record.tokenExpiresAt === null ? Infinity : record.tokenExpiresAt - Date.now();
    const expiresFirst = untilExpiry < FILE_OP_DEADLINE_MS;
    record.deadlineTimer = setTimeout(
      () => {
        relaySessionManager.dispatchFileCancel(record.nodeId, record.opId);
        settle(record, serverFailure(record, expiresFirst ? "token_inactive" : "timeout"));
      },
      expiresFirst ? Math.max(0, untilExpiry) : FILE_OP_DEADLINE_MS,
    );
    record.deadlineTimer.unref?.();
    const onAbort = () => {
      if (record.settled) return;
      // An MCP abort sends file.cancel and returns cancelled. The node honors it
      // before the commit point of a mutation, so a mutating caller learns the
      // outcome is unknown. The record stays until the node answers or the
      // deadline, so the concurrency slot is honest.
      record.callerGone = true;
      relaySessionManager.dispatchFileCancel(record.nodeId, record.opId);
      resolve(serverFailure(record, "cancelled"));
      if (record.deadlineTimer) clearTimeout(record.deadlineTimer);
      record.deadlineTimer = setTimeout(
        () => settle(record, serverFailure(record, "cancelled")),
        ABORT_GRACE_MS,
      );
      record.deadlineTimer.unref?.();
    };
    if (input.signal?.aborted) onAbort();
    else if (input.signal) {
      const signal = input.signal;
      signal.addEventListener("abort", onAbort, { once: true });
      record.abortCleanup = () => signal.removeEventListener("abort", onAbort);
    }
  });
}

/** The ONE sweep behind the token and user cancels: every matching record ends `token_inactive`. */
function cancelFileOpsWhere(matches: (record: FileOpRecord) => boolean): void {
  for (const record of [...pendingById.values()]) {
    if (!matches(record)) continue;
    relaySessionManager.dispatchFileCancel(record.nodeId, record.opId);
    settle(record, serverFailure(record, "token_inactive"));
  }
}

/** Cancel the in-flight file ops of a revoked or narrowed token, and refuse ops still in admission. */
export function cancelFileOpsForToken(tokenId: string): void {
  revokeOpenNodeAgentAccess(tokenId);
  cancelFileOpsWhere((record) => record.tokenId === tokenId);
}

/** End only file work outside the credential's new access. */
export function cancelFileOpsForNarrowedCredential(tokenId: string, access: AgentAccess): void {
  narrowOpenNodeAgentAccess(tokenId, access);
  cancelFileOpsWhere(
    (record) =>
      record.tokenId === tokenId &&
      (!agentHasScope(access, "files") || !agentNodeAllowed(access, record.nodeId)),
  );
}

/**
 * A user was banned: cancel every in-flight file op they own (any token, any
 * node) and refuse ops still in admission. Mutating ops end with an
 * unknown outcome like any other server-side cancel (`serverFailure`).
 */
export function cancelFileOpsForUser(userId: string): void {
  revokeOpenNodeAgentAccessForUser(userId);
  cancelFileOpsWhere((record) => record.userId === userId);
}

/** Expired tokens end their in-flight ops; also drops rate-limit windows that have emptied. */
export function sweepExpiredFileOps(now = Date.now()): number {
  let swept = 0;
  for (const record of [...pendingById.values()]) {
    if (record.tokenExpiresAt === null || record.tokenExpiresAt > now) continue;
    relaySessionManager.dispatchFileCancel(record.nodeId, record.opId);
    settle(record, serverFailure(record, "token_inactive"));
    swept += 1;
  }
  for (const map of [opTimesByUser, mutationTimesByUser]) {
    for (const userId of [...map.keys()]) windowFor(map, userId, now);
  }
  return swept;
}

/** Test isolation. Production callers must not drop in-flight ops. */
export function resetFileOpsForTests(): void {
  for (const record of pendingById.values()) {
    if (record.deadlineTimer) clearTimeout(record.deadlineTimer);
  }
  pendingById.clear();
  opTimesByUser.clear();
  mutationTimesByUser.clear();
}

/** `Context.services.nodeFiles`: the `nodes.files.*` procedures' way to the relay. */
export const nodeFileServices: NodeFileServices = {
  async run(input) {
    const outcome = await runFileOp({
      userId: input.userId,
      tokenId: input.credential.id,
      credentialKind: input.credential.kind,
      // The credential's own row carries its expiry; admission reads it.
      expiresAt: null,
      nodeId: input.nodeId,
      op: input.op,
      args: input.args,
      ...(input.body ? { body: input.body } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (outcome.ok) return { ok: true, result: { ...outcome.result } };
    return {
      ok: false,
      code: outcome.code,
      ...(outcome.detail ? { detail: { ...outcome.detail } } : {}),
      ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
      ...(outcome.outcome ? { outcome: outcome.outcome } : {}),
      ...(outcome.roots ? { roots: outcome.roots } : {}),
    };
  },
  auditRefused(input) {
    auditRefusedFileInput({
      userId: input.userId,
      tokenId: input.credential.id,
      credentialKind: input.credential.kind,
      nodeId: input.nodeId,
      op: input.op,
      args: input.args,
      reason: input.reason,
      // The procedure looked the node up under the caller before refusing.
      nodeVerified: true,
    });
  },
};
