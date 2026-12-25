/**
 * SMTP reachability verdict, cached in-process.
 *
 * `verifyEmailTransport` is a PUBLIC procedure, so every login page visitor can
 * ask it. Each call used to run the transport handshake itself (connect + auth
 * against the app's SMTP host), which let a visitor turn the app into an SMTP
 * prober on every login. The handshake result is a property of the mail server,
 * not of the caller: one shared 60s cache (single-flight, so a burst of callers
 * waits for one handshake instead of starting their own) answers them all, and
 * a per-IP procedure budget bounds how often anyone can ask at all.
 *
 * `verifyTransport()` already never throws (it answers `false`); a rejection
 * from the injected `verify` is mapped to `false` anyway, and the single flight
 * is cleared in `.finally` so a failing probe can never wedge the cache.
 *
 * Modeled on `provider-catalog.ts`: single-threaded JS makes each cache
 * mutation atomic; `inflight` is the only coordination point.
 */
import { verifyTransport } from "@ws-model-proxy/mailer";

export const EMAIL_TRANSPORT_HEALTH_TTL_MS = 60_000;

export interface EmailTransportHealthOptions {
  /** The (never-throwing) transport probe; `false` when SMTP is unreachable or unconfigured. */
  verify: () => Promise<boolean>;
  /** Test hook: the clock. Defaults to `Date.now`. */
  now?: () => number;
  /** Test hook: the fresh window. Defaults to `EMAIL_TRANSPORT_HEALTH_TTL_MS`. */
  ttlMs?: number;
}

export interface EmailTransportHealth {
  /** `true` while the cached verdict is fresh, so no caller starts a handshake. */
  isFresh(): boolean;
}

/** A cached probe: call it for the (possibly cached) verdict. */
export type EmailTransportHealthProbe = (() => Promise<boolean>) & EmailTransportHealth;

export function createEmailTransportHealth(
  options: EmailTransportHealthOptions,
): EmailTransportHealthProbe {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? EMAIL_TRANSPORT_HEALTH_TTL_MS;
  let cached: { ok: boolean; at: number } | null = null;
  let inflight: Promise<boolean> | null = null;

  async function probe(): Promise<boolean> {
    try {
      return await options.verify();
    } catch {
      // `verifyTransport` never throws, but a probe that does is still just
      // "unreachable"; never surface it to the caller.
      return false;
    }
  }

  return Object.assign(
    async (): Promise<boolean> => {
      const cachedEntry = cached;
      if (cachedEntry && now() - cachedEntry.at < ttlMs) return cachedEntry.ok;
      if (!inflight) {
        inflight = probe().finally(() => {
          inflight = null;
        });
      }
      const ok = await inflight;
      cached = { ok, at: now() };
      return ok;
    },
    {
      isFresh(): boolean {
        const at = cached?.at;
        return at !== undefined && now() - at < ttlMs;
      },
    },
  );
}

/**
 * The process-wide cache `auth.verifyEmailTransport` serves. One instance so
 * every caller shares the same 60s verdict; `resetEmailTransportHealthForTest`
 * drops it so tests never see each other's cache.
 */
let sharedHealth: EmailTransportHealthProbe | null = null;

export function getEmailTransportHealth(): EmailTransportHealthProbe {
  // Same static import the router already pays for.
  sharedHealth ??= createEmailTransportHealth({ verify: verifyTransport });
  return sharedHealth;
}

/** Test hook: drop the singleton. Never called on request paths. */
export function resetEmailTransportHealthForTest(): void {
  sharedHealth = null;
}
