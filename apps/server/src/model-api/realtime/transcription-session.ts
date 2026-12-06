import type { RelayFailure } from "../../relay/relay-failure.js";
import type { SttConfig } from "../../relay/stt-protocol.js";
import {
  STT_APPEND_MAX_BYTES,
  type SttAttachResult,
  type SttAttachTarget,
  type SttCreateResult,
  type SttRelaySession,
  type SttSessionConsumer,
  type SttSessionEnd,
  type SttSessionEvent,
} from "../../relay/stt-relay.js";
import { type CandidateAttempt, candidateAttempt } from "./candidate-attempt.js";
import {
  audioSeconds,
  clearedEvent,
  committedEvents,
  errorEvent,
  parseRealtimeClientEvent,
  type RealtimeClientEvent,
  type RealtimeError,
  type RealtimeSessionPatch,
  type RealtimeSessionView,
  realtimeId,
  sessionCreatedEvent,
  sessionUpdatedEvent,
  transcriptionCompletedEvents,
  transcriptionDeltaEvent,
  transcriptionFailedEvent,
} from "./events.js";
import type { RealtimeAdmission } from "./limits.js";

/**
 * One `/v1/realtime?intent=transcription` client session (design §2, §3, §9):
 * the OpenAI transcription protocol on top of a chunk 5 relay session.
 *
 * `AWAITING_MODEL → ROUTING → OPEN → CLOSED`. The relay session is created
 * the moment a model is known (the query or the first `session.update`), so
 * audio appended while routing is buffered there and replayed to whichever
 * member opens. Routing has a hard deadline; each candidate is tried with an
 * awaited `attach` (at most {@link REALTIME_MAX_OPEN_ATTEMPTS} real opens),
 * and only failures that reflect a member's health are reported as such.
 *
 * The socket, the router (model resolution against the token, live-capable
 * live-capable routes from the database) and the admission lease are
 * ports, wired by the endpoint (chunk 6b). The admission lease is acquired by
 * the caller before this object exists, and released exactly once here.
 *
 * Every non-1000 close is preceded by an `error` event. Nothing here logs
 * client audio, prompts or transcripts.
 */

export const REALTIME_ROUTING_DEADLINE_MS = 10_000;
export const REALTIME_IDLE_TIMEOUT_MS = 120_000;
export const REALTIME_MAX_OPEN_ATTEMPTS = 3;
/**
 * One open attempt's budget inside the routing deadline (review M1): a member
 * that never answers costs at most this, then the next candidate is tried.
 * A healthy local engine opens in milliseconds.
 */
export const REALTIME_OPEN_ATTEMPT_MS = 4_000;
/** Below this much routing time left, no further attempt starts. */
const REALTIME_OPEN_ATTEMPT_MIN_MS = 250;
/** `session.update`s with language or prompt held while routing. */
export const REALTIME_HELD_UPDATES_MAX = 8;
/** Bytes queued on the client socket before it counts as a slow consumer. */
export const REALTIME_CLIENT_BUFFER_LIMIT = 1024 * 1024;
export const REALTIME_EVENT_RATE_WINDOW_MS = 10_000;
export const REALTIME_EVENT_RATE_MAX = 400;
/** Consecutive rate-limited windows before the socket is closed. */
export const REALTIME_RATE_STRIKES_MAX = 3;
/** Events that arrive after the socket was paused (already read from TCP). */
export const REALTIME_DEFERRED_EVENTS_MAX = 64;
export const REALTIME_DEFERRED_AUDIO_MAX_BYTES = STT_APPEND_MAX_BYTES;
const ITEM_RECORDS_MAX = 256;

export const REALTIME_CLOSE_CODES = {
  normal: 1000,
  goingAway: 1001,
  policy: 1008,
  internal: 1011,
  tryAgainLater: 1013,
} as const;
export type RealtimeCloseCode = (typeof REALTIME_CLOSE_CODES)[keyof typeof REALTIME_CLOSE_CODES];

/**
 * Where a candidate sits in the database: what admission, health and
 * accounting need. Opaque to this module; the router fills it.
 */
export type RealtimeRouteIdentity = {
  /** A pool, or (dashboard Chat Test only) one of the caller's own served models. */
  kind: "pool" | "test";
  poolId: string | null;
  poolMemberId: string | null;
  runtimeModelId: string;
  executionTargetId: string;
  /** The runtime instance serving the model (the capacity identity). */
  instanceId: string;
  /** The admission owner: the pool owner for pools, the model owner for tests. */
  ownerUserId: string;
  /** The served model's owner (a contributed member's model belongs to its grantee). */
  engineOwnerUserId: string;
  /** The share the requester reached the pool through; null for the owner and tests. */
  shareId: string | null;
  /** The contributing share of a contributed member; null for the owner's own. */
  contributedShareId: string | null;
};

/** A candidate member, in route order. */
export type RealtimeCandidate = SttAttachTarget & {
  memberId: string | null;
  route?: RealtimeRouteIdentity;
  /**
   * The target's recovery window is open: this open is its half-open trial, claimed first
   * (`RealtimeRouter.claimTrial`, one in flight per target). `degradedFallback` lets the claim
   * take a DEGRADED row (`markTargetHalfOpenTrial`).
   */
  trial?: { degradedFallback: boolean };
};

/** How a claimed trial ends without a health verdict: nothing was sent, or nothing was proven. */
export type RealtimeTrialRelease = "unused" | "inconclusive";

export type RealtimeRouteResult =
  | { ok: true; candidates: readonly RealtimeCandidate[] }
  | { ok: false; code: "model_not_found" | "external_variant_unsupported" | "no_live_member" };

