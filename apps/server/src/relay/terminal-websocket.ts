import { randomBytes, randomUUID } from "node:crypto";
import { upgradeWebSocket, type WebSocketLike } from "@hono/node-server";
import {
  NODE_NEEDS_UPDATE_MESSAGE,
  NODE_UPDATE_ACCESS_SELECT,
  type NodeUpdateAccessRow,
  nodeUpdateOnly,
} from "@ws-model-proxy/api/lib/node-update-access";
import type { Session } from "@ws-model-proxy/auth";
import { isForceTwoFactorRequired } from "@ws-model-proxy/auth/force-two-factor-policy";
import type { SessionEndCause } from "@ws-model-proxy/auth/session-ended-listeners";
import {
  TERMINAL_BROWSER_BINARY_LIMIT,
  TERMINAL_BROWSER_BINARY_WINDOW_MS,
  TERMINAL_BROWSER_JSON_LIMIT,
  TERMINAL_BROWSER_JSON_WINDOW_MS,
  TERMINAL_BROWSER_TEXT_PENDING_LIMIT,
} from "@ws-model-proxy/config/terminal-socket-policy";
import prisma from "@ws-model-proxy/db";
import { userCredentialAccessBlocked } from "@ws-model-proxy/db/user-deletion-access";
import { env } from "@ws-model-proxy/env/server";
import type { Context, MiddlewareHandler } from "hono";
import type { WSContext, WSEvents } from "hono/ws";
import { z } from "zod";
import { hasExpectedBrowserIdentity, rejectBrowserIdentity } from "../browser-socket-identity.js";
import { resolveClientIp } from "../client-ip.js";
import { createRateLimiterMiddleware, rpcLimiter } from "../rate-limit.js";
import { sessionMiddleware } from "../session-middleware.js";
import {
  base64Url16Schema as base64Url16ByteSchema,
  p256PublicKeySchema as uncompressedP256PublicKeySchema,
} from "./frames.js";
import { recordNodeAuditEvent } from "./node-audit.js";
import { nodeOwnerMatches } from "./node-owner.js";
import { encodeRelayBinaryFrame, parseRelayBinaryFrame } from "./protocol.js";
import {
  type LiveNodeState,
  type RelaySocket,
  registerTerminalBridge,
  relaySessionManager,
  type TerminalLifecycleEvent,
  terminalLimitReached,
} from "./session-manager.js";
import { settleSocketHandler } from "./socket-handler.js";
import {
  TERMINAL_TICKET_PATTERN,
  type TerminalTicketStore,
  terminalTicketStore,
} from "./terminal-tickets.js";

const BROWSER_BUFFER_DETACH_BYTES = 4 * 1024 * 1024;

/**
 * A browser socket whose outbound buffer is past this when the relay sends it
 * a JSON frame is closed with {@link BROWSER_BACKPRESSURE_CLOSE}: the browser
 * is not reading, and dropping a control frame would desynchronize it. Above
 * the sealed-output detach threshold, so a slow viewer is first detached from
 * its terminals (and keeps its socket) before it is closed.
 */
const BROWSER_BUFFER_CLOSE_BYTES = 8 * 1024 * 1024;
/** 1013 "try again later": the browser reconnects with backoff and re-lists. */
const BROWSER_BACKPRESSURE_CLOSE = { code: 1013, reason: "slow_consumer" } as const;
/**
 * Detach frames one socket may have queued past the pending cap or the rate
 * window. A detach is never refused while it fits: dropping one would leave
 * the viewer attached on the relay. A conforming browser has one detach per
 * tab at most, so only a non-conforming client reaches this bound.
 */
const BROWSER_DETACH_OVERFLOW_LIMIT = 64;
const BROWSER_JSON_MAX_BYTES = 64 * 1024;
const BROWSER_JSON_LIMIT = TERMINAL_BROWSER_JSON_LIMIT;
const BROWSER_JSON_WINDOW_MS = TERMINAL_BROWSER_JSON_WINDOW_MS;
/**
 * Accepted text frames a browser may have waiting or running at once. A slow
 * database lookup must not let one socket pile up work; a frame past this is
 * answered `rate_limited` unread and the accepted ones run on. Not below the
 * browser's per-window budget, so a conforming burst always fits
 * (TERMINAL_BROWSER_TEXT_PENDING_LIMIT).
 */
const BROWSER_TEXT_QUEUE_LIMIT = TERMINAL_BROWSER_TEXT_PENDING_LIMIT;
/** Per terminal tab. Key repeat runs at about 30 frames per second. */
const BROWSER_BINARY_LIMIT = TERMINAL_BROWSER_BINARY_LIMIT;
/** Per terminal, across every viewer, so many tabs cannot multiply the CLI's input load. */
const TERMINAL_BINARY_LIMIT = 600;
const BROWSER_BINARY_WINDOW_MS = TERMINAL_BROWSER_BINARY_WINDOW_MS;
/** Limiter bucket for frames that do not name a terminal. */
const INVALID_BINARY_KEY = "";
/**
 * A refused text frame this small is read for its `requestId` and
 * `terminalId`, so the refusal answers that frame. Every schema-valid frame
 * fits (the largest, an `open` with a browser identity, is under 1.5 KiB);
 * reading it costs about as much as the error frame sent back.
 */
const BROWSER_JSON_ECHO_MAX_BYTES = 4096;

/**
 * Client-chosen, echoed by every answer the relay gives that frame directly
 * (`terminals` to a list, `opening`, `attaching`, `closed`, `detached` self,
 * and every error, including a rate-limit
 * or validation refusal), so the browser can tell which of its frames an
 * answer is for. Later events about a terminal (`pending`, `opened`,
 * `attached`, `rejected`, `exit`, pushes) are not answers to one frame and
 * carry none.
 */
const browserRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const browserIdentitySchema = z
  .object({
    publicKey: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/),
    signature: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,512}$/)
      .optional(),
  })
  .strict();

const requestIdField = { requestId: browserRequestIdSchema.optional() };

const browserClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("list"), ...requestIdField }).strict(),
  z
    .object({
      type: z.literal("open"),
      ...requestIdField,
      /**
       * A one-use ticket from `nodes.terminals.openTicket` / `nodes.queued.run`: it names the
       * node and the terminal id, for this user and this Better Auth session only.
       */
      ticket: z.string().regex(TERMINAL_TICKET_PATTERN),
      cols: z.number().int().min(1).max(1000),
      rows: z.number().int().min(1).max(1000),
      publicKey: uncompressedP256PublicKeySchema,
      nonce: base64Url16ByteSchema,
      identity: browserIdentitySchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("auth"),
      ...requestIdField,
      terminalId: base64Url16ByteSchema,
      signature: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/),
    })
    .strict(),
  z
    .object({
      type: z.literal("attach"),
      ...requestIdField,
      terminalId: base64Url16ByteSchema,
      publicKey: uncompressedP256PublicKeySchema,
      nonce: base64Url16ByteSchema,
      identity: browserIdentitySchema.optional(),
    })
    .strict(),
  z
    .object({ type: z.literal("close"), ...requestIdField, terminalId: base64Url16ByteSchema })
    .strict(),
  z
    .object({ type: z.literal("detach"), ...requestIdField, terminalId: base64Url16ByteSchema })
    .strict(),
]);

