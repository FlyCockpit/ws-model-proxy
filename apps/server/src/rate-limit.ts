import { createHash } from "node:crypto";
import { isIP, SocketAddress } from "node:net";
import type { Session } from "@ws-model-proxy/auth";
import { env } from "@ws-model-proxy/env/server";
import type { Context, Next } from "hono";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { resolveClientIp } from "./client-ip.js";

export type RateLimiter = Pick<RateLimiterMemory, "consume" | "points">;

// ---------------------------------------------------------------------------
// Rate limiters
// ---------------------------------------------------------------------------
// Algorithm: "enhanced fixed window" (rate-limiter-flexible's default).
// This is NOT a true sliding window — it counts hits per fixed-duration bucket
// with partial-overlap weighting. Good enough for abuse prevention; don't
// replace it thinking the name is wrong.
//
// The supported v1 topology is exactly one web-service container and Postgres,
// so these process-local buckets protect that one server process. Multiple app
// replicas are unsupported while the limiters remain in memory: no limiter,
// including the per-account sign-in bucket, claims a cross-replica budget.
// Introduce a shared durable store before supporting horizontal scaling.
// ---------------------------------------------------------------------------

/**
 * Built-in limits. Durations are seconds. Operators tune only the budget, with
 * `WMP_RATE_LIMIT_SCALE`: every `points` value goes through `scaledPoints`,
 * while windows and block durations stay fixed.
 */
export const DEFAULTS = {
  rpc: { points: 100, duration: 60 },
  auth: { points: 10, duration: 60, blockDuration: 15 * 60 },
  signinFailure: { points: 10, duration: 15 * 60, blockDuration: 10 * 60 },
  signup: { points: 3, duration: 60 * 60, blockDuration: 60 * 60 },
  emailRecipient: { points: 3, duration: 60 * 60, blockDuration: 0 },
  /**
   * `/api/auth/request-password-reset` per client (IPv4 address, IPv6 /64), on top of Better
   * Auth's own limit for this route (same budget, keyed by single address).
   */
  passwordResetRequest: { points: 3, duration: 60 },
  signupRecipient: { points: 6, duration: 60 * 60, blockDuration: 0 },
  mcp: { points: 120, duration: 60 },
  mcpConsent: { points: 30, duration: 60 },
  mcpRegistration: { points: 60, duration: 60 * 60 },
  enrollmentExchangeIp: { points: 10, duration: 15 * 60 },
  enrollmentExchangeUser: { points: 20, duration: 60 * 60 },
  /** Public invite lookups (`auth.inviteInfo`), per client IP: like sign-in. */
  inviteInfo: { points: 10, duration: 60, blockDuration: 15 * 60 },
  /**
   * Public email-delivery checks (`auth.verifyEmailTransport`), per client IP: like the
   * invite lookup. The verdict is served from a shared 60s cache; this bounds how often
   * anyone can ask (each refusal is also charged, so a caller cannot probe the limiter).
   */
  verifyEmailTransport: { points: 10, duration: 60, blockDuration: 15 * 60 },
  /**
   * Relay websocket upgrades (`/api/cli/ws`) that fail before a node is known (no or bad
   * credential, unsupported subprotocol), per client IP. Only failures spend it, so honest
   * nodes behind one NAT never share this budget, however many connect at once.
   */
  relayUpgradeIp: { points: 30, duration: 60, blockDuration: 5 * 60 },
  /** Authenticated relay upgrades, per node: bounds one node's reconnect storm. */
  relayUpgradeNode: { points: 10, duration: 60, blockDuration: 5 * 60 },
  /**
   * Browser node event streams (`/api/dashboard/events`), per client IP before the session is
   * read, then per user. Their own buckets, never `rpcLimiter`: every tab reconnecting after a
   * deploy must not use up the budget of the requests the pages make next.
   */
  nodeEventsIp: { points: 60, duration: 60 },
  nodeEventsUser: { points: 40, duration: 60 },
} as const;

/** A built-in points budget times `WMP_RATE_LIMIT_SCALE`, rounded, never below 1. */
export function scaledPoints(points: number): number {
  return Math.max(1, Math.round(points * env.WMP_RATE_LIMIT_SCALE));
}

/**
 * Auth limiter — strict, applied to /api/auth/* to defend against
 * credential-stuffing and account-enumeration attacks.
 *
 * 10 requests / 60 s per key. Offenders are blocked for 15 minutes.
 */
