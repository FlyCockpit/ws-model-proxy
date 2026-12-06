import { upgradeWebSocket, type WebSocketLike } from "@hono/node-server";
import type { Context, MiddlewareHandler } from "hono";
import type { WSContext, WSEvents } from "hono/ws";
import { WebSocket } from "ws";
import { resolveClientIp } from "../../client-ip.js";
import { createRateLimiterMiddleware, realtimeUpgradeLimiter } from "../../rate-limit.js";
import { relaySessionManager } from "../../relay/session-manager.js";
import type { CapacityAdmissionRuntime } from "../capacity/runtime.js";
import { clientCredential } from "../client-credential.js";
import { openAiErrorBody } from "../openai-errors.js";
import { type ApiKeyIdentity, authenticateApiKey } from "../resolve.js";
import { createRealtimeAuthorizer } from "./authorize.js";
import { createRealtimeAdmit } from "./capacity.js";
import { REALTIME_KEY_SUBPROTOCOL_PREFIX, REALTIME_PATH } from "./constants.js";
import { REALTIME_MODEL_MAX_BYTES } from "./events.js";
import {
  type RealtimeAdmission,
  type RealtimeSessionCounters,
  realtimeSessionCounters,
} from "./limits.js";
import { RealtimeSessionMeter } from "./metering.js";
import {
  type RealtimeRegistration,
  type RealtimeSessionRegistry,
  realtimeSessionRegistry,
} from "./registry.js";
import {
  credentialEndedError,
  credentialRef,
  type RealtimeRequester,
  requesterTokenId,
  targetAccess,
  tokenRequester,
} from "./requester.js";
import { createRealtimeRouter, type RealtimeResolvedTarget } from "./routing.js";
import {
  REALTIME_CLOSE_CODES,
  type RealtimeClientSocket,
  type RealtimeRelay,
  type RealtimeRouter,
  type RealtimeSessionHooks,
  RealtimeTranscriptionSession,
} from "./transcription-session.js";

/**
 * `GET /v1/realtime?intent=transcription` (design §2): the OpenAI Realtime
 * transcription subset over a WebSocket, for API keys.
 *
 * Upgrade checks, in order: an upgrade request (426), not draining (503), the
 * per-IP pre-auth limiter (429, failed authentications count), a query of
 * only `intent=transcription` and an optional `model` (400; a credential in
 * the URL is refused, never read), the credential (401), then the live
 * session caps per key, user and server (429). The credential is the
 * `Authorization: Bearer` header or, for browsers, the subprotocol pair
 * `realtime` + `openai-insecure-api-key.<key>`; the server selects only
 * `realtime` and never echoes the key. It goes through the same
 * `authenticateApiKey` as every `/v1` route; no cookie session
 * is ever read here, so there is no CSRF surface.
 *
 * The admission taken before the upgrade is released exactly once: by the
 * session when it ends, or here when the handshake never completes.
 */

export { REALTIME_KEY_SUBPROTOCOL_PREFIX, REALTIME_PATH };
export const REALTIME_INTENT = "transcription";
/** WebSocket ping cadence and how long a client may stay silent. */
export const REALTIME_PING_INTERVAL_MS = 25_000;
export const REALTIME_PONG_TIMEOUT_MS = 60_000;
/** An admitted upgrade whose socket never opens gives its admission back after this. */
export const REALTIME_OPEN_GUARD_MS = 10_000;

export type RealtimeEndpointDeps = {
  relay: RealtimeRelay & {
    getOnlineNodeIds(): string[];
    isDraining(): boolean;
  };
  counters: RealtimeSessionCounters;
  registry: RealtimeSessionRegistry;
  authenticate: (secret: string) => Promise<ApiKeyIdentity | null>;
  capacityRuntime?: CapacityAdmissionRuntime;
  /** Tests replace the send claim (the default is the HTTP send's locked check). */
  authorizeOpen?: (requester: {
    tokenId: string | null;
    userId: string;
  }) => NonNullable<RealtimeSessionHooks["authorizeOpen"]>;
  /** Tests replace the usage meter (the default writes RelayRequest rows). */
  createMeter?: (
    requester: ConstructorParameters<typeof RealtimeSessionMeter>[0],
  ) => Pick<RealtimeSessionMeter, "opened" | "itemFinished" | "ended">;
  /** Tests replace the database router. */
  router?: (input: {
    requester: RealtimeRequester;
    onResolved: (target: RealtimeResolvedTarget, model: string) => void;
  }) => RealtimeRouter;
};