/** What an answer to one browser frame names, so the browser can match it. */
type FrameRef = { terminalId?: string; requestId?: string };

/** The well-formed `terminalId` and `requestId` of a parsed frame, if any. */
function frameRefOf(parsed: unknown): FrameRef {
  if (typeof parsed !== "object" || parsed === null) return {};
  const record = parsed as Record<string, unknown>;
  const terminalId = base64Url16ByteSchema.safeParse(record.terminalId);
  const requestId = browserRequestIdSchema.safeParse(record.requestId);
  return {
    ...(terminalId.success ? { terminalId: terminalId.data } : {}),
    ...(requestId.success ? { requestId: requestId.data } : {}),
  };
}

/**
 * True for a well-formed `detach` frame. Read only for a frame about to be
 * refused, and bounded in size like {@link rawFrameRef}.
 */
function isDetachFrame(frame: string): boolean {
  if (frame.length > BROWSER_JSON_ECHO_MAX_BYTES) return false;
  try {
    const parsed = browserClientMessageSchema.safeParse(JSON.parse(frame));
    return parsed.success && parsed.data.type === "detach";
  } catch {
    return false;
  }
}

/**
 * The hub's clock for rate windows. Monotonic, so a wall-clock step (NTP,
 * a VM resume, an operator setting the date) cannot open or close a window.
 */
function monotonicNow(): number {
  return performance.now();
}

/** `frameRefOf` for a raw frame refused before parsing; bounded in size. */
function rawFrameRef(frame: string): FrameRef {
  if (frame.length > BROWSER_JSON_ECHO_MAX_BYTES) return {};
  try {
    return frameRefOf(JSON.parse(frame));
  } catch {
    return {};
  }
}

export type TerminalAvailabilityReason =
  | "ok"
  | "not_granted"
  | "device_disabled"
  | "cli_too_old"
  | "unsupported"
  | "offline";

type TerminalErrorCode =
  | TerminalAvailabilityReason
  | "not_found"
  | "limit"
  | "invalid"
  | "rate_limited"
  | "input_dropped"
  /** The open's ticket is unknown, used, expired, or another user's or session's. */
  | "ticket_invalid";

type BrowserConn = {
  id: string;
  socket: RelaySocket;
  userId: string;
  sessionId: string;
  /**
   * The admin acting through an impersonation session (Better Auth
   * `session.impersonatedBy`), or null. Revoking that admin closes this
   * connection too.
   */
  impersonatedBy: string | null;
  /**
   * False from registration until the admission read passed
   * ({@link admitBrowserConnection}). A pending connection is revocable like
   * an admitted one, but no frame of it runs and nothing is pushed to it.
   */
  admitted: boolean;
  /** Settles once admission ends (admitted, refused or forgotten). */
  admission: { promise: Promise<void>; settle: () => void };
  /** Accepted text frames not yet finished. Bounded by BROWSER_TEXT_QUEUE_LIMIT. */
  pendingText: number;
  /**
   * Detach frames admitted past the pending cap or the rate window and not
   * yet finished. Bounded by BROWSER_DETACH_OVERFLOW_LIMIT.
   */
  overflowDetach: number;
};

type BrowserConnInput = {
  socket: RelaySocket;
  userId: string;
  sessionId: string;
  impersonatedBy?: string | null;
};

function admissionGate(): BrowserConn["admission"] {
  let settle: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    settle = () => resolve();
  });
  return { promise, settle };
}

/**
 * A node as the terminal list shows it. The browser wire still names it `cliDeviceId` (the
 * web client's field); the value is the node id.
 */
type NodeListRow = NodeUpdateAccessRow & {
  id: string;
  slug: string;
  trust: "RELAY" | "FULL" | null;
  trustLowerRequestedAt: Date | null;
  rejectedProtocolVersion: string | null;
};

const nodeListSelect = {
  id: true,
  slug: true,
  trust: true,
  trustLowerRequestedAt: true,
  ...NODE_UPDATE_ACCESS_SELECT,
} as const;

function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function terminalAllowedOrigins(): Set<string> {
  const origins = new Set<string>();
  const appOrigin = originOf(env.BETTER_AUTH_URL);
  const devOrigin = originOf(env.CORS_ORIGIN);
  if (appOrigin) origins.add(appOrigin);
  if (devOrigin) origins.add(devOrigin);
  return origins;
}

/** Identity only travels with the terminal key it signs. */
function identityFields(
  publicKey: string | null,
  live: LiveNodeState | null,
): { identityPublicKey: string | null; identitySignature: string | null } {
  const identity = publicKey ? (live?.terminalIdentity ?? null) : null;
  return {
    identityPublicKey: identity?.publicKey ?? null,
    identitySignature: identity?.signature ?? null,
  };
}

/**
 * Whether a browser shell can open on a node. A node at Relay only refuses `term.open`
 * (spec), so the stored trust (a pending lowering counts as Relay) and the live session's
 * trust must both be Full control.
 */
export function classifyTerminalAvailability(
  input: NodeUpdateAccessRow & {
    trust: "RELAY" | "FULL" | null;
    trustLowerPending: boolean;
    rejectedProtocolVersion: string | null;
    live: LiveNodeState | null;
  },
): {
  available: boolean;
  reason: TerminalAvailabilityReason;
  publicKey: string | null;
  needsUpdate?: true;
} {
  const live = input.live;
  const publicKey = live?.terminalPublicKey ?? null;
  if (input.trust !== "FULL" || input.trustLowerPending) {
    return { available: false, reason: "not_granted", publicKey };
  }
  if (!live) {
    if (nodeUpdateOnly(input, null))
      return { available: false, reason: "cli_too_old", publicKey, needsUpdate: true };
    return {
      available: false,
      reason:
        input.rejectedAt != null && input.rejectedProtocolVersion !== null
          ? "cli_too_old"
          : "offline",
      publicKey,
    };
  }
  if (live.relayAccess === "update_only")
    return { available: false, reason: "cli_too_old", publicKey, needsUpdate: true };
  if (live.trust !== "full") return { available: false, reason: "not_granted", publicKey };
  if (!live.features.terminals.supported) {
    return { available: false, reason: "unsupported", publicKey };
  }
  return { available: true, reason: "ok", publicKey };
}

function errorKind(error: unknown): string {
  return error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error;
}

function errorMessage(code: TerminalErrorCode): string {
  if (code === "not_found") return "Node not found.";
  if (code === "not_granted") return "Browser terminals need the node at Full control.";
  if (code === "device_disabled") return "Browser terminals are disabled on this node.";
  if (code === "cli_too_old") return "Upgrade wsmp on this node to use browser terminals.";
  if (code === "unsupported") return "Browser terminals are not enabled on this node.";
  if (code === "offline") return "The node is offline.";
  if (code === "limit") return "Terminal limit reached.";
  if (code === "input_dropped") return "Terminal input was dropped.";
  if (code === "rate_limited") return "Too many terminal messages; try again shortly.";
  if (code === "ticket_invalid") return "This terminal ticket expired or was already used.";
  return "Invalid terminal message.";
}

function availabilityFor(row: NodeListRow, live: LiveNodeState | null) {
  return classifyTerminalAvailability({
    ...row,
    trust: row.trust,
    trustLowerPending: row.trustLowerRequestedAt !== null,
    rejectedProtocolVersion: row.rejectedProtocolVersion,
    live,
  });
}