export const authLimiter = new RateLimiterMemory({
  keyPrefix: "rl:auth",
  points: scaledPoints(DEFAULTS.auth.points),
  duration: DEFAULTS.auth.duration,
  blockDuration: DEFAULTS.auth.blockDuration,
});

/**
 * Per-account failed password sign-ins for the supported single-server
 * deployment. The general auth limiter is keyed by IP, so it cannot bound a
 * password-stuffing campaign that rotates source addresses. This counter is
 * reserved before the credential check and kept only for Better Auth's
 * `INVALID_EMAIL_OR_PASSWORD` response; successes, session-creation failures,
 * and pre-credential failures refund it to avoid a lockout lever.
 */
export const signinFailureLimiter = new RateLimiterMemory({
  keyPrefix: "rl:signin-fail",
  points: scaledPoints(DEFAULTS.signinFailure.points),
  duration: DEFAULTS.signinFailure.duration,
  blockDuration: DEFAULTS.signinFailure.blockDuration,
});

/**
 * Whole-service budget for unauthenticated RFC 7591 registrations. Unlike an
 * IP bucket, this still bounds durable client-row creation when callers rotate
 * addresses. The supported deployment is one web-service process; introduce
 * a shared store before operating multiple replicas.
 */
export const mcpClientRegistrationLimiter = new RateLimiterMemory({
  keyPrefix: "rl:mcp-registration",
  points: scaledPoints(DEFAULTS.mcpRegistration.points),
  duration: DEFAULTS.mcpRegistration.duration,
});

/**
 * Signup limiter — very strict, applied to /api/auth/sign-up/* to prevent
 * account-creation spam. 3 requests / 3600 s per key with a 1-hour block.
 *
 * Must be mounted BEFORE the general authLimiter so signup traffic hits this
 * tighter limit first; the authLimiter still applies as a second layer.
 */
export const signupLimiter = new RateLimiterMemory({
  keyPrefix: "rl:signup",
  points: scaledPoints(DEFAULTS.signup.points),
  duration: DEFAULTS.signup.duration,
  blockDuration: DEFAULTS.signup.blockDuration,
});

/**
 * RPC limiter — general, applied to /rpc/* for normal API traffic.
 *
 * 100 requests / 60 s per key.
 */
export const rpcLimiter = new RateLimiterMemory({
  keyPrefix: "rl:rpc",
  points: scaledPoints(DEFAULTS.rpc.points),
  duration: DEFAULTS.rpc.duration,
});

/**
 * `/v1/realtime` upgrades, per client IP, before authentication (failed
 * authentications count). A session is long-lived, so an honest client opens
 * few; 30 per minute leaves room for reconnect loops behind one address.
 */
export const REALTIME_UPGRADE_POINTS = 30;
export const REALTIME_UPGRADE_DURATION_SECONDS = 60;
export const realtimeUpgradeLimiter = new RateLimiterMemory({
  keyPrefix: "rl:realtime",
  points: REALTIME_UPGRADE_POINTS,
  duration: REALTIME_UPGRADE_DURATION_SECONDS,
});

/**
 * Relay websocket upgrades. Their own buckets, never `authLimiter`: a node reconnecting in a
 * loop must not lock its owner out of sign-in from the same address. An address whose failed
 * upgrades (bad or missing credential, unsupported subprotocol) used up the per-IP bucket is
 * refused before the credential is checked; an authenticated upgrade is charged to the node's
 * own bucket instead (see `relayUpgradeFailureBudget` / `chargeRelayUpgradeFailure`).
 */
export const relayUpgradeIpLimiter = new RateLimiterMemory({
  keyPrefix: "rl:relay-ip",
  points: scaledPoints(DEFAULTS.relayUpgradeIp.points),
  duration: DEFAULTS.relayUpgradeIp.duration,
  blockDuration: DEFAULTS.relayUpgradeIp.blockDuration,
});

export const nodeEventsIpLimiter = new RateLimiterMemory({
  keyPrefix: "rl:node-events-ip",
  points: scaledPoints(DEFAULTS.nodeEventsIp.points),
  duration: DEFAULTS.nodeEventsIp.duration,
});

export const nodeEventsUserLimiter = new RateLimiterMemory({
  keyPrefix: "rl:node-events-user",
  points: scaledPoints(DEFAULTS.nodeEventsUser.points),
  duration: DEFAULTS.nodeEventsUser.duration,
});