export function productionRealtimeDeps(
  capacityRuntime?: CapacityAdmissionRuntime,
): RealtimeEndpointDeps {
  return {
    relay: relaySessionManager,
    counters: realtimeSessionCounters,
    registry: realtimeSessionRegistry,
    authenticate: (secret) => authenticateApiKey(secret),
    ...(capacityRuntime ? { capacityRuntime } : {}),
  };
}

/** One admitted upgrade: who it acts for, its session-cap admission and `?model=`. */
export type RealtimeAuth = {
  requester: RealtimeRequester;
  admission: RealtimeAdmission;
  model: string | null;
};

export type RealtimeVariables = { realtimeAuth: RealtimeAuth };

function errorResponse(
  c: Context,
  status: 400 | 401 | 426 | 429 | 503,
  type: string,
  code: string,
  message: string,
) {
  if (status === 401) c.header("www-authenticate", 'Bearer error="invalid_token"');
  return c.json(openAiErrorBody({ message, type, code }), status);
}

/**
 * The key from the headers (Bearer, x-api-key, api-key) or the subprotocol; null when absent or
 * when two different keys were offered (refused, never resolved in favor of one).
 */
function realtimeSecret(headers: Headers): string | null {
  const credential = clientCredential(headers);
  if (credential.kind === "conflict") return null;
  const offered = subprotocolSecret(headers.get("sec-websocket-protocol") ?? undefined);
  if (credential.kind === "key" && offered !== null && offered !== credential.key) return null;
  return credential.kind === "key" ? credential.key : offered;
}

/** The offered subprotocols, trimmed. */
export function offeredSubprotocols(header: string | undefined): string[] {
  return (header ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/** The token from `openai-insecure-api-key.<token>`, if offered. */
export function subprotocolSecret(header: string | undefined): string | null {
  for (const protocol of offeredSubprotocols(header)) {
    if (protocol.startsWith(REALTIME_KEY_SUBPROTOCOL_PREFIX)) {
      const secret = protocol.slice(REALTIME_KEY_SUBPROTOCOL_PREFIX.length);
      return secret.length > 0 ? secret : null;
    }
  }
  return null;
}

const encoder = new TextEncoder();

/** The query: `intent=transcription` once, `model` at most once, nothing else. */
export function readRealtimeQuery(
  url: string,
): { ok: true; model: string | null } | { ok: false; code: string; message: string } {
  const params = new URL(url).searchParams;
  for (const key of new Set(params.keys())) {
    if (key === "intent" || key === "model") continue;
    if (/key|token|auth|secret/i.test(key)) {
      return {
        ok: false,
        code: "credential_in_url",
        message:
          "Send the API key in the Authorization header or the realtime subprotocol, never in the URL.",
      };
    }
    return { ok: false, code: "unknown_parameter", message: "Unknown query parameter." };
  }
  const intents = params.getAll("intent");
  if (intents.length !== 1 || intents[0] !== REALTIME_INTENT) {
    return {
      ok: false,
      code: "unsupported_intent",
      message: "Only intent=transcription is supported.",
    };
  }
  const models = params.getAll("model");
  if (models.length > 1) {
    return { ok: false, code: "invalid_value", message: "Give 'model' at most once." };
  }
  const model = models[0];
  if (model === undefined) return { ok: true, model: null };
  if (
    model.length === 0 ||
    !model.isWellFormed() ||
    model.includes("\0") ||
    encoder.encode(model).byteLength > REALTIME_MODEL_MAX_BYTES
  ) {
    return { ok: false, code: "invalid_value", message: "'model' must be a model name." };
  }
  return { ok: true, model };
}

export function createRealtimeWebsocketMiddleware(
  deps: RealtimeEndpointDeps = productionRealtimeDeps(),
): MiddlewareHandler<{ Variables: RealtimeVariables }> {
  const rateLimit = createRateLimiterMiddleware(realtimeUpgradeLimiter, {
    // Pre-auth: keyed by address only, never by credential bytes.
    resolveKey: (c) => `ip:${resolveClientIp(c)}`,
  });
  return async (c, next) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return errorResponse(
        c,
        426,
        "invalid_request_error",
        "upgrade_required",
        "WebSocket upgrade required.",
      );
    }
    if (deps.relay.isDraining() || deps.registry.closing) {
      return errorResponse(
        c,
        503,
        "server_error",
        "server_shutting_down",
        "The server is shutting down.",
      );
    }
    const limited = await rateLimit(c, async () => undefined);
    if (limited instanceof Response) return limited;
    const query = readRealtimeQuery(c.req.url);
    if (!query.ok) return errorResponse(c, 400, "invalid_request_error", query.code, query.message);
    const secret = realtimeSecret(c.req.raw.headers);
    if (!secret) {
      return errorResponse(c, 401, "invalid_request_error", "invalid_api_key", "Missing API key.");
    }
    const token = await deps.authenticate(secret);
    if (!token) {
      return errorResponse(
        c,
        401,
        "invalid_request_error",
        "invalid_api_key",
        "Invalid or revoked API key.",
      );
    }
    // The session caps, before the upgrade and before any relay session.
    const requester = tokenRequester(token);
    const admitted = deps.counters.acquire({
      tokenId: requester.limitKey,
      userId: requester.userId,
    });
    if (!admitted.ok) {
      return errorResponse(
        c,
        429,
        "invalid_request_error",
        "rate_limited",
        "Too many live transcription sessions.",
      );
    }
    c.set("realtimeAuth", { requester, admission: admitted.admission, model: query.model });
    try {
      await next();
    } finally {
      // Hono records a handler's throw in `c.error` instead of rethrowing.
      // No socket will ever own this admission then; a handshake that fails
      // later is covered by the open guard in the socket events. Release is
      // idempotent.
      if (c.error) admitted.admission.release();
    }
  };
}