/** UTF-8 size check without encoding the frame. */
function utf8ByteLengthExceeds(frame: string, maxBytes: number): boolean {
  // Each UTF-16 unit encodes to 1..3 UTF-8 bytes.
  if (frame.length > maxBytes) return true;
  if (frame.length * 3 <= maxBytes) return false;
  return Buffer.byteLength(frame, "utf8") > maxBytes;
}

export class TerminalBrowserHub {
  constructor(private readonly tickets: TerminalTicketStore = terminalTicketStore) {}

  private bySocket = new Map<RelaySocket, BrowserConn>();
  private byId = new Map<string, BrowserConn>();
  private jsonAt = new Map<string, number[]>();
  private binaryAt = new Map<string, Map<string, number[]>>();
  /** Input frames forwarded per terminal across all viewers. */
  private terminalBinaryAt = new Map<string, number[]>();
  private textChain = new Map<RelaySocket, Promise<void>>();
  /** `${connId}\0${terminalId}` while input is being dropped, so the browser hears about it once. */
  private dropNotified = new Set<string>();
  /** Users whose pushed terminal list is already queued for this tick. */
  private pushQueued = new Set<string>();

  /**
   * Closes every browser terminal socket, pending or admitted, that acts as
   * the user: its own sessions and sessions an admin impersonates through.
   * Called from the deletion listeners after the mark (or delete) committed.
   *
   * No in-process revocation state is kept. A handshake that authenticated
   * before the mark is either registered already (pending, so this closes
   * it) or registers later, and then its admission read, issued after
   * registration and so after this listener ran after the commit, sees the
   * marker or the missing session ({@link admitBrowserConnection}).
   */
  revokeTerminalAccessForUser(
    userId: string,
    reason: "user_deletion_pending" | "user_banned" = "user_deletion_pending",
  ) {
    this.tickets.revokeForUser(userId);
    for (const conn of [...this.bySocket.values()]) {
      if (conn.userId !== userId && conn.impersonatedBy !== userId) continue;
      this.detachAll(conn);
      if (conn.socket.readyState === 1) conn.socket.close(4401, reason);
      this.forgetConn(conn);
    }
  }

  /**
   * A dashboard session ended (sign-out, "sign out other sessions", a revoke, a password reset,
   * an admin who stops impersonating; its row was deleted, `@ws-model-proxy/auth/session-ended-listeners`):
   * its unredeemed tickets go, and its sockets, pending or admitted, close now instead of at
   * the next recheck. A revoked session (anything but the person's own sign-out) also ends the
   * shells its sockets view or are opening, for everyone: whoever held it may have typed in
   * them. A sign-out only detaches them, like a closed tab, so a sign-out on one device leaves a
   * shell running on another. The user's other sessions keep their sockets.
   */
  endSession(sessionId: string, cause: SessionEndCause = "revoked") {
    this.tickets.revokeForSession(sessionId);
    const conns = [...this.bySocket.values()].filter((conn) => conn.sessionId === sessionId);
    const byUser = new Map<string, Set<string>>();
    for (const conn of conns) {
      const ids = byUser.get(conn.userId) ?? new Set<string>();
      ids.add(conn.id);
      byUser.set(conn.userId, ids);
    }
    if (cause === "revoked")
      for (const [userId, connIds] of byUser)
        relaySessionManager.closeBrowserTerminalsForConns(userId, connIds);
    for (const conn of conns) this.expire(conn);
  }

  /**
   * Registers a socket in the pending admission state. Synchronous, before any
   * database read, so a revocation that runs from here on finds it. Text
   * frames received while pending queue behind admission (same rate, size and
   * queue limits) and run in order once admitted.
   */
  register(input: BrowserConnInput): BrowserConn {
    const conn: BrowserConn = {
      id: randomUUID(),
      socket: input.socket,
      userId: input.userId,
      sessionId: input.sessionId,
      impersonatedBy: input.impersonatedBy ?? null,
      admitted: false,
      admission: admissionGate(),
      pendingText: 0,
      overflowDetach: 0,
    };
    const previous = this.bySocket.get(input.socket);
    if (previous) this.forgetConn(previous);
    this.bySocket.set(input.socket, conn);
    this.byId.set(conn.id, conn);
    this.textChain.set(input.socket, conn.admission.promise);
    return conn;
  }

  /**
   * Promotes a pending connection. Only the same registration (object
   * identity: not revoked, closed or replaced meanwhile) of a still-open
   * socket is admitted; otherwise the connection is forgotten and false is
   * returned.
   */
  admit(conn: BrowserConn): boolean {
    if (this.bySocket.get(conn.socket) !== conn) {
      conn.admission.settle();
      return false;
    }
    if (conn.socket.readyState !== 1) {
      this.forgetConn(conn);
      return false;
    }
    conn.admitted = true;
    conn.admission.settle();
    return true;
  }

  /** Ends a pending (or admitted) connection: closes the socket and forgets it. */
  refuse(conn: BrowserConn, code: number, reason: string) {
    const current = this.bySocket.get(conn.socket);
    if (current === conn) {
      this.detachAll(conn);
      this.forgetConn(conn);
    }
    conn.admission.settle();
    // A newer registration of the same socket is not this refusal's to close.
    if (current !== undefined && current !== conn) return;
    if (conn.socket.readyState === 1) conn.socket.close(code, reason);
  }

  /**
   * Registers an already-admitted connection without an admission read. For
   * tests; production sockets go through {@link admitBrowserConnection}.
   */
  accept(input: BrowserConnInput) {
    this.admit(this.register(input));
  }

  /**
   * Rate, size, and queue checks run synchronously on receipt, so a rejected
   * frame is never held. Accepted frames run one at a time, in order.
   */
  handleText(socket: RelaySocket, frame: string): Promise<void> {
    const conn = this.bySocket.get(socket);
    // Registered synchronously on open and forgotten on close, so an unknown
    // socket is one that already closed.
    if (!conn) return Promise.resolve();
    const overCap = conn.pendingText >= BROWSER_TEXT_QUEUE_LIMIT;
    if ((overCap || !this.jsonWindowOpen(conn)) && isDetachFrame(frame)) {
      // DETACH-1: a detach is never refused for load. It takes no rate slot
      // and waits its turn behind the frames already accepted (an attach
      // queued before it runs first), so the viewer is always released.
      if (conn.overflowDetach < BROWSER_DETACH_OVERFLOW_LIMIT) {
        conn.overflowDetach += 1;
        return this.enqueueText(conn, frame, () => {
          conn.overflowDetach -= 1;
        });
      }
    }
    if (overCap) {
      // Refused unread, like a rate-limited frame, and answered so the
      // browser can send it again. The frames already accepted keep running;
      // the socket stays open. Checked before the rate window so a refused
      // frame does not use up a slot.
      this.sendError(conn, "rate_limited", rawFrameRef(frame));
      return Promise.resolve();
    }
    if (!this.allowJson(conn)) {
      // Answer the refused frame itself: a close refused here must reach a
      // state the person can retry, and an open must not shift the browser's
      // matching of later `opening` answers.
      this.sendError(conn, "rate_limited", rawFrameRef(frame));
      return Promise.resolve();
    }
    if (utf8ByteLengthExceeds(frame, BROWSER_JSON_MAX_BYTES)) {
      this.sendError(conn, "invalid");
      return Promise.resolve();
    }
    conn.pendingText += 1;
    return this.enqueueText(conn, frame, () => {
      conn.pendingText -= 1;
    });
  }