export interface RealtimeRouter {
  /**
   * Resolves `model` for the credential and returns its
   * live-capable routes in route order. Unknown and forbidden models are
   * both `model_not_found`.
   */
  candidates(input: {
    model: string;
    config: SttConfig;
    signal: AbortSignal;
  }): Promise<RealtimeRouteResult>;
  /**
   * An open failed in a way that reflects the member's health (see
   * {@link openFailureMarksMember}); `trialStartedAt` is the trial it held, if any.
   */
  memberOpenFailed(
    candidate: RealtimeCandidate,
    failure: RelayFailure,
    trialStartedAt?: Date | null,
  ): void;
  /** Claims a trial candidate's half-open trial; null when another request holds it. */
  claimTrial?(candidate: RealtimeCandidate): Promise<Date | null>;
  /** Gives a claimed trial back without a verdict. */
  releaseTrial?(
    candidate: RealtimeCandidate,
    trialStartedAt: Date,
    outcome: RealtimeTrialRelease,
  ): void;
  /**
   * The member refused the open for a configuration reason (no realtime
   * route, a wrong model or credential): reported, never counted against the
   * member's health, which HTTP shares (review 6b L2).
   */
  memberMisconfigured?(candidate: RealtimeCandidate, failure: RelayFailure): void;
  /**
   * The member's engine opened the session: it served, so its target is healthy (a target
   * nothing had judged yet, or the half-open trial `trialStartedAt` this open held).
   */
  memberOpened?(candidate: RealtimeCandidate, trialStartedAt?: Date | null): void;
}

export type RealtimeCandidateLease = {
  release(): void;
  /** Aborts if the lease is lost (heartbeat refused); the session then ends 1011. */
  signal?: AbortSignal;
};

export type RealtimeAdmitResult = { ok: true; lease: RealtimeCandidateLease } | { ok: false };

/**
 * The send claim's verdict on one open (review 6b M1). `requester` and
 * `access` end the session (the caller lost access); `member` and
 * `check_failed` move on to the next candidate, never as a health failure.
 */
export type RealtimeAuthorizeResult =
  | { ok: true }
  | { ok: false; denial: "requester" | "access" | "member" | "check_failed" };

export type RealtimeOpenedInfo = {
  adapter: "vllm" | "segmented";
  maxItemSeconds: number;
  /** The lease `admit` gave for this member; released when the session ends. */
  lease: RealtimeCandidateLease | null;
};

export type RealtimeItemOutcome = {
  itemSeq: number;
  itemId: string;
  status: "completed" | "failed";
  /** PCM the server forwarded for the item (approximate across a valve split). */
  audioBytes: number;
  audioSeconds: number;
  code?: string;
  engineUsage?: { inputTokens?: number; outputTokens?: number };
  /** UTF-8 bytes of the final transcript (a count only; the text is never passed on). */
  transcriptBytes: number;
};

export type RealtimeSessionOutcome = {
  /** The member the session opened on, or null when it never opened. */
  candidate: RealtimeCandidate | null;
  /** The close code sent; null when the client went away first. */
  closeCode: RealtimeCloseCode | null;
  errorCode: string | null;
  /** PCM bytes forwarded to the member: the metered amount. */
  sentAudioBytes: number;
};

/**
 * Seams for the endpoint (6b) and accounting (7). Every hook is optional and
 * isolated: a throwing hook never breaks the session.
 */
export interface RealtimeSessionHooks {
  /**
   * Capacity admission on one candidate, before its open attempt. Refused
   * (busy) moves on to the next candidate and counts as capacity. The lease is
   * released if the attempt fails, or when the session ends.
   */
  admit?(candidate: RealtimeCandidate, signal: AbortSignal): Promise<RealtimeAdmitResult>;
  /**
   * The locked send claim around one open (the HTTP send's permission check):
   * `open` sends `stt.open` synchronously and must be called inside the
   * claim, after the check passed; `abort` withdraws a sent open whose claim
   * did not commit. Without this hook the open is sent unclaimed (tests).
   */
  authorizeOpen?(
    candidate: RealtimeCandidate,
    open: () => void,
    abort: () => void,
  ): Promise<RealtimeAuthorizeResult>;
  /** The session opened on `candidate`: bind the lease, start rechecks, open the usage row. */
  opened?(candidate: RealtimeCandidate, info: RealtimeOpenedInfo): void;
  /** One item finished (completed or failed), with its audio and engine usage. */
  itemFinished?(outcome: RealtimeItemOutcome): void;
  /** Exactly once, at the end. */
  ended?(outcome: RealtimeSessionOutcome): void;
}

export interface RealtimeClientSocket {
  send(text: string): void;
  close(code: number, reason: string): void;
  /** Stop reading from the client (TCP backpressure). */
  pause(): void;
  resume(): void;
  bufferedAmount(): number;
}

export interface RealtimeRelay {
  createSttSession(input: { consumer: SttSessionConsumer; config?: SttConfig }): SttCreateResult;
}

/**
 * The client-visible text of an item failure (security review L4). The code
 * and message come from a contributor's CLI, which is trusted less than the
 * server: known codes get the server's own message, anything else becomes a
 * generic failure. Engine text never reaches the client.
 */
const ITEM_FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  empty_item: "The item has no audio.",
  transcript_too_large: "The transcript is too large to deliver.",
  upstream_1xx: "The transcription engine did not finish the item.",
  upstream_redirect: "The transcription engine could not take the item.",
  upstream_4xx: "The transcription engine refused the item.",
  upstream_5xx: "The transcription engine failed the item.",
  invalid_response: "The transcription engine gave an invalid response.",
  invalid_audio: "The transcription engine refused the audio.",
  engine_error: "The transcription engine failed the item.",
  timeout: "The transcription engine did not finish the item in time.",
  transport: "The transcription engine could not be reached.",
};

/** Exported for tests. */
export function itemFailure(code: string): { code: string; message: string } {
  const message = Object.hasOwn(ITEM_FAILURE_MESSAGES, code)
    ? ITEM_FAILURE_MESSAGES[code]
    : undefined;
  if (message === undefined) {
    return { code: "transcription_failed", message: "The item could not be transcribed." };
  }
  return { code, message };
}

function realOpenFailure(result: Extract<SttAttachResult, { status: "failed" }>): boolean {
  return (
    result.reason === "refused" || result.reason === "timeout" || result.reason === "protocol_error"
  );
}