function rawSocket(ws: WSContext<WebSocketLike>): WebSocket | null {
  const raw = ws.raw;
  return raw instanceof WebSocket ? raw : null;
}

/** The socket events of one admitted upgrade. Exported for the wiring tests. */
export function realtimeSocketEvents(
  auth: RealtimeAuth,
  deps: RealtimeEndpointDeps,
): WSEvents<WebSocketLike> {
  let session: RealtimeTranscriptionSession | null = null;
  let handoff: "pending" | "opened" | "timed_out" = "pending";
  let keepalive: ReturnType<typeof setInterval> | null = null;
  // The handshake can fail after the middleware admitted it (the client
  // vanished, the server is closing): onOpen then never runs. An atomic
  // handoff latch guarantees a late onOpen cannot run after admission release.
  const guard = setTimeout(() => {
    if (handoff !== "pending") return;
    handoff = "timed_out";
    auth.admission.release();
  }, REALTIME_OPEN_GUARD_MS);
  guard.unref?.();
  const stopKeepalive = () => {
    if (keepalive) clearInterval(keepalive);
    keepalive = null;
  };

  const openSession = (ws: WSContext<WebSocketLike>) => {
    const raw = rawSocket(ws);
    let paused = false;
    let lastPong = Date.now();
    const client: RealtimeClientSocket = {
      send: (text) => ws.send(text),
      close: (code, reason) => ws.close(code, reason),
      pause: () => {
        paused = true;
        raw?.pause();
      },
      resume: () => {
        paused = false;
        lastPong = Date.now();
        raw?.resume();
      },
      bufferedAmount: () => raw?.bufferedAmount ?? 0,
    };
    const holder: { registration: RealtimeRegistration | null } = { registration: null };
    const onResolved = (target: RealtimeResolvedTarget, model: string) =>
      holder.registration?.resolved(target, model);
    const identity = auth.requester;
    const router = deps.router
      ? deps.router({ requester: identity, onResolved })
      : createRealtimeRouter({
          access: targetAccess(identity),
          onlineNodeIds: () => deps.relay.getOnlineNodeIds(),
          onResolved,
        });
    const requester = { tokenId: requesterTokenId(identity), userId: identity.userId };
    const token = identity.credential.kind === "token" ? identity.credential.token : null;
    // Attributed as the HTTP request of the same credential: an API key's
    // request, or a Chat Test request with no key.
    const meterRequester = {
      userId: identity.userId,
      source: token ? ("API_KEY" as const) : ("TEST" as const),
      tokenId: token?.id ?? null,
      tokenLookupPrefix: token?.lookupPrefix ?? null,
    };
    const meter = deps.createMeter
      ? deps.createMeter(meterRequester)
      : new RealtimeSessionMeter(meterRequester);
    const hooks: RealtimeSessionHooks = {
      ...(deps.capacityRuntime ? { admit: createRealtimeAdmit(deps.capacityRuntime) } : {}),
      // Every open is a locked, authorized send, like an HTTP relay request.
      authorizeOpen: deps.authorizeOpen
        ? deps.authorizeOpen(requester)
        : createRealtimeAuthorizer(requester),
      opened: (candidate, info) => {
        holder.registration?.opened(candidate, info.lease);
        meter.opened(candidate);
      },
      itemFinished: (outcome) => meter.itemFinished(outcome),
      ended: (outcome) => {
        meter.ended(outcome);
        holder.registration?.remove();
        stopKeepalive();
      },
    };
    const created = new RealtimeTranscriptionSession({
      client,
      router,
      relay: deps.relay,
      admission: auth.admission,
      initialModel: auth.model,
      hooks,
      credentialEnded: credentialEndedError(identity.credential.kind),
    });
    session = created;
    const registration = deps.registry.add(created, credentialRef(identity), identity.userId);
    if (!registration || deps.relay.isDraining()) {
      registration?.remove();
      created.terminate(REALTIME_CLOSE_CODES.goingAway, {
        type: "server_error",
        code: "server_shutting_down",
        message: "The server is shutting down.",
      });
      return;
    }
    holder.registration = registration;
    const isOpen = () => created.status !== "closed";
    if (!isOpen()) return;
    created.start();
    if (raw && isOpen()) {
      raw.on("pong", () => {
        lastPong = Date.now();
      });
      keepalive = setInterval(() => {
        const now = Date.now();
        // Paused by us for backpressure: the backlog rules cover it.
        if (paused) {
          lastPong = now;
          return;
        }
        if (now - lastPong > REALTIME_PONG_TIMEOUT_MS) {
          raw.terminate();
          return;
        }
        try {
          raw.ping();
        } catch {
          // Closing; the close event ends the session.
        }
      }, REALTIME_PING_INTERVAL_MS);
      keepalive.unref?.();
    }
  };

  return {
    onOpen(_event, ws) {
      clearTimeout(guard);
      if (handoff !== "pending") {
        try {
          ws.close(REALTIME_CLOSE_CODES.tryAgainLater, "open_timeout");
        } catch {
          // Already closed.
        }
        return;
      }
      handoff = "opened";
      try {
        openSession(ws);
      } catch (error) {
        // Nothing may leak the admission (review 6b L1): whatever failed,
        // end the session (which releases it) or release it here, and close.
        console.error(
          "[realtime] session setup failed",
          error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error,
        );
        stopKeepalive();
        session?.terminate(REALTIME_CLOSE_CODES.internal, {
          type: "server_error",
          code: "server_error",
          message: "The session could not start.",
        });
        auth.admission.release();
        try {
          ws.close(REALTIME_CLOSE_CODES.internal, "server_error");
        } catch {
          // Already closed.
        }
      }
    },
    onMessage(event) {
      if (typeof event.data === "string") session?.handleText(event.data);
      else session?.handleBinary();
    },
    onClose() {
      stopKeepalive();
      session?.clientClosed();
    },
    onError() {
      stopKeepalive();
      session?.clientClosed();
    },
  };
}

export function realtimeUpgradeHandler(deps: RealtimeEndpointDeps = productionRealtimeDeps()) {
  return upgradeWebSocket((c: Context<{ Variables: RealtimeVariables }>) =>
    realtimeSocketEvents(c.get("realtimeAuth"), deps),
  );
}