  /** Runs one accepted frame after the ones before it on this socket. */
  private enqueueText(conn: BrowserConn, frame: string, done: () => void): Promise<void> {
    const previous = this.textChain.get(conn.socket) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => this.handleTextExclusive(conn, frame))
      .finally(done);
    this.textChain.set(conn.socket, run);
    return run;
  }

  /** Whether the JSON window has room, without taking a slot. */
  private jsonWindowOpen(conn: BrowserConn, now = monotonicNow()): boolean {
    const stamps = this.jsonAt.get(conn.id);
    if (!stamps) return true;
    let recent = 0;
    for (const stamp of stamps) if (now - stamp < BROWSER_JSON_WINDOW_MS) recent += 1;
    return recent < BROWSER_JSON_LIMIT;
  }

  private allowJson(conn: BrowserConn, now = monotonicNow()): boolean {
    const recent = (this.jsonAt.get(conn.id) ?? []).filter(
      (stamp) => now - stamp < BROWSER_JSON_WINDOW_MS,
    );
    if (recent.length >= BROWSER_JSON_LIMIT) {
      this.jsonAt.set(conn.id, recent);
      return false;
    }
    recent.push(now);
    this.jsonAt.set(conn.id, recent);
    return true;
  }

  private allowBinary(conn: BrowserConn, terminalId: string, now = monotonicNow()): boolean {
    let byTerminal = this.binaryAt.get(conn.id);
    if (!byTerminal) {
      byTerminal = new Map();
      this.binaryAt.set(conn.id, byTerminal);
    }
    const recent = (byTerminal.get(terminalId) ?? []).filter(
      (stamp) => now - stamp < BROWSER_BINARY_WINDOW_MS,
    );
    if (recent.length >= BROWSER_BINARY_LIMIT) {
      byTerminal.set(terminalId, recent);
      return false;
    }
    recent.push(now);
    byTerminal.set(terminalId, recent);
    return true;
  }

  /** Checks the per-terminal aggregate without recording, so unknown ids add no entry. */
  private terminalInputAllowed(terminalId: string, now = monotonicNow()): boolean {
    const stamps = this.terminalBinaryAt.get(terminalId);
    if (!stamps) return true;
    const recent = stamps.filter((stamp) => now - stamp < BROWSER_BINARY_WINDOW_MS);
    if (recent.length === 0) {
      this.terminalBinaryAt.delete(terminalId);
      return true;
    }
    this.terminalBinaryAt.set(terminalId, recent);
    return recent.length < TERMINAL_BINARY_LIMIT;
  }

  private recordTerminalInput(terminalId: string, now = monotonicNow()) {
    const stamps = this.terminalBinaryAt.get(terminalId) ?? [];
    stamps.push(now);
    this.terminalBinaryAt.set(terminalId, stamps);
  }

  private forgetConn(conn: BrowserConn) {
    this.jsonAt.delete(conn.id);
    this.binaryAt.delete(conn.id);
    for (const key of this.dropNotified) {
      if (key.startsWith(`${conn.id}\0`)) this.dropNotified.delete(key);
    }
    // A socket-keyed entry may already belong to a newer registration.
    if (this.bySocket.get(conn.socket) === conn) {
      this.bySocket.delete(conn.socket);
      this.textChain.delete(conn.socket);
    }
    this.byId.delete(conn.id);
    // Frames queued behind a pending admission run now and no-op.
    conn.admission.settle();
  }

  /** Frames already passed the rate and size checks in `handleText`. */
  private async handleTextExclusive(conn: BrowserConn, frame: string) {
    // The socket may have closed, or been refused admission, while this frame
    // waited its turn.
    if (this.bySocket.get(conn.socket) !== conn || !conn.admitted) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame);
    } catch {
      this.sendError(conn, "invalid");
      return;
    }
    const message = browserClientMessageSchema.safeParse(parsed);
    if (!message.success) {
      this.sendError(conn, "invalid", frameRefOf(parsed));
      return;
    }
    const ref: FrameRef = {
      ...("terminalId" in message.data ? { terminalId: message.data.terminalId } : {}),
      ...(message.data.requestId ? { requestId: message.data.requestId } : {}),
    };
    try {
      await this.dispatchText(conn, message.data, ref);
    } catch (error) {
      // Every parsed frame gets an answer, also when handling it failed.
      this.sendError(conn, "invalid", ref);
      throw error;
    }
  }

  private async dispatchText(
    conn: BrowserConn,
    data: z.infer<typeof browserClientMessageSchema>,
    ref: FrameRef,
  ) {
    if (data.type === "list") {
      await this.sendTerminalList(conn, false, ref.requestId);
      return;
    }
    // A new shell or a new viewer re-reads the session and its owner first: a session revoked
    // or an owner banned on another replica (or since the last 60 s recheck) gets neither.
    if (
      (data.type === "open" || data.type === "attach") &&
      !(await this.credentialStillValid(conn))
    )
      return;
    if (data.type === "open") {
      // Used up here, whatever follows: a ticket opens at most one terminal.
      const redeemed = this.tickets.redeem({
        ticket: data.ticket,
        userId: conn.userId,
        sessionId: conn.sessionId,
      });
      if (redeemed?.kind === "attach") {
        this.attachOperatorStep(conn, data, redeemed, ref);
        return;
      }
      if (!redeemed || relaySessionManager.hasTerminal(redeemed.terminalId)) {
        this.sendError(conn, "ticket_invalid", ref);
        return;
      }
      // The id the procedure minted (and audited) with the ticket.
      const { terminalId, nodeId, shell } = redeemed;
      // A new terminal has no viewers yet, so a fresh id cannot collide.
      const viewerId = randomBytes(16).toString("base64url");
      // From here on the terminal id names this open too.
      ref.terminalId = terminalId;
      this.send(conn, {
        type: "opening",
        terminalId,
        viewerId,
        ...(ref.requestId ? { requestId: ref.requestId } : {}),
      });
      await this.openTerminal(conn, data, nodeId, terminalId, viewerId, shell, ref);
      return;
    }
    if (data.type === "auth") {
      this.forwardAuth(conn, data.terminalId, data.signature, ref);
      return;
    }
    if (data.type === "attach") {
      this.attachTerminal(conn, data, ref);
      return;
    }
    if (data.type === "close") {
      // End session: ends the terminal for everyone, whatever runs in it.
      if (!relaySessionManager.closeTerminalFromBrowser(data.terminalId, conn.userId)) {
        this.sendError(conn, "not_found", ref);
        return;
      }
      // The terminal is gone from the relay now (a later list omits it), so
      // the browser can stop re-sending this close.
      this.send(conn, {
        type: "closed",
        terminalId: data.terminalId,
        ...(ref.requestId ? { requestId: ref.requestId } : {}),
      });
      return;
    }
    // Stop viewing (X button). `close` above ends the session for everyone.
    if (!relaySessionManager.detachTerminalViewer(data.terminalId, conn.userId, conn.id)) {
      this.sendError(conn, "not_found", ref);
      return;
    }
    this.send(conn, {
      type: "detached",
      terminalId: data.terminalId,
      reason: "self",
      ...(ref.requestId ? { requestId: ref.requestId } : {}),
    });
  }

  handleBinary(socket: RelaySocket, frame: ArrayBuffer) {
    const conn = this.bySocket.get(socket);
    if (!conn) return;
    if (!conn.admitted) {
      // Terminal input needs an attached terminal, which needs an admitted
      // socket. Refused loudly, never dropped silently.
      this.refuse(conn, 1008, "not_admitted");
      return;
    }
    let parsed: ReturnType<typeof parseRelayBinaryFrame>;
    try {
      parsed = parseRelayBinaryFrame(frame);
    } catch {
      if (this.allowBinary(conn, INVALID_BINARY_KEY)) this.sendError(conn, "invalid");
      return;
    }
    // The server stamps the viewer id. A browser never names a viewer or an epoch.
    if (
      parsed.metadata.type !== "term.sealed" ||
      parsed.metadata.viewerId !== undefined ||
      parsed.metadata.epoch !== undefined
    ) {
      if (this.allowBinary(conn, INVALID_BINARY_KEY)) this.sendError(conn, "invalid");
      return;
    }
    const { terminalId } = parsed.metadata;
    const dropKey = `${conn.id}\0${terminalId}`;
    if (!this.allowBinary(conn, terminalId) || !this.terminalInputAllowed(terminalId)) {
      this.notifyDropped(conn, terminalId, dropKey);
      return;
    }
    const forwarded = relaySessionManager.forwardBrowserSealed(
      terminalId,
      conn.userId,
      conn.id,
      parsed.metadata.seq,
      parsed.body,
    );
    if (forwarded === "missing") {
      // Unknown ids must not grow the per-terminal limiter map.
      this.binaryAt.get(conn.id)?.delete(terminalId);
      this.dropNotified.delete(dropKey);
      this.sendError(conn, "not_found", terminalId);
      return;
    }
    if (forwarded === "dropped") {
      this.notifyDropped(conn, terminalId, dropKey);
      return;
    }
    this.recordTerminalInput(terminalId);
    this.dropNotified.delete(dropKey);
  }

  /** Tell the browser once per run of dropped frames. The CLI tolerates seq gaps. */
  private notifyDropped(conn: BrowserConn, terminalId: string, dropKey: string) {
    if (this.dropNotified.has(dropKey)) return;
    this.dropNotified.add(dropKey);
    this.sendError(conn, "input_dropped", terminalId);
  }

  handleClose(socket: RelaySocket) {
    const conn = this.bySocket.get(socket);
    if (!conn) return;
    this.detachAll(conn);
    this.forgetConn(conn);
  }

  closeAll() {
    for (const conn of [...this.bySocket.values()]) {
      this.detachAll(conn);
      if (conn.socket.readyState === 1) conn.socket.close(1001, "shutdown");
      this.forgetConn(conn);
    }
  }

  async recheckSessions(now = Date.now()) {
    // A terminal can end without an exit event reaching here (an unspawned
    // open that was refused). Its input stamps age out on this sweep. Rate
    // stamps are monotonic; `now` is wall-clock, for session expiry only.
    const monotonic = monotonicNow();
    for (const terminalId of [...this.terminalBinaryAt.keys()]) {
      this.terminalInputAllowed(terminalId, monotonic);
    }
    const conns = [...this.bySocket.values()];
    if (conns.length === 0) return;
    // Same force-2FA policy as protected dashboard procedures. A failed lookup
    // skips only this sweep's 2FA check, like a failed session lookup below.
    let twoFactorRequired: boolean | null = null;
    try {
      twoFactorRequired = await isForceTwoFactorRequired();
    } catch (error) {
      console.error("[terminal] two-factor policy recheck failed", errorKind(error));
    }
    for (const conn of conns) {
      let row: {
        expiresAt: Date;
        userId: string;
        user: {
          twoFactorEnabled: boolean | null;
          deletionRequestedAt: Date | null;
          banned: boolean | null;
          banExpires: Date | null;
        } | null;
      } | null = null;
      try {
        row = await prisma.session.findUnique({
          where: { id: conn.sessionId },
          select: {
            expiresAt: true,
            userId: true,
            user: {
              select: {
                twoFactorEnabled: true,
                deletionRequestedAt: true,
                banned: true,
                banExpires: true,
              },
            },
          },
        });
      } catch (error) {
        console.error("[terminal] session recheck failed", errorKind(error));
        continue;
      }
      if (!row || row.userId !== conn.userId || row.expiresAt.getTime() <= now) {
        this.expire(conn);
        continue;
      }
      if (row.user && userCredentialAccessBlocked(row.user, new Date(now))) {
        this.expire(conn, "user_deletion_pending");
        continue;
      }
      if (twoFactorRequired === true && !row.user?.twoFactorEnabled) {
        this.expire(conn, "two_factor_required");
      }
    }
  }

  onTerminalEvent(event: TerminalLifecycleEvent) {
    if (event.type === "sealed") {
      this.forwardSealedToViewers(event);
      return;
    }
    if (event.type === "list_changed") {
      this.pushTerminalLists(event.userId);
      return;
    }
    if (event.type === "exit") {
      this.terminalBinaryAt.delete(event.terminalId);
      for (const connId of event.connIds) {
        const conn = this.byId.get(connId);
        if (!conn) continue;
        this.send(conn, {
          type: "exit",
          terminalId: event.terminalId,
          ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
          ...(event.signal !== undefined ? { signal: event.signal } : {}),
        });
      }
      return;
    }
    if (event.type === "viewers") {
      for (const recipient of event.recipients) {
        const conn = this.byId.get(recipient.connId);
        if (!conn) continue;
        this.send(conn, {
          type: "viewers",
          terminalId: event.terminalId,
          count: event.count,
          writer: recipient.writer,
        });
      }
      return;
    }
    const conn = this.byId.get(event.connId);
    if (!conn) return;
    if (event.type === "input_dropped") {
      // The CLI already sends this once per run of drops.
      this.sendError(conn, "input_dropped", event.terminalId);
      return;
    }
    if (event.type === "pending") {
      this.send(conn, {
        type: "pending",
        terminalId: event.terminalId,
        cliPublicKey: event.cliPublicKey,
        cliNonce: event.cliNonce,
        ...(event.approvalCode ? { approvalCode: event.approvalCode } : {}),
      });
      return;
    }
    if (event.type === "opened" || event.type === "attached") {
      this.send(conn, {
        type: event.type,
        terminalId: event.terminalId,
        cliPublicKey: event.cliPublicKey,
        cliNonce: event.cliNonce,
      });
      return;
    }
    if (event.type === "rejected") {
      this.send(conn, {
        type: "rejected",
        terminalId: event.terminalId,
        reason: event.reason,
        ...(event.approvalCode ? { approvalCode: event.approvalCode } : {}),
      });
    }
  }

  /**
   * One CLI frame, one or many viewers. A viewer whose socket is backed up past
   * the limit is detached alone; the others keep receiving.
   */
  private forwardSealedToViewers(event: Extract<TerminalLifecycleEvent, { type: "sealed" }>) {
    let frame: ArrayBuffer | null = null;
    for (const connId of event.connIds) {
      const conn = this.byId.get(connId);
      if (!conn) continue;
      if ((conn.socket.bufferedAmount ?? 0) > BROWSER_BUFFER_DETACH_BYTES) {
        relaySessionManager.detachTerminalViewer(event.terminalId, conn.userId, conn.id);
        this.send(conn, { type: "detached", terminalId: event.terminalId, reason: "slow" });
        continue;
      }
      if (conn.socket.readyState !== 1) continue;
      frame ??= encodeRelayBinaryFrame(
        {
          type: "term.sealed",
          terminalId: event.terminalId,
          seq: event.seq,
          ...(event.epoch !== undefined ? { epoch: event.epoch } : {}),
        },
        event.body,
      );
      conn.socket.send(frame);
    }
  }

  /**
   * Nodes come and go (and terminals with them) without a browser asking.
   * Every open socket of that user gets a fresh list, marked `pushed`. The
   * list is a full snapshot as of its arrival.
   */
  private pushTerminalLists(userId: string) {
    // Several changes in one tick (accept, then list) make one push.
    if (this.pushQueued.has(userId)) return;
    this.pushQueued.add(userId);
    queueMicrotask(() => {
      this.pushQueued.delete(userId);
      for (const conn of [...this.bySocket.values()]) {
        if (conn.userId !== userId || !this.isLive(conn)) continue;
        settleSocketHandler("terminal list push", this.sendTerminalList(conn, true));
      }
    });
  }

  private async sendTerminalList(conn: BrowserConn, pushed = false, requestId?: string) {
    const rows = await prisma.node.findMany({
      where: { userId: conn.userId },
      orderBy: { createdAt: "asc" },
      select: nodeListSelect,
    });
    if (pushed && !this.isLive(conn)) return;
    const live = new Map(
      rows.flatMap((row) => {
        const state = relaySessionManager.getLiveNodeState(row.id);
        return state && state.userId === conn.userId ? [[row.id, state] as const] : [];
      }),
    );
    this.send(conn, {
      type: "terminals",
      ...(pushed ? { pushed: true } : {}),
      ...(requestId ? { requestId } : {}),
      clis: rows.map((row) => {
        const availability = availabilityFor(row, live.get(row.id) ?? null);
        return {
          cliDeviceId: row.id,
          slug: row.slug,
          available: availability.available,
          publicKey: availability.publicKey,
          reason: availability.reason,
          // Several tabs can view one terminal (v2 terminal crypto).
          terminalViewers: live.get(row.id) != null,
          // The node identity, relayed unverified. Browsers check the signature
          // over `publicKey` and this slug, then pin the key per node.
          ...identityFields(availability.publicKey, live.get(row.id) ?? null),
        };
      }),
      terminals: relaySessionManager
        .listTerminalsForUser(conn.userId, conn.id)
        .map(({ nodeId, ...terminal }) => ({
          ...terminal,
          cliDeviceId: nodeId,
        })),
    });
  }

  private forwardAuth(conn: BrowserConn, terminalId: string, signature: string, ref: FrameRef) {
    const result = relaySessionManager.forwardTerminalAuth(
      terminalId,
      conn.userId,
      conn.id,
      signature,
    );
    if (result === "not_found") this.sendError(conn, "not_found", ref);
  }

  private async openTerminal(
    conn: BrowserConn,
    message: Extract<z.infer<typeof browserClientMessageSchema>, { type: "open" }>,
    /** The redeemed ticket's node; ownership and availability are checked again here. */
    nodeId: string,
    terminalId: string,
    viewerId: string,
    /** The ticket's shell (checked against the node when minted); null: the node's default. */
    shell: string | null,
    /** Names the frame and, since `opening`, the terminal made for it. */
    ref: FrameRef,
  ) {
    const row = await this.ownedNode(conn.userId, nodeId);
    // The browser may have gone while the lookup ran. Starting now would leave
    // a shell with a phantom viewer holding a terminal slot.
    if (!this.isLive(conn)) return;
    if (!row) {
      this.sendError(conn, "not_found", ref);
      return;
    }
    const state = relaySessionManager.getLiveNodeState(row.id);
    // Defence in depth: a live session of another owner is never opened (as if offline).
    const live = nodeOwnerMatches(state, conn.userId, "terminal_open") ? state : null;
    const availability = availabilityFor(row, live);
    if (!availability.available) {
      this.sendError(
        conn,
        availability.reason,
        ref,
        availability.needsUpdate ? NODE_NEEDS_UPDATE_MESSAGE : undefined,
      );
      return;
    }
    // The node may have reconnected with other shells since the ticket was minted.
    if (shell !== null && !live?.features.terminals.shells?.includes(shell)) {
      this.sendError(conn, "unsupported", ref);
      return;
    }
    const approvalRequired = live?.features.terminals.approvalRequired === true;
    const counts = relaySessionManager.terminalCounts(conn.userId, row.id);
    if (!approvalRequired && terminalLimitReached(counts)) {
      this.sendError(conn, "limit", ref);
      return;
    }
    const started = relaySessionManager.startTerminal({
      terminalId,
      userId: conn.userId,
      nodeId: row.id,
      cols: message.cols,
      rows: message.rows,
      browserPublicKey: message.publicKey,
      browserNonce: message.nonce,
      ...(message.identity ? { identity: message.identity } : {}),
      connId: conn.id,
      viewerId,
      ...(shell !== null ? { shell } : {}),
    });
    if (!started) {
      this.sendError(conn, "offline", ref);
      return;
    }
    // The ticket became a terminal: audited here, not when it was minted.
    const now = new Date();
    recordNodeAuditEvent({
      userId: conn.userId,
      nodeId: row.id,
      actor: "USER",
      kind: "browser_terminal",
      subject: `terminal:${terminalId}`,
      outcome: "opened",
      startedAt: now,
      finishedAt: now,
    });
  }

  /**
   * An attach ticket from `runtimes.steps.attach`: join the operator terminal the node opened
   * for that step (also on a Relay-only node). The ticket is used up; it still has to name the
   * step's current terminal, on its node. Answered like an open (`opening`, then `attached`),
   * so the browser's ticket flow needs nothing else.
   */
  private attachOperatorStep(
    conn: BrowserConn,
    message: Extract<z.infer<typeof browserClientMessageSchema>, { type: "open" }>,
    ticket: { nodeId: string; terminalId: string; stepId: string },
    ref: FrameRef,
  ) {
    if (!this.isLive(conn)) return;
    const current = relaySessionManager.operatorStepTerminal(ticket.stepId, conn.userId);
    if (current?.terminalId !== ticket.terminalId || current.nodeId !== ticket.nodeId) {
      this.sendError(conn, "ticket_invalid", ref);
      return;
    }
    const result = relaySessionManager.attachOperatorTerminal({
      terminalId: ticket.terminalId,
      stepId: ticket.stepId,
      userId: conn.userId,
      connId: conn.id,
      browserPublicKey: message.publicKey,
      browserNonce: message.nonce,
      ...(message.identity ? { identity: message.identity } : {}),
    });
    if (!result.ok) {
      this.sendError(
        conn,
        result.error === "limit" ? "limit" : result.error === "offline" ? "offline" : "not_found",
        ref,
      );
      return;
    }
    ref.terminalId = ticket.terminalId;
    this.send(conn, {
      type: "opening",
      terminalId: ticket.terminalId,
      viewerId: result.viewerId,
      ...(ref.requestId ? { requestId: ref.requestId } : {}),
    });
  }

  private attachTerminal(
    conn: BrowserConn,
    message: Extract<z.infer<typeof browserClientMessageSchema>, { type: "attach" }>,
    ref: FrameRef,
  ) {
    if (!this.isLive(conn)) return;
    const result = relaySessionManager.attachTerminal({
      terminalId: message.terminalId,
      userId: conn.userId,
      connId: conn.id,
      browserPublicKey: message.publicKey,
      browserNonce: message.nonce,
      ...(message.identity ? { identity: message.identity } : {}),
    });
    if (!result.ok) {
      this.sendError(conn, result.error === "limit" ? "limit" : "not_found", ref);
      return;
    }
    this.send(conn, {
      type: "attaching",
      terminalId: message.terminalId,
      viewerId: result.viewerId,
      ...(ref.requestId ? { requestId: ref.requestId } : {}),
    });
  }

  /**
   * The admission read again, for one open or attach: the session still exists, is the
   * socket's and has not expired, its owner is neither banned nor being deleted, and the
   * force-2FA policy does not apply to an unenrolled owner. Otherwise the socket closes (4401)
   * and this answers false. A failed read, of the session or of the policy, closes the socket
   * too (1011 `admission_failed`): like admission, it fails closed. The shells it viewed are
   * only detached, and the browser reconnects.
   */
  private async credentialStillValid(conn: BrowserConn): Promise<boolean> {
    let row: {
      userId: string;
      expiresAt: Date;
      user: {
        twoFactorEnabled: boolean | null;
        deletionRequestedAt: Date | null;
        banned: boolean | null;
        banExpires: Date | null;
      };
    } | null;
    let twoFactorRequired: boolean;
    try {
      row = await prisma.session.findUnique({
        where: { id: conn.sessionId },
        select: {
          userId: true,
          expiresAt: true,
          user: {
            select: {
              twoFactorEnabled: true,
              deletionRequestedAt: true,
              banned: true,
              banExpires: true,
            },
          },
        },
      });
      twoFactorRequired = await isForceTwoFactorRequired();
    } catch (error) {
      console.error("[terminal] session re-read failed", errorKind(error));
      if (this.bySocket.get(conn.socket) === conn) this.refuse(conn, 1011, "admission_failed");
      return false;
    }
    if (!this.isLive(conn)) return false;
    const now = new Date();
    if (!row || row.userId !== conn.userId || row.expiresAt.getTime() <= now.getTime()) {
      this.expire(conn);
      return false;
    }
    if (!row.user || userCredentialAccessBlocked(row.user, now)) {
      this.expire(conn, "user_deletion_pending");
      return false;
    }
    if (twoFactorRequired && !row.user.twoFactorEnabled) {
      this.expire(conn, "two_factor_required");
      return false;
    }
    return true;
  }

  private async ownedNode(userId: string, nodeId: string): Promise<NodeListRow | null> {
    return prisma.node.findFirst({
      where: { id: nodeId, userId },
      select: nodeListSelect,
    });
  }

  private detachAll(conn: BrowserConn) {
    relaySessionManager.releaseBrowserViewer(conn.userId, conn.id);
  }

  /** Admitted, still registered and open, so terminal work on its behalf may proceed. */
  private isLive(conn: BrowserConn): boolean {
    return conn.admitted && this.bySocket.get(conn.socket) === conn && conn.socket.readyState === 1;
  }

  private expire(
    conn: BrowserConn,
    reason: "session_expired" | "two_factor_required" | "user_deletion_pending" = "session_expired",
  ) {
    this.detachAll(conn);
    if (conn.socket.readyState === 1) conn.socket.close(4401, reason);
    this.forgetConn(conn);
  }

  private sendError(
    conn: BrowserConn,
    code: TerminalErrorCode,
    target?: string | FrameRef,
    message = errorMessage(code),
  ) {
    const ref = typeof target === "string" ? { terminalId: target } : (target ?? {});
    this.send(conn, {
      type: "error",
      code,
      message,
      ...(ref.terminalId ? { terminalId: ref.terminalId } : {}),
      ...(ref.requestId ? { requestId: ref.requestId } : {}),
    });
  }

  /**
   * CI-1: a JSON frame to a socket backed up past BROWSER_BUFFER_CLOSE_BYTES
   * is not sent; the socket is closed instead (1013 `slow_consumer`) and its
   * viewers are released, like a closed socket. The browser reconnects and
   * lists again. Teardown runs in a microtask, so a caller iterating
   * viewers or terminals (an exit fan-out, a viewers push) is not re-entered.
   */
  private send(conn: BrowserConn, message: unknown) {
    if (conn.socket.readyState !== 1) return;
    if ((conn.socket.bufferedAmount ?? 0) > BROWSER_BUFFER_CLOSE_BYTES) {
      this.closeSlowConsumer(conn);
      return;
    }
    conn.socket.send(JSON.stringify(message));
  }

  private closeSlowConsumer(conn: BrowserConn) {
    console.error("[terminal] browser socket backed up past the send limit; closing");
    conn.socket.close(BROWSER_BACKPRESSURE_CLOSE.code, BROWSER_BACKPRESSURE_CLOSE.reason);
    queueMicrotask(() => {
      if (this.bySocket.get(conn.socket) !== conn) return;
      this.detachAll(conn);
      this.forgetConn(conn);
    });
  }
}