/**
 * Whether a failed open should count against the member's health (review
 * L4, 6b L2). Only an engine or transport fault does: a refusal for capacity
 * (`rate_limited`), a stopping or unknown deployment (`not_found`), a CLI
 * that left (`disconnected`, recorded by the relay itself), a configuration
 * fault ({@link openFailureIsConfiguration}) or a server-side refusal before
 * anything was sent is not. The pool member's health is shared with HTTP: a
 * wrong realtime claim in a recipe must not push the member out of HTTP
 * routing.
 */
function relayEnded(relay: Pick<SttRelaySession, "status">): boolean {
  return relay.status === "ended";
}

export function openFailureMarksMember(
  result: Extract<SttAttachResult, { status: "failed" }>,
): boolean {
  if (!realOpenFailure(result)) return false;
  return (
    result.failure === "transport" ||
    result.failure === "timeout" ||
    result.failure === "upstream_5xx" ||
    result.failure === "protocol_error" ||
    result.failure === "unknown"
  );
}

/**
 * A configuration fault of the member's live transcription: the engine has
 * no `/v1/realtime` (`unsupported_capability`) or refused the request itself
 * (`upstream_4xx`: a wrong model or credential).
 */
export function openFailureIsConfiguration(
  result: Extract<SttAttachResult, { status: "failed" }>,
): boolean {
  return (
    realOpenFailure(result) &&
    (result.failure === "unsupported_capability" || result.failure === "upstream_4xx")
  );
}

/** Whether an open was really attempted on the member (counts toward the attempt cap). */
function openWasAttempted(reason: Extract<SttAttachResult, { status: "failed" }>["reason"]) {
  return (
    reason === "refused" ||
    reason === "timeout" ||
    reason === "protocol_error" ||
    reason === "disconnected"
  );
}

/** `announced`: the client has seen this item id (a commit or a delta named it). */
type ItemRecord = { id: string; previousItemId: string | null; announced: boolean };

type Deferred = RealtimeClientEvent;

const ROUTE_ERRORS: Record<
  Extract<RealtimeRouteResult, { ok: false }>["code"],
  { error: Omit<RealtimeError, "eventId">; close: RealtimeCloseCode }
> = {
  model_not_found: {
    error: {
      type: "invalid_request_error",
      code: "model_not_found",
      message: "The model does not exist or you do not have access to it.",
      param: "session.audio.input.transcription.model",
    },
    close: REALTIME_CLOSE_CODES.policy,
  },
  external_variant_unsupported: {
    error: {
      type: "invalid_request_error",
      code: "external_variant_unsupported",
      message: "Live transcription runs on local models only.",
      param: "session.audio.input.transcription.model",
    },
    close: REALTIME_CLOSE_CODES.policy,
  },
  no_live_member: {
    error: {
      type: "server_error",
      code: "model_not_available",
      message: "No member of this model can take a live transcription session right now.",
    },
    close: REALTIME_CLOSE_CODES.tryAgainLater,
  },
};

type SessionCandidateAttempt = CandidateAttempt<RealtimeCandidate, RealtimeCandidateLease>;

/**
 * The session's life. Routing owns its abort, its deadline timer and the candidate attempt in
 * flight; an open session owns the attempt it opened on (whose lease it holds until the end).
 */
type SessionPhase =
  | { kind: "awaiting_model" }
  | {
      kind: "routing";
      abort: AbortController;
      timer: ReturnType<typeof setTimeout>;
      attempt: SessionCandidateAttempt | null;
    }
  | { kind: "open"; attempt: SessionCandidateAttempt }
  | { kind: "closed" };

type RoutingPhase = Extract<SessionPhase, { kind: "routing" }>;

export class RealtimeTranscriptionSession {
  private phase: SessionPhase = { kind: "awaiting_model" };
  private readonly view: RealtimeSessionView;
  private relaySession: SttRelaySession | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly deferred: Deferred[] = [];
  private deferredAudioBytes = 0;
  /** The relay asked for backpressure; events wait in `deferred`. */
  private backlogged = false;
  private clientPaused = false;

  private readonly items = new Map<number, ItemRecord>();
  private lastItemId: string | null = null;

  /**
   * Ordered pre-open queue once a language/prompt `session.update` is held while routing:
   * preserves relative arrival order of subsequent updates, audio appends, commits and clears
   * until the member opens and accepts or rejects the update.
   */
  private readonly preOpenQueue: RealtimeClientEvent[] = [];
  private preOpenHeldUpdates = 0;
  private preOpenAudioBytes = 0;
  /** The candidate the session opened on (reported when it ends). */
  private openedOn: RealtimeCandidate | null = null;

  private rateWindowStart = 0;
  private rateCount = 0;
  private rateWindowExceeded = false;
  private rateStrikes = 0;

  private readonly consumer: SttSessionConsumer = {
    onEvent: (event) => this.onRelayEvent(event),
    onDrain: () => this.onRelayDrain(),
    onEnd: (end) => this.onRelayEnd(end),
  };

  constructor(
    private readonly deps: {
      client: RealtimeClientSocket;
      router: RealtimeRouter;
      relay: RealtimeRelay;
      /** Acquired by the caller before the upgrade; released here once. */
      admission: RealtimeAdmission;
      /** `?model=` from the URL, already bounded by the caller. */
      initialModel?: string | null;
      hooks?: RealtimeSessionHooks;
      /** The error for a requester the send claim refused (default: the API key's). */
      credentialEnded?: { code: string; message: string };
    },
  ) {
    this.view = { id: realtimeId("sess"), model: null };
  }

  get status(): SessionPhase["kind"] {
    return this.phase.kind;
  }

  /** The routing phase while it lasts; read fresh after every await. */
  private routingPhase(): RoutingPhase | null {
    return this.phase.kind === "routing" ? this.phase : null;
  }

  /** Routing is still this run's: not opened, closed, or aborted. */
  private stillRouting(signal: AbortSignal): boolean {
    return this.routingPhase() !== null && !signal.aborted;
  }