export const relayUpgradeNodeLimiter = new RateLimiterMemory({
  keyPrefix: "rl:relay-node",
  points: scaledPoints(DEFAULTS.relayUpgradeNode.points),
  duration: DEFAULTS.relayUpgradeNode.duration,
  blockDuration: DEFAULTS.relayUpgradeNode.blockDuration,
});

/**
 * Whether this address may still try a relay upgrade: its failures have not used up the
 * per-IP bucket. Only reads the bucket, so concurrent honest upgrades spend nothing. An
 * unexpected limiter error fails open, like the middleware.
 */
export async function relayUpgradeFailureBudget(key: string): Promise<ExchangeLimit> {
  try {
    const state = await relayUpgradeIpLimiter.get(key);
    if (state && state.consumedPoints >= relayUpgradeIpLimiter.points) {
      return { allowed: false, retryAfterMs: state.msBeforeNext };
    }
  } catch {
    // Fail open.
  }
  return { allowed: true };
}

/** Charges one failed relay upgrade to its address (blocking it once the budget is spent). */
export async function chargeRelayUpgradeFailure(key: string): Promise<void> {
  try {
    await relayUpgradeIpLimiter.consume(key);
  } catch {
    // Over the budget (now blocked), or a limiter error: nothing else to do.
  }
}

/**
 * Enrollment-code exchanges (`POST /api/node/enroll`, lane A1), per client IP. A code is a
 * pre-approved secret, so a caller guessing codes spends its own IP budget; the exchange also
 * charges the code's owner (per user) once the code is known. No `blockDuration`: an honest
 * installer that retried too fast recovers within one window. Per process, like every limiter
 * here. Budgets from contracts/http.ts: 10 per IP per 15 minutes, 20 per code owner per hour
 * (before `WMP_RATE_LIMIT_SCALE`).
 */
export const enrollmentExchangeIpLimiter = new RateLimiterMemory({
  keyPrefix: "rl:enroll-ip",
  points: scaledPoints(DEFAULTS.enrollmentExchangeIp.points),
  duration: DEFAULTS.enrollmentExchangeIp.duration,
});

export const enrollmentExchangeUserLimiter = new RateLimiterMemory({
  keyPrefix: "rl:enroll-user",
  points: scaledPoints(DEFAULTS.enrollmentExchangeUser.points),
  duration: DEFAULTS.enrollmentExchangeUser.duration,
});

export const inviteInfoLimiter = new RateLimiterMemory({
  keyPrefix: "rl:invite-info",
  points: scaledPoints(DEFAULTS.inviteInfo.points),
  duration: DEFAULTS.inviteInfo.duration,
  blockDuration: DEFAULTS.inviteInfo.blockDuration,
});

/**
 * Public email-delivery checks (`auth.verifyEmailTransport`), per client IP. Mirrors the
 * invite-lookup budget: the SMTP handshake behind it is shared through the api package's
 * 60s single-flight cache, so this bounds how often anyone can ask, not how often the mail
 * server is contacted. In-memory, per server process, like every limiter here.
 */
export const verifyEmailTransportLimiter = new RateLimiterMemory({
  keyPrefix: "rl:verify-email-transport",
  points: scaledPoints(DEFAULTS.verifyEmailTransport.points),
  duration: DEFAULTS.verifyEmailTransport.duration,
  blockDuration: DEFAULTS.verifyEmailTransport.blockDuration,
});

/** Charges one invite lookup to this client address; false when it is over its budget. */
export async function consumeInviteLookup(clientIp: string): Promise<boolean> {
  try {
    await inviteInfoLimiter.consume(clientIp);
    return true;
  } catch {
    return false;
  }
}

/**
 * Charges one email-delivery check to this client address; false when it is over its
 * budget. Every call is charged (the answer may be a cached verdict, but asking is what
 * costs), so a blocked address recovers only after its block expires.
 */
export async function consumeVerifyEmailTransport(clientIp: string): Promise<boolean> {
  try {
    await verifyEmailTransportLimiter.consume(clientIp);
    return true;
  } catch {
    return false;
  }
}

export type ExchangeLimit = { allowed: true } | { allowed: false; retryAfterMs: number };

/** Gives back one point of a successful exchange (an honest fleet's enrollments do not add up). */
export async function refundEnrollmentExchange(
  limiter: Pick<RateLimiterMemory, "reward">,
  key: string,
): Promise<void> {
  try {
    await limiter.reward(createHash("sha256").update(key).digest("base64url"), 1);
  } catch {
    // A failed refund only keeps the point charged.
  }
}