export const terminalBrowserHub = new TerminalBrowserHub();
registerTerminalBridge({
  onTerminalEvent(event) {
    terminalBrowserHub.onTerminalEvent(event);
  },
});

/**
 * Registers a browser terminal socket, then admits it after one read of its
 * session and owner.
 *
 * Order (DEL-STATE): `register` runs synchronously, before the read. The
 * deletion mark deletes the user's sessions (and the sessions it impersonates
 * through) in the transaction that sets the marker, and its listener runs
 * after that commit. So either the read's snapshot includes the mark (the
 * session is gone or the owner is marked: refused here), or the mark committed
 * after the read began, hence after registration, and the listener finds and
 * closes the pending connection. No in-process revocation state is needed.
 *
 * Fails closed: a missing or foreign or expired session, a missing user row, a
 * deletion marker or an active ban close the socket (4401), and a read error
 * closes it (1011) before rethrowing for the caller's log. A socket that
 * closed or was revoked during the read is never registered. A socket that
 * opens once the shutdown drain began is closed (1001) without a read.
 */
export async function admitBrowserConnection(input: BrowserConnInput): Promise<void> {
  const conn = terminalBrowserHub.register(input);
  // The upgrade middleware already refuses impersonated sessions; never admit one.
  if (input.impersonatedBy) {
    terminalBrowserHub.refuse(conn, 4403, "impersonating");
    return;
  }
  // Shutdown sets the drain flag and runs closeAll() in one synchronous turn.
  // An upgrade that passed the middleware's drain check before that registers
  // here after closeAll() already ran, so nothing else would close it.
  if (relaySessionManager.isDraining()) {
    terminalBrowserHub.refuse(conn, 1001, "shutdown");
    return;
  }
  let row: {
    userId: string;
    expiresAt: Date;
    user: { deletionRequestedAt: Date | null; banned: boolean | null; banExpires: Date | null };
  } | null;
  try {
    row = await prisma.session.findUnique({
      where: { id: input.sessionId },
      select: {
        userId: true,
        expiresAt: true,
        user: { select: { deletionRequestedAt: true, banned: true, banExpires: true } },
      },
    });
  } catch (error) {
    terminalBrowserHub.refuse(conn, 1011, "admission_failed");
    throw error;
  }
  const now = new Date();
  if (!row || row.userId !== input.userId || row.expiresAt.getTime() <= now.getTime()) {
    terminalBrowserHub.refuse(conn, 4401, "session_expired");
    return;
  }
  // `user` is a required relation; a vanished row still refuses.
  if (!row.user || userCredentialAccessBlocked(row.user, now)) {
    terminalBrowserHub.refuse(conn, 4401, "user_deletion_pending");
    return;
  }
  terminalBrowserHub.admit(conn);
}