  /** Sends `session.created`; with `?model=` routing starts at once. */
  start() {
    this.send(sessionCreatedEvent(this.view));
    this.armIdleTimer();
    const model = this.deps.initialModel;
    if (model) {
      this.view.model = model;
      this.startRouting();
    }
  }

  /** One text frame from the client. */
  handleText(text: string) {
    if (this.status === "closed") return;
    if (!this.admitEventRate()) return;
    const parsed = parseRealtimeClientEvent(text);
    if (!parsed.ok) {
      this.send(errorEvent(parsed.error));
      return;
    }
    const event = parsed.event;
    if (event.type === "input_audio_buffer.append") this.armIdleTimer();
    if (this.backlogged || this.deferred.length > 0) {
      this.defer(event);
      return;
    }
    this.apply(event);
  }

  /** Binary frames carry nothing in this protocol. */
  handleBinary() {
    if (this.status === "closed") return;
    if (!this.admitEventRate()) return;
    this.send(
      errorEvent({
        type: "invalid_request_error",
        code: "invalid_event",
        message: "Send events as JSON text frames; audio goes base64 in input_audio_buffer.append.",
      }),
    );
  }

  /** The client socket closed or errored. */
  clientClosed() {
    this.closeWith({ code: null, error: null, relayReason: "cancelled" });
  }

  /**
   * Ends the session from outside: access lost on a recheck (1008), the
   * capacity lease lost (1011), shutdown (1001). An `error` precedes it.
   */
  terminate(code: RealtimeCloseCode, error: Omit<RealtimeError, "eventId">) {
    this.closeWith({
      code,
      error,
      relayReason: code === REALTIME_CLOSE_CODES.policy ? "access_denied" : "cancelled",
    });
  }

  // ---- client events ----

  private apply(event: RealtimeClientEvent) {
    if (this.status === "closed") return;
    if (this.status === "routing" && this.preOpenQueue.length > 0) {
      this.enqueuePreOpen(event);
      return;
    }
    switch (event.type) {
      case "session.update":
        this.applyPatch(event.patch, event.eventId);
        return;
      case "input_audio_buffer.append":
        this.append(event);
        return;
      case "input_audio_buffer.commit":
        this.commit(event.eventId);
        return;
      case "input_audio_buffer.clear":
        this.clear(event.eventId);
        return;
    }
  }

  private enqueuePreOpen(event: RealtimeClientEvent) {
    if (event.type === "session.update") {
      if (this.preOpenHeldUpdates >= REALTIME_HELD_UPDATES_MAX) {
        this.clientError({
          code: "rate_limited",
          message: "Too many pending updates.",
          eventId: event.eventId,
        });
        return;
      }
      this.preOpenHeldUpdates += 1;
      this.preOpenQueue.push(event);
      return;
    }
    const nonUpdateCount = this.preOpenQueue.length - this.preOpenHeldUpdates;
    if (
      nonUpdateCount >= REALTIME_DEFERRED_EVENTS_MAX ||
      (event.type === "input_audio_buffer.append" &&
        this.preOpenAudioBytes + event.audio.byteLength > REALTIME_DEFERRED_AUDIO_MAX_BYTES)
    ) {
      this.fail(REALTIME_CLOSE_CODES.policy, {
        type: "invalid_request_error",
        code: "rate_limited",
        message: "Too many buffered events while connecting.",
      });
      return;
    }
    if (event.type === "input_audio_buffer.append") {
      this.preOpenAudioBytes += event.audio.byteLength;
    }
    this.preOpenQueue.push(event);
  }

  private applyPatch(patch: RealtimeSessionPatch, eventId: string | undefined) {
    const startsRouting = patch.model !== undefined && this.status === "awaiting_model";
    if (patch.model !== undefined && !startsRouting && patch.model !== this.view.model) {
      this.clientError({
        code: "invalid_value",
        message: "The transcription model cannot change once the session has one.",
        param: "session.audio.input.transcription.model",
        eventId,
      });
      return;
    }
    const languageChanged = patch.language !== undefined && patch.language !== this.view.language;
    const promptChanged = patch.prompt !== undefined && patch.prompt !== this.view.prompt;
    if ((languageChanged || promptChanged) && this.status === "routing") {
      // Whether the member takes a language or prompt is known only once it
      // opens; answer then (session.updated or an error), never before.
      this.enqueuePreOpen({ type: "session.update", patch, eventId });
      return;
    }
    if ((languageChanged || promptChanged) && this.relaySession) {
      const config = this.config({
        ...(patch.language !== undefined ? { language: patch.language } : {}),
        ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
      });
      const updated = this.relaySession.update(config);
      if (!updated.ok) {
        if (updated.reason === "ended") return;
        this.clientError(
          updated.reason === "unsupported"
            ? {
                code: "unsupported_parameter",
                message: "This model's live transcription takes no language or prompt.",
                param:
                  patch.language !== undefined
                    ? "session.audio.input.transcription.language"
                    : "session.audio.input.transcription.prompt",
                eventId,
              }
            : updated.reason === "control_backlog"
              ? { code: "rate_limited", message: "Too many pending commands.", eventId }
              : { code: "invalid_value", message: "Invalid transcription options.", eventId },
        );
        return;
      }
    }
    if (patch.language !== undefined) this.view.language = patch.language;
    if (patch.prompt !== undefined) this.view.prompt = patch.prompt;
    if (startsRouting) this.view.model = patch.model ?? null;
    this.send(sessionUpdatedEvent(this.view));
    if (startsRouting) this.startRouting();
  }