/**
 * Charges one enrollment exchange to a limiter key (the client IP, then the code owner's
 * user id). An unexpected limiter error fails open, like the middleware.
 */
export async function consumeEnrollmentExchange(
  limiter: RateLimiter,
  key: string,
): Promise<ExchangeLimit> {
  try {
    await limiter.consume(createHash("sha256").update(key).digest("base64url"));
    return { allowed: true };
  } catch (rejection: unknown) {
    if (rejection instanceof RateLimiterRes) {
      return { allowed: false, retryAfterMs: rejection.msBeforeNext };
    }
    console.error(
      `[rate-limit] Unexpected enrollment limiter error, failing open: (${
        rejection instanceof Error ? (rejection.constructor?.name ?? "Error") : typeof rejection
      })`,
    );
    return { allowed: true };
  }
}

/**
 * Email-recipient limiter — caps how much mail a single ADDRESS can be sent
 * from anonymous endpoints that accept a recipient in the body
 * (`/api/auth/send-verification-email`, `/api/auth/request-password-reset`).
 * Signup mails one too and gets its own bucket — see `signupRecipientLimiter`.
 *
 * Other limiters key on client IP (or user id). That bounds one caller, not
 * one mailbox. Rotating IPs multiply the IP ceiling into a victim's inbox.
 * Keyed on normalized recipient (lowercased + trimmed). Always on.
 *
 * `blockDuration` is 0: keying on an attacker-supplied identifier
 * must not become an unauthenticated lockout lever on password reset.
 */
export const emailRecipientLimiter = new RateLimiterMemory({
  keyPrefix: "rl:email-to",
  points: scaledPoints(DEFAULTS.emailRecipient.points),
  duration: DEFAULTS.emailRecipient.duration,
  blockDuration: DEFAULTS.emailRecipient.blockDuration,
});

/**
 * Password-reset requests per client, keyed by `clientNetworkKey` (IPv6 by /64, so rotating
 * addresses inside one allocation share a budget). See `DEFAULTS.passwordResetRequest`.
 */
export const passwordResetRequestLimiter = new RateLimiterMemory({
  keyPrefix: "rl:pw-reset",
  points: scaledPoints(DEFAULTS.passwordResetRequest.points),
  duration: DEFAULTS.passwordResetRequest.duration,
});

/**
 * A client IP as a rate-limit key: an IPv4 address as is; an IPv6 address by its /64 prefix
 * (one subscriber allocation) in canonical form, so every spelling of one network shares a key;
 * an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`, any spelling) as its IPv4 address. A zone id
 * (`%eth0`) is dropped. Anything that is not an IP (e.g. "unknown") is returned unchanged.
 *
 * Validation and canonicalization are Node's (`SocketAddress.parse`, inet_ntop form); only the
 * canonical text is expanded here.
 */
export function clientNetworkKey(ip: string): string {
  if (isIP(ip) === 4) return ip;
  const bare = ip.split("%")[0] ?? "";
  if (isIP(bare) !== 6) return ip;
  const canonical = SocketAddress.parse(`[${bare}]:0`)?.address;
  if (!canonical) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(canonical);
  if (mapped?.[1]) return mapped[1];
  const groups = expandIpv6(canonical);
  if (!groups) return ip;
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}

/** The eight 16-bit groups of a valid IPv6 text; a dotted IPv4 tail counts as two groups. */
function expandIpv6(text: string): number[] | null {
  let rest = text;
  const tail: number[] = [];
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(rest);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2, 6).map(Number) as [number, number, number, number];
    tail.push((a << 8) | b, (c << 8) | d);
    rest = dotted[1] ?? "";
    if (!rest.endsWith("::")) rest = rest.slice(0, -1);
  }
  const hex = (part: string) =>
    part === "" ? [] : part.split(":").map((g) => Number.parseInt(g, 16));
  const halves = rest.split("::");
  let groups: number[];
  if (halves.length === 1) {
    groups = [...hex(rest), ...tail];
  } else {
    const head = hex(halves[0] ?? "");
    const back = [...hex(halves[1] ?? ""), ...tail];
    groups = [
      ...head,
      ...Array<number>(Math.max(0, 8 - head.length - back.length)).fill(0),
      ...back,
    ];
  }
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

/**
 * Same idea as `emailRecipientLimiter`, for `/api/auth/sign-up/email`.
 * Separate bucket so a signup flood cannot eat a legitimate reset budget.
 */