type TerminalWsContext = WSContext<WebSocketLike>;
const browserSockets = new WeakMap<TerminalWsContext, RelaySocket>();

/**
 * WebSocket ping cadence for a browser terminal socket, and how long the
 * browser may go without answering one. A terminal with no input or output is
 * otherwise silent, and a proxy closes an idle WebSocket (a Cloudflare Tunnel
 * after about 100 s). Browsers answer pings on their own, so a live tab always
 * keeps its socket; a peer gone without a close is terminated, and the page
 * reconnects and reattaches its terminals.
 */
export const TERMINAL_PING_INTERVAL_MS = 25_000;
export const TERMINAL_PONG_TIMEOUT_MS = 60_000;
const terminalKeepalives = new WeakMap<TerminalWsContext, ReturnType<typeof setInterval>>();

type PingableSocket = {
  ping(): void;
  terminate(): void;
  on(event: "pong", listener: () => void): unknown;
};

function pingableSocket(raw: unknown): PingableSocket | null {
  if (typeof raw !== "object" || raw === null) return null;
  const candidate = raw as Partial<PingableSocket>;
  return typeof candidate.ping === "function" &&
    typeof candidate.terminate === "function" &&
    typeof candidate.on === "function"
    ? (raw as PingableSocket)
    : null;
}