  private append(event: Extract<RealtimeClientEvent, { type: "input_audio_buffer.append" }>) {
    const relay = this.relaySession;
    if (!relay) {
      this.clientError({
        code: "model_required",
        message: "Set session.audio.input.transcription.model before sending audio.",
        param: "session.audio.input.transcription.model",
        eventId: event.eventId,
      });
      return;
    }
    const itemSeq = relay.openItemSeq;
    const result = relay.appendAudio(event.audio);
    if (result.ok) {
      this.itemRecord(itemSeq);
      if (result.backlogged) this.pauseClient();
      return;
    }
    if (result.reason === "backlog_full") {
      // Read from TCP before the pause took hold: keep it, in order.
      this.pauseClient();
      this.defer(event);
      return;
    }
    if (result.reason === "ended") return;
    this.clientError({
      code: "invalid_value",
      message: "'audio' must hold whole 16-bit samples.",
      param: "audio",
      eventId: event.eventId,
    });
  }

  private commit(eventId: string | undefined) {
    const result = this.relaySession?.commit() ?? { ok: false as const, reason: "empty" as const };
    if (result.ok) {
      this.announceCommitted(result.itemSeq);
      return;
    }
    if (result.reason === "ended") return;
    if (result.reason === "empty") {
      this.clientError({
        code: "input_audio_buffer_commit_empty",
        message: "The input audio buffer is empty.",
        eventId,
      });
      return;
    }
    this.clientError({
      code: "rate_limited",
      message:
        result.reason === "too_many_items"
          ? "Too many items are waiting for transcription; wait for results before committing more."
          : "Too many pending commands.",
      eventId,
    });
  }

  private clear(eventId: string | undefined) {
    const relay = this.relaySession;
    if (relay) {
      const result = relay.clear();
      if (!result.ok) {
        if (result.reason === "ended") return;
        this.clientError({ code: "rate_limited", message: "Too many pending commands.", eventId });
        return;
      }
      this.items.delete(result.itemSeq);
    }
    this.send(clearedEvent());
  }

  private announceCommitted(itemSeq: number) {
    const record = this.itemRecord(itemSeq);
    record.previousItemId = this.lastItemId;
    record.announced = true;
    for (const event of committedEvents(record.id, record.previousItemId)) this.send(event);
    this.lastItemId = record.id;
  }

  private itemRecord(itemSeq: number): ItemRecord {
    let record = this.items.get(itemSeq);
    if (!record) {
      record = { id: realtimeId("item"), previousItemId: null, announced: false };
      this.items.set(itemSeq, record);
      // The relay bounds items in flight; this only guards the map itself.
      if (this.items.size > ITEM_RECORDS_MAX) {
        const oldest = this.items.keys().next().value;
        if (oldest !== undefined) this.items.delete(oldest);
      }
    }
    return record;
  }

  // ---- routing ----