export const signupRecipientLimiter = new RateLimiterMemory({
  keyPrefix: "rl:signup-to",
  points: scaledPoints(DEFAULTS.signupRecipient.points),
  duration: DEFAULTS.signupRecipient.duration,
  blockDuration: DEFAULTS.signupRecipient.blockDuration,
});

/**
 * Normalize a recipient into a rate-limit key.
 *
 * Lowercase + trim only. Deliberately NOT provider-specific canonicalization
 * (Gmail dots / `+tag`): those rules differ per provider, and collapsing
 * tags would let one abusive address consume a different user's budget.
 */
export function emailRateLimitKey(email: string): string {
  return email.trim().toLowerCase();
}

/** Hash the normalized address so limiter storage never contains raw email. */
export function signinFailureKey(email: string): string {
  return `em:${createHash("sha256").update(emailRateLimitKey(email)).digest("base64url")}`;
}

// ---------------------------------------------------------------------------
// Middleware factory
// ---------------------------------------------------------------------------

/**
 * Resolve the rate-limit key for a request.
 *
 * Priority:
 * 1. Authenticated user → session.user.id (so limits follow the account, not the IP)
 * 2. Anonymous → the real client IP (`resolveClientIp`, proxy-aware) → "unknown"
 *
 * The session is resolved once per request by `sessionMiddleware` and read
 * here from the Hono context. Routes that don't mount `sessionMiddleware`
 * (or the rate-limit unit test) leave `c.get("session")` undefined; we fall
 * through to IP keying in that case.
 */
function resolveKey(c: Context): string {
  const existing = c.get("session") as Session | null | undefined;
  if (existing?.user?.id) {
    return `uid:${existing.user.id}`;
  }

  return resolveClientIp(c);
}

export function setRateLimitHeaders(c: Context, limiter: RateLimiter, res: RateLimiterRes) {
  const limit = limiter.points;
  const remaining = Math.max(0, res.remainingPoints);
  // msBeforeNext is ms until the current window resets
  const resetEpochSeconds = Math.ceil((Date.now() + res.msBeforeNext) / 1000);

  c.header("X-RateLimit-Limit", String(limit));
  c.header("X-RateLimit-Remaining", String(remaining));
  c.header("X-RateLimit-Reset", String(resetEpochSeconds));
}

/**
 * Optional per-middleware overrides for `createRateLimiterMiddleware`.
 * All fields are optional; omitting the options object entirely keeps the
 * default key resolution (session user id → client IP) for every existing
 * caller, byte-identically.
 */
export interface RateLimiterMiddlewareOptions {
  /**
   * Custom rate-limit key resolver for this middleware instance.
   *
   * Use when a limiter needs a different key domain than the default
   * session/IP keying (e.g. the MCP OAuth limiters key on prefixed IP or
   * prefixed verified-identity keys). SECURITY: never build a PRE-AUTH
   * bucket key from request-supplied token bytes or any digest of them —
   * an attacker choosing the token chooses the bucket. Post-auth buckets
   * may key on verified claims only (e.g. `sub` + `client_id`).
   */
  resolveKey?: (c: Context) => string;
}

/**
 * Create a Hono middleware that enforces a `rate-limiter-flexible` limiter.
 *
 * On rejection → 429 JSON with rate-limit + Retry-After headers.
 */
export function createRateLimiterMiddleware(
  limiter: RateLimiter,
  options: RateLimiterMiddlewareOptions = {},
) {
  const resolveRequestKey = options.resolveKey ?? resolveKey;
  return async (c: Context, next: Next) => {
    const key = resolveRequestKey(c);

    try {
      const res = await limiter.consume(key);
      setRateLimitHeaders(c, limiter, res);
      await next();
    } catch (rlResult: unknown) {
      if (rlResult instanceof RateLimiterRes) {
        // Rate limit exceeded — reject with 429
        setRateLimitHeaders(c, limiter, rlResult);
        const retryAfter = Math.ceil(rlResult.msBeforeNext / 1000);
        c.header("Retry-After", String(retryAfter));
        return c.json({ error: "Too many attempts. Please wait a moment and try again." }, 429);
      }

      // Sanitized (L19): constructor name / typeof only — limiter rejections
      // can be arbitrary objects; the fail-open policy is unchanged.
      console.error(
        `[rate-limit] Unexpected limiter error, failing open: (${
          rlResult instanceof Error ? (rlResult.constructor?.name ?? "Error") : typeof rlResult
        })`,
      );
      await next();
    }
  };
}