function startTerminalKeepalive(ws: TerminalWsContext) {
  const raw = pingableSocket(ws.raw);
  if (!raw || terminalKeepalives.has(ws)) return;
  let lastPong = Date.now();
  raw.on("pong", () => {
    lastPong = Date.now();
  });
  const timer = setInterval(() => {
    if (Date.now() - lastPong > TERMINAL_PONG_TIMEOUT_MS) {
      raw.terminate();
      return;
    }
    try {
      raw.ping();
    } catch {
      // Closing; the close event detaches the socket.
    }
  }, TERMINAL_PING_INTERVAL_MS);
  timer.unref?.();
  terminalKeepalives.set(ws, timer);
}

function stopTerminalKeepalive(ws: TerminalWsContext) {
  clearInterval(terminalKeepalives.get(ws));
  terminalKeepalives.delete(ws);
}

function browserSocketFor(ws: TerminalWsContext): RelaySocket {
  const existing = browserSockets.get(ws);
  if (existing) return existing;
  const socket: RelaySocket = {
    get readyState() {
      return ws.readyState;
    },
    get bufferedAmount() {
      const raw = ws.raw;
      return typeof raw === "object" && raw && "bufferedAmount" in raw
        ? Number(raw.bufferedAmount)
        : 0;
    },
    send(data: string | ArrayBuffer | Uint8Array) {
      if (data instanceof Uint8Array) {
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        ws.send(copy.buffer);
        return;
      }
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
  };
  browserSockets.set(ws, socket);
  return socket;
}

type TerminalVariables = { session: Session | null };

export function createTerminalWebsocketMiddleware(): MiddlewareHandler<{
  Variables: TerminalVariables;
}> {
  const ipLimit = createRateLimiterMiddleware(rpcLimiter, {
    resolveKey: (context) => resolveClientIp(context),
  });
  const rateLimit = createRateLimiterMiddleware(rpcLimiter);
  return async (c, next) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return c.json({ error: "WebSocket upgrade required." }, 426);
    }
    if (relaySessionManager.isDraining()) {
      return c.json({ error: "Server is shutting down." }, 503);
    }
    const ipLimited = await ipLimit(c, async () => undefined);
    if (ipLimited instanceof Response) return ipLimited;
    await sessionMiddleware(c, async () => undefined);
    const session = c.get("session");
    if (!session?.user?.id || !session.session?.id) {
      return c.json({ error: "Authentication required." }, 401);
    }
    // An admin impersonating a user gets no terminal socket: no shell on the person's nodes,
    // and no attach to the shells they have open (packages/api `refuseImpersonatedChange`).
    if (session.session.impersonatedBy) {
      return c.json({ error: "Terminals are not available while impersonating a user." }, 403);
    }
    const origin = c.req.header("origin");
    if (!origin) return c.json({ error: "Origin required." }, 403);
    const normalized = originOf(origin);
    if (!normalized || !terminalAllowedOrigins().has(normalized)) {
      return c.json({ error: "Cross-site request blocked." }, 403);
    }
    if (!hasExpectedBrowserIdentity(c, session.user.id)) return rejectBrowserIdentity(c, next);
    // Same decision as protected dashboard procedures: an unenrolled user
    // under the force-2FA policy gets no shell.
    if ((await isForceTwoFactorRequired()) && !session.user.twoFactorEnabled) {
      return c.json({ error: "Two-factor authentication setup is required." }, 403);
    }
    const limited = await rateLimit(c, async () => undefined);
    if (limited instanceof Response) return limited;
    await next();
  };
}