  private config(change: SttConfig = {}): SttConfig {
    const language = change.language ?? this.view.language;
    const prompt = change.prompt ?? this.view.prompt;
    return {
      ...(language !== undefined ? { language } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
    };
  }

  private startRouting() {
    const model = this.view.model;
    if (!model) return;
    const created = this.deps.relay.createSttSession({
      consumer: this.consumer,
      config: this.config(),
    });
    if (!created.ok) {
      if (created.reason === "shutting_down") {
        this.fail(REALTIME_CLOSE_CODES.goingAway, {
          type: "server_error",
          code: "server_shutting_down",
          message: "The server is shutting down.",
        });
      } else {
        this.fail(REALTIME_CLOSE_CODES.tryAgainLater, {
          type: "server_error",
          code: "server_busy",
          message: "The server has no room for another live session.",
        });
      }
      return;
    }
    this.relaySession = created.session;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      const routing = this.routingPhase();
      if (!routing) return;
      // The deadline cut an open in flight: that member did not answer in time. Anything
      // else the attempt holds is released by the close below.
      if (routing.attempt?.stage === "opening")
        routing.attempt.settleTrial({ kind: "member_failed", failure: "timeout" });
      this.fail(REALTIME_CLOSE_CODES.tryAgainLater, {
        type: "server_error",
        code: "server_busy",
        message: "No live transcription capacity became available in time.",
      });
    }, REALTIME_ROUTING_DEADLINE_MS);
    timer.unref?.();
    this.phase = { kind: "routing", abort, timer, attempt: null };
    const deadline = Date.now() + REALTIME_ROUTING_DEADLINE_MS;
    void this.route(model, created.session, abort.signal, deadline).catch(() => {
      this.fail(REALTIME_CLOSE_CODES.internal, {
        type: "server_error",
        code: "server_error",
        message: "The session could not be routed.",
      });
    });
  }

  private async route(
    model: string,
    relay: SttRelaySession,
    signal: AbortSignal,
    deadline: number,
  ) {
    const route = await this.deps.router.candidates({ model, config: this.config(), signal });
    if (!this.stillRouting(signal)) return;
    if (!route.ok) {
      const { error, close } = ROUTE_ERRORS[route.code];
      this.fail(close, error);
      return;
    }
    let attempts = 0;
    let sawCapacity = false;
    let tried = 0;
    let notEligible = 0;
    for (const candidate of route.candidates) {
      if (attempts >= REALTIME_MAX_OPEN_ATTEMPTS) break;
      const admitted = await this.admit(candidate, signal);
      // From here the attempt owns the lease; every exit below ends it through `end`, and a
      // session close ends it from `closeWith` (`end` is idempotent).
      const attempt = admitted.ok ? this.beginAttempt(candidate, admitted.lease) : null;
      if (!this.stillRouting(signal)) {
        attempt?.end();
        return;
      }
      if (!attempt) {
        sawCapacity = true;
        continue;
      }
      const budget = Math.min(REALTIME_OPEN_ATTEMPT_MS, deadline - Date.now());
      if (budget < REALTIME_OPEN_ATTEMPT_MIN_MS) {
        attempt.end();
        return; // the routing deadline ends the session
      }
      if (candidate.trial) {
        // A target in its recovery window: this open is its one half-open trial. Another
        // request holding it, or a failed claim, moves on to the next candidate.
        const startedAt = await this.claimTrial(candidate);
        if (startedAt) attempt.trialClaimed(startedAt);
        if (!this.stillRouting(signal)) {
          attempt.end();
          return;
        }
        if (!startedAt) {
          attempt.end();
          continue;
        }
      }
      const pending: { outcome: Promise<SttAttachResult> | null } = { outcome: null };
      const open = () => {
        attempt.opening();
        // With a send claim, nothing is sent after `stt.opened` until the
        // claim commits (security review L2); a failed commit withdraws the
        // opened leg and routing moves on.
        pending.outcome = relay.attach(candidate, {
          openTimeoutMs: budget,
          holdUntilReleased: Boolean(this.deps.hooks?.authorizeOpen),
        });
      };
      const authorized = await this.authorizeOpen(candidate, open, () => relay.cancelOpening());
      // Awaited directly (review L2): `opened` is seen before any `onEnd`.
      const outcome = pending.outcome ? await pending.outcome : null;
      const trialRelease = outcome ? "inconclusive" : "unused";
      if (!this.stillRouting(signal) || outcome?.status === "ended" || relay.status === "ended") {
        attempt.end({ kind: "release", outcome: trialRelease });
        return;
      }
      if (!authorized.ok || !outcome) {
        attempt.settleTrial({ kind: "release", outcome: trialRelease });
        // Never left open unauthorized, whatever the claim did with `abort`.
        if (outcome?.status === "opened") relay.cancelOpening();
        attempt.end();
        if (relayEnded(relay)) return;
        if (!authorized.ok && authorized.denial === "requester") {
          this.fail(REALTIME_CLOSE_CODES.policy, {
            type: "invalid_request_error",
            ...(this.deps.credentialEnded ?? {
              code: "invalid_api_key",
              message: "The API key is no longer valid.",
            }),
          });
          return;
        }
        if (!authorized.ok && authorized.denial === "access") {
          this.fail(REALTIME_CLOSE_CODES.policy, ROUTE_ERRORS.model_not_found.error);
          return;
        }
        continue; // this member is unavailable now; never a health failure
      }
      if (outcome.status === "opened") {
        // If the held leg disconnected before authorization committed (nothing was sent),
        // fail over to the next candidate instead of ending the session.
        if (relay.status !== "open") {
          const lost = relay.consumeHeldFailure?.() ?? {
            reason: "disconnected" as const,
            failure: "disconnected" as const,
          };
          tried += 1;
          if (openWasAttempted(lost.reason)) attempts += 1;
          if (lost.failure === "rate_limited") sawCapacity = true;
          if (openFailureMarksMember({ status: "failed", ...lost })) {
            attempt.end({ kind: "member_failed", failure: lost.failure });
          } else {
            attempt.end({ kind: "release", outcome: "inconclusive" });
          }
          continue;
        }
        this.opened(attempt, outcome);
        relay.releaseHold();
        return;
      }
      tried += 1;
      if (outcome.reason === "not_eligible") notEligible += 1;
      if (openWasAttempted(outcome.reason)) attempts += 1;
      if (outcome.failure === "rate_limited") sawCapacity = true;
      if (openFailureMarksMember(outcome)) {
        attempt.end({ kind: "member_failed", failure: outcome.failure });
      } else {
        // Not the target's fault (configuration, capacity, not eligible): no verdict.
        attempt.end({
          kind: "release",
          outcome: openWasAttempted(outcome.reason) ? "inconclusive" : "unused",
        });
        if (openFailureIsConfiguration(outcome)) {
          const failure = outcome.failure;
          this.hook(() => this.deps.router.memberMisconfigured?.(candidate, failure));
        }
      }
    }
    const config = this.config();
    if (tried > 0 && notEligible === tried && !sawCapacity && (config.language || config.prompt)) {
      // Every member's engine takes no language or prompt (vLLM).
      this.fail(REALTIME_CLOSE_CODES.policy, {
        type: "invalid_request_error",
        code: "unsupported_parameter",
        message: "This model's live transcription takes no language or prompt.",
        param: config.language
          ? "session.audio.input.transcription.language"
          : "session.audio.input.transcription.prompt",
      });
      return;
    }
    // The routing deadline, not the members, ended the search when the last
    // attempt timed out against it (its timer and the deadline can fire in
    // the same tick): that is busy (1013), deterministically.
    if (Date.now() >= deadline - REALTIME_OPEN_ATTEMPT_MIN_MS) sawCapacity = true;
    this.fail(
      sawCapacity ? REALTIME_CLOSE_CODES.tryAgainLater : REALTIME_CLOSE_CODES.internal,
      sawCapacity
        ? {
            type: "server_error",
            code: "server_busy",
            message: "Every live transcription member is at capacity.",
          }
        : {
            type: "server_error",
            code: "upstream_unavailable",
            message: "No member could open the live transcription session.",
          },
    );
  }

  /**
   * A candidate attempt, registered on the routing phase so a session close ends it. On a
   * session that is no longer routing it is returned unregistered; the caller ends it.
   */
  private beginAttempt(
    candidate: RealtimeCandidate,
    lease: RealtimeCandidateLease,
  ): SessionCandidateAttempt {
    const attempt = candidateAttempt(candidate, lease, {
      releaseLease: (held) => this.hook(() => held.release()),
      releaseTrial: (target, startedAt, outcome) =>
        this.hook(() => this.deps.router.releaseTrial?.(target, startedAt, outcome)),
      memberFailed: (target, failure, trialStartedAt) =>
        this.hook(() => this.deps.router.memberOpenFailed(target, failure, trialStartedAt)),
    });
    const routing = this.routingPhase();
    if (routing) routing.attempt = attempt;
    return attempt;
  }

  private opened(
    attempt: SessionCandidateAttempt,
    outcome: Extract<SttAttachResult, { status: "opened" }>,
  ) {
    const routing = this.routingPhase();
    if (routing) clearTimeout(routing.timer);
    this.phase = { kind: "open", attempt };
    const candidate = attempt.candidate;
    this.openedOn = candidate;
    const trialStartedAt = attempt.opened();
    this.hook(() => this.deps.router.memberOpened?.(candidate, trialStartedAt));
    this.hook(() =>
      this.deps.hooks?.opened?.(candidate, {
        adapter: outcome.adapter,
        maxItemSeconds: outcome.maxItemSeconds,
        lease: this.deps.hooks?.admit ? attempt.lease : null,
      }),
    );
    // Pre-open events queued behind a held update are replayed now in exact arrival order.
    const queued = this.preOpenQueue.splice(0);
    this.preOpenHeldUpdates = 0;
    this.preOpenAudioBytes = 0;
    for (const event of queued) {
      if (this.status === "closed") return;
      if (this.backlogged || this.deferred.length > 0) this.defer(event);
      else this.apply(event);
    }
  }

  private async admit(
    candidate: RealtimeCandidate,
    signal: AbortSignal,
  ): Promise<RealtimeAdmitResult> {
    const admit = this.deps.hooks?.admit;
    if (!admit) return { ok: true, lease: { release() {} } };
    try {
      return await admit(candidate, signal);
    } catch {
      return { ok: false };
    }
  }

  private async authorizeOpen(
    candidate: RealtimeCandidate,
    open: () => void,
    abort: () => void,
  ): Promise<RealtimeAuthorizeResult> {
    const authorize = this.deps.hooks?.authorizeOpen;
    if (!authorize) {
      open();
      return { ok: true };
    }
    try {
      return await authorize(candidate, open, abort);
    } catch {
      // A broken claim never lets an open stand.
      abort();
      return { ok: false, denial: "check_failed" };
    }
  }

  private async claimTrial(candidate: RealtimeCandidate): Promise<Date | null> {
    const claim = this.deps.router.claimTrial;
    if (!claim) return null;
    try {
      return await claim.call(this.deps.router, candidate);
    } catch {
      return null; // a failed claim is a busy target: the next candidate is tried
    }
  }

  /** Runs a port callback; a throwing hook never breaks the session. */
  private hook(run: () => void) {
    try {
      run();
    } catch {
      // Isolated by contract; the hook owns its own reporting.
    }
  }

  // ---- relay events ----

  private onRelayEvent(event: SttSessionEvent) {
    if (this.status === "closed") return;
    switch (event.kind) {
      case "delta": {
        const record = this.itemRecord(event.itemSeq);
        record.announced = true;
        this.send(transcriptionDeltaEvent(record.id, event.text));
        return;
      }
      case "auto_committed":
        this.announceCommitted(event.itemSeq);
        return;
      case "completed": {
        const record = this.itemRecord(event.itemSeq);
        this.items.delete(event.itemSeq);
        this.hook(() =>
          this.deps.hooks?.itemFinished?.({
            itemSeq: event.itemSeq,
            itemId: record.id,
            status: "completed",
            audioBytes: event.audioBytes,
            audioSeconds: audioSeconds(event.audioBytes),
            transcriptBytes: Buffer.byteLength(event.text, "utf8"),
            ...(event.engineUsage ? { engineUsage: event.engineUsage } : {}),
          }),
        );
        for (const out of transcriptionCompletedEvents(
          record.id,
          record.previousItemId,
          event.text,
          event.audioBytes,
        )) {
          this.send(out);
        }
        return;
      }
      case "failed": {
        const record = this.itemRecord(event.itemSeq);
        this.items.delete(event.itemSeq);
        const failure = itemFailure(event.code);
        this.hook(() =>
          this.deps.hooks?.itemFinished?.({
            itemSeq: event.itemSeq,
            itemId: record.id,
            status: "failed",
            audioBytes: 0,
            audioSeconds: 0,
            code: failure.code,
            transcriptBytes: 0,
          }),
        );
        this.send(transcriptionFailedEvent(record.id, failure.code, failure.message));
        return;
      }
    }
  }

  private onRelayDrain() {
    if (this.phase.kind === "closed") return;
    this.backlogged = false;
    // `apply` may close the session or pause again; re-read both each turn.
    while (this.deferred.length > 0 && !this.backlogged && this.status !== "closed") {
      const next = this.deferred.shift();
      if (!next) break;
      if (next.type === "input_audio_buffer.append")
        this.deferredAudioBytes -= next.audio.byteLength;
      this.apply(next);
    }
    if (
      !this.backlogged &&
      this.deferred.length === 0 &&
      this.clientPaused &&
      this.status !== "closed"
    ) {
      this.clientPaused = false;
      this.deps.client.resume();
    }
  }

  private onRelayEnd(end: SttSessionEnd) {
    if (this.status === "closed") return; // we ended it
    const mapped = relayEndToClient(end);
    // Items the client knows of (committed, or named by a delta) that will
    // never get a result are failed first; unannounced audio is not an item yet.
    const pending = [...this.items.entries()].sort(([a], [b]) => a - b);
    this.items.clear();
    for (const [itemSeq, record] of pending) {
      if (!record.announced) continue;
      this.hook(() =>
        this.deps.hooks?.itemFinished?.({
          itemSeq,
          itemId: record.id,
          status: "failed",
          audioBytes: 0,
          audioSeconds: 0,
          code: mapped.error.code,
          transcriptBytes: 0,
        }),
      );
      this.send(transcriptionFailedEvent(record.id, mapped.error.code, mapped.itemMessage));
    }
    this.closeWith({ code: mapped.close, error: mapped.error, relayReason: null });
  }

  // ---- plumbing ----

  private pauseClient() {
    this.backlogged = true;
    if (this.clientPaused) return;
    this.clientPaused = true;
    this.deps.client.pause();
  }

  private defer(event: RealtimeClientEvent) {
    const bytes = event.type === "input_audio_buffer.append" ? event.audio.byteLength : 0;
    if (
      this.deferred.length >= REALTIME_DEFERRED_EVENTS_MAX ||
      this.deferredAudioBytes + bytes > REALTIME_DEFERRED_AUDIO_MAX_BYTES
    ) {
      this.fail(REALTIME_CLOSE_CODES.tryAgainLater, {
        type: "server_error",
        code: "audio_backlog",
        message: "Audio arrived faster than the model could take it.",
      });
      return;
    }
    this.deferred.push(event);
    this.deferredAudioBytes += bytes;
  }

  /** 400 events per 10 s; three windows in a row over it close the socket. */
  private admitEventRate(): boolean {
    const now = Date.now();
    if (now - this.rateWindowStart >= REALTIME_EVENT_RATE_WINDOW_MS) {
      const consecutive = now - this.rateWindowStart < 2 * REALTIME_EVENT_RATE_WINDOW_MS;
      if (!this.rateWindowExceeded || !consecutive) this.rateStrikes = 0;
      this.rateWindowStart = now;
      this.rateCount = 0;
      this.rateWindowExceeded = false;
    }
    this.rateCount += 1;
    if (this.rateCount <= REALTIME_EVENT_RATE_MAX) return true;
    if (!this.rateWindowExceeded) {
      this.rateWindowExceeded = true;
      this.rateStrikes += 1;
      if (this.rateStrikes >= REALTIME_RATE_STRIKES_MAX) {
        this.fail(REALTIME_CLOSE_CODES.policy, {
          type: "invalid_request_error",
          code: "rate_limited",
          message: "Too many events; the session is closed.",
        });
        return false;
      }
      this.send(
        errorEvent({
          type: "invalid_request_error",
          code: "rate_limited",
          message: `More than ${REALTIME_EVENT_RATE_MAX} events in ${REALTIME_EVENT_RATE_WINDOW_MS / 1000} s; events are dropped.`,
        }),
      );
    }
    return false;
  }

  private armIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.closeWith({
        code: REALTIME_CLOSE_CODES.normal,
        error: {
          type: "invalid_request_error",
          code: "idle_timeout",
          message: "No audio arrived for 120 seconds.",
        },
        relayReason: "timeout",
      });
    }, REALTIME_IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  private clientError(error: Omit<RealtimeError, "type">) {
    this.send(errorEvent({ type: "invalid_request_error", ...error }));
  }

  private fail(code: RealtimeCloseCode, error: Omit<RealtimeError, "eventId">) {
    this.closeWith({ code, error, relayReason: "cancelled" });
  }

  /** Sends one event unless the client is gone or not reading (slow consumer). */
  private send(event: object) {
    if (this.status === "closed") return;
    if (this.deps.client.bufferedAmount() > REALTIME_CLIENT_BUFFER_LIMIT) {
      this.closeWith({
        code: REALTIME_CLOSE_CODES.tryAgainLater,
        error: {
          type: "server_error",
          code: "slow_consumer",
          message: "The client is not reading events fast enough.",
        },
        relayReason: "cancelled",
      });
      return;
    }
    this.rawSend(event);
  }

  private rawSend(event: object) {
    try {
      this.deps.client.send(JSON.stringify(event));
    } catch {
      this.clientClosed();
    }
  }

  /**
   * Every end goes through here once. `code: null` means the client socket is
   * already gone. `relayReason` closes the relay session (null: it ended).
   */
  private closeWith({
    code,
    error,
    relayReason,
  }: {
    code: RealtimeCloseCode | null;
    error: Omit<RealtimeError, "eventId"> | null;
    relayReason: RelayFailure | null;
  }) {
    const phase = this.phase;
    if (phase.kind === "closed") return;
    this.phase = { kind: "closed" };
    if (phase.kind === "routing") clearTimeout(phase.timer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (phase.kind === "routing") phase.abort.abort();
    const attempt = phase.kind === "routing" || phase.kind === "open" ? phase.attempt : null;
    this.deferred.length = 0;
    this.deferredAudioBytes = 0;
    this.preOpenQueue.length = 0;
    this.preOpenHeldUpdates = 0;
    this.preOpenAudioBytes = 0;
    this.items.clear();
    // A session that ends (a client hang-up, a policy close) proves nothing about the target:
    // the trial goes back for the next session at once.
    attempt?.settleTrial({ kind: "release", outcome: "unused" });
    const relay = this.relaySession;
    this.relaySession = null;
    if (relay && relayReason && relay.status !== "ended") relay.close(relayReason);
    const sentAudioBytes = relay?.sentAudioBytes ?? 0;
    attempt?.end();
    this.deps.admission.release();
    if (code !== null) {
      if (error) this.rawSend(errorEvent(error));
      try {
        this.deps.client.close(code, error?.code ?? "");
      } catch {
        // Already closed.
      }
    }
    const candidate = this.openedOn;
    this.hook(() =>
      this.deps.hooks?.ended?.({
        candidate,
        closeCode: code,
        errorCode: error?.code ?? null,
        sentAudioBytes,
      }),
    );
  }
}

function relayEndToClient(end: SttSessionEnd): {
  close: RealtimeCloseCode;
  error: Omit<RealtimeError, "eventId">;
  itemMessage: string;
} {
  const itemMessage = "The session ended before this item was transcribed.";
  switch (end.cause) {
    case "shutdown":
      return {
        close: REALTIME_CLOSE_CODES.goingAway,
        error: {
          type: "server_error",
          code: "server_shutting_down",
          message: "The server is shutting down.",
        },
        itemMessage,
      };
    case "expired":
      return {
        close: REALTIME_CLOSE_CODES.normal,
        error: {
          type: "invalid_request_error",
          code: "session_expired",
          message: "The session reached its maximum duration.",
        },
        itemMessage,
      };
    case "audio_backlog":
      return {
        close: REALTIME_CLOSE_CODES.tryAgainLater,
        error: {
          type: "server_error",
          code: "audio_backlog",
          message: "Audio arrived faster than the model could transcribe it.",
        },
        itemMessage,
      };
    case "endpoint_unavailable":
      return {
        close: REALTIME_CLOSE_CODES.internal,
        error: {
          type: "server_error",
          code: "model_unavailable",
          message: "The model was stopped during the session.",
        },
        itemMessage,
      };
    default:
      return {
        close: REALTIME_CLOSE_CODES.internal,
        error: {
          type: "server_error",
          code: "upstream_disconnected",
          message: "The transcription node failed or disconnected.",
        },
        itemMessage,
      };
  }
}