/**
 * The socket events of one upgraded browser terminal connection, for the
 * session the middleware authenticated. Exported for the wiring tests.
 */
export function terminalSocketEvents(session: Session | null): WSEvents<WebSocketLike> {
  return {
    onOpen(_event, ws) {
      if (!session?.user?.id || !session.session?.id) {
        ws.close(4401, "session_expired");
        return;
      }
      const socket = browserSocketFor(ws);
      startTerminalKeepalive(ws);
      // Registers synchronously (pending), before this handler returns and
      // before any frame of the socket is handled.
      settleSocketHandler(
        "browser admit",
        admitBrowserConnection({
          socket,
          userId: session.user.id,
          sessionId: session.session.id,
          impersonatedBy: session.session.impersonatedBy ?? null,
        }),
      );
    },
    onMessage(event, ws) {
      const socket = browserSocketFor(ws);
      if (typeof event.data === "string") {
        settleSocketHandler("browser text", terminalBrowserHub.handleText(socket, event.data));
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        terminalBrowserHub.handleBinary(socket, event.data);
      }
    },
    onClose(_event, ws) {
      stopTerminalKeepalive(ws);
      const socket = browserSocketFor(ws);
      terminalBrowserHub.handleClose(socket);
      browserSockets.delete(ws);
    },
    onError(_event, ws) {
      stopTerminalKeepalive(ws);
      const socket = browserSocketFor(ws);
      terminalBrowserHub.handleClose(socket);
      browserSockets.delete(ws);
    },
  };
}

export function terminalUpgradeHandler() {
  return upgradeWebSocket((c: Context<{ Variables: TerminalVariables }>) =>
    terminalSocketEvents(c.get("session")),
  );
}
