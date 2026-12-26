import { randomBytes } from "node:crypto";
import {
  FORWARDER_SLUG_MAX_LENGTH,
  slugifyForwarderSeed,
  validateForwarderSlug,
} from "@ws-model-proxy/config/forwarder-identifiers";
import {
  INVITE_IN_USE_CODE,
  shareInviteTokenFromHeaders,
} from "@ws-model-proxy/config/share-invite";
import prisma from "@ws-model-proxy/db";
import { deleteUserDurably } from "@ws-model-proxy/db/parent-deletion";
import { env } from "@ws-model-proxy/env/server";
import {
  isEmailConfigured,
  renderTwoFactorOtp,
  renderVerifyEmail,
  sendEmail,
} from "@ws-model-proxy/mailer";
import { BASE_ERROR_CODES, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { admin, twoFactor } from "better-auth/plugins";
import { z } from "zod";
import { afterUserUpdate, noteVerificationWrite } from "./account-activation";
import { getAdminInviteLocale } from "./admin-invite-locale";
import { finishAdminPasswordReset, secureAdminPasswordReset } from "./admin-password-reset";
import { sanitizedApiErrorLogLine } from "./api-error-logging";
import { authEmailDispatcher } from "./auth-email-dispatcher";
import { resolveAuthLogCall } from "./auth-logger-bridge";
import {
  passwordChangeRevocationTarget,
  revokeResetLinksOnPasswordChange,
  revokeUserCredentials,
  successfulPasswordChangeTarget,
} from "./credential-revocation";
import { createCredentialSetupAdapter } from "./credential-setup-adapter";
import { refuseUnexpectedIdentity } from "./expected-identity";
import { refuseImpersonationByInactiveAdmin } from "./impersonation-actor-fence";
import { refuseImpersonatedAuthWrite } from "./impersonation-read-only";
import { isUserBanned } from "./is-user-banned";
import { resolveMcpPlugins } from "./mcp-plugins";
import { revokeModelGrantsForUser } from "./model-grant";
import { createPasswordPepper } from "./password-pepper";
import {
  passwordResetOptions,
  preparePasswordResetFinalization,
  takeCommittedPasswordReset,
} from "./password-reset";
import { secureAccountBeforePasswordReset } from "./password-reset-before";
import { isResetLinkRedeemable, resetTokenOf } from "./password-reset-links";
import {
  fencePasswordSessionAfter,
  fencePasswordSessionBefore,
  recordSignUpCredential,
  recordTwoFactorChallenge,
} from "./password-sign-in-fence";
import {
  confirmPasswordWriteLocked,
  guardPasswordAccountCreate,
  guardPasswordAccountUpdate,
  markChangePasswordRevokeOtherSessions,
  passwordChangePreExistingResetLinkIds,
} from "./password-write-lock";
import { hasProvedEmail, recordProvedEmail } from "./proved-email";
import { notifySessionEnded, sessionEndCause } from "./session-ended-listeners";
import {
  acceptClaimedShareInviteToken,
  acceptShareInvitesForProvenEmail,
  claimShareInviteToken,
  isEmailVerificationPath,
  isPendingShareInviteToken,
} from "./share-invite-acceptance";
import { resolveSignupLocale } from "./signup-locale";
import {
  getSignupAccessState,
  resolveBootstrapAdminIdentity,
  SignupDisabledError,
} from "./signup-policy";
import {
  neutralizeSignUpResponse,
  noteInviteClaim,
  noteUserCreateAttempt,
  refuseSignUpInputBeforeLookup,
  releaseClaimOfFailedSignUp,
} from "./signup-response";
import {
  enforceTwoFactorIssuerOnBeforeHook,
  resolveTwoFactorIssuer,
  resolveTwoFactorLogoUrl,
  rewriteTwoFactorTotpUriResponse,
} from "./two-factor-totp-uri";
import { notifyUserBanned } from "./user-ban-listeners";
import {
  isAdminCreateUserPath,
  isPublicSignupPath,
  refuseUnprovedUserCreation,
  resolveUserCreatePolicy,
  toUserCreatePolicyInput,
} from "./user-create-policy";
import {
  mapSessionRefusalToForbidden,
  refuseAdminRestoreOfDeletingUser,
  refuseSessionForDeletingUser,
} from "./user-deletion-access-guard";
import { notifyUserDeleted, notifyUserDeletionMarked } from "./user-deletion-listeners";
import { refuseUndeletableUserBeforeCredentialDelete } from "./user-deletion-preflight";
import { withVerificationCallback } from "./verification-callback";

const isCrossOrigin = !!env.CORS_ORIGIN;
/** Email/SMTP is optional; when configured, verification is required. */
const emailConfigured = isEmailConfigured();
/** Canonical 2FA TOTP display-name issuer and logo URL for every otpauth:// URI. */
const twoFactorIssuer = resolveTwoFactorIssuer(env.VITE_APP_NAME);
const twoFactorLogoUrl = resolveTwoFactorLogoUrl({
  appOrigin: env.CORS_ORIGIN,
  baseUrl: env.BETTER_AUTH_URL,
});

/** Invite acceptance never fails the sign-up or update that triggered it. */
async function acceptInvitesQuietly(user: unknown): Promise<void> {
  const row = user as { id?: unknown; email?: unknown; emailVerified?: unknown } | null;
  if (!row || typeof row.id !== "string" || typeof row.email !== "string") return;
  try {
    // Without SMTP public signups are created "verified" without proof, so an e-mail match
    // counts only when verification is on (inviteAcceptance: otherwise the link is needed).
    await acceptShareInvitesForProvenEmail({
      id: row.id,
      email: row.email,
      emailVerified: emailConfigured && row.emailVerified === true,
    });
  } catch (error) {
    console.error("share invite acceptance failed", error instanceof Error ? error.name : "error");
  }
}

/** A reset callback proves commit; only the matching current durable mailbox proof admits shares. */
async function acceptCommittedResetInvitesQuietly(user: {
  id: string;
  email: string;
}): Promise<void> {
  if (!emailConfigured) return;
  try {
    const current = await prisma.user.findUnique({
      where: { id: user.id },
      select: { id: true, email: true, emailVerified: true, provedEmail: true },
    });
    if (
      current?.id === user.id &&
      current.email === user.email &&
      current.emailVerified === true &&
      hasProvedEmail(current)
    ) {
      await acceptInvitesQuietly(current);
    }
  } catch (error) {
    console.error(
      "reset share invite acceptance failed",
      error instanceof Error ? error.name : "error",
    );
  }
}

/**
 * A verify-email route verified this address: record it as proved. Without SMTP no verification
 * link reaches a mailbox, so nothing is proved. A failure leaves the address unproved (shares by
 * e-mail then go through an invite) and never fails the verification.
 */
async function recordProvedEmailQuietly(user: unknown): Promise<void> {
  const row = user as { id?: unknown; email?: unknown; emailVerified?: unknown } | null;
  if (!row || typeof row.id !== "string" || typeof row.email !== "string") return;
  if (!emailConfigured || row.emailVerified !== true) return;
  try {
    await recordProvedEmail({ id: row.id, email: row.email });
  } catch (error) {
    console.error("proved e-mail record failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * The invite token of a public sign-up request (the `x-wsmp-invite` header the sign-up page
 * sends); null on every other route, so the header opens nothing else.
 */
function signupInviteToken(
  context: { path?: unknown; headers?: Headers; request?: Request } | null | undefined,
): string | null {
  if (!isPublicSignupPath(typeof context?.path === "string" ? context.path : null)) return null;
  return shareInviteTokenFromHeaders(context?.headers ?? context?.request?.headers);
}

/**
 * The invite token each sign-up claimed in the user-create `before` hook, for its `after` hook.
 * Better Auth hands both hooks the same endpoint context object.
 */
const inviteClaims = new WeakMap<object, string>();

/** A slug change through Better Auth's update routes (see `databaseHooks.user.update`). */
function slugChangeRefused(): APIError {
  return new APIError("BAD_REQUEST", {
    message: "Change the account slug in the settings (settings.update), not here.",
    code: "SLUG_CHANGE_UNSUPPORTED",
  });
}

/** An e-mail change through Better Auth's update routes (see `databaseHooks.user.update`). */
function emailChangeRefused(): APIError {
  return new APIError("BAD_REQUEST", {
    message: "This app does not change account e-mail addresses.",
    code: "EMAIL_CHANGE_UNSUPPORTED",
  });
}

/** An admin asserting an address is verified (see `databaseHooks.user.update`). */
function adminVerificationRefused(): APIError {
  return new APIError("BAD_REQUEST", {
    message: "An e-mail address is verified only through the link mailed to it.",
    code: "EMAIL_VERIFICATION_BY_MAIL_ONLY",
  });
}

/** Better Auth's admin route that writes arbitrary user fields. */
const ADMIN_UPDATE_USER_PATH = "/admin/update-user";

/** A second sign-up with an invite link another e-mail's sign-up holds right now. */
function inviteInUseError(): APIError {
  return new APIError("CONFLICT", {
    code: INVITE_IN_USE_CODE,
    message: "This invite link is in use. Try again shortly.",
  });
}

/**
 * The invite link acceptance never fails the sign-up that carried it. A failure is logged with
 * the user id and the error class (never the token). The claim stays with this account's
 * e-mail, so the person can still accept the invite signed in (`auth.acceptInvite`).
 */
async function acceptClaimedInviteQuietly(user: unknown, token: string): Promise<void> {
  const row = user as { id?: unknown; email?: unknown } | null;
  if (!row || typeof row.id !== "string" || typeof row.email !== "string") return;
  try {
    const accepted = await acceptClaimedShareInviteToken({ id: row.id, email: row.email }, token);
    if (!accepted) console.error("share invite link acceptance refused", `user=${row.id}`);
  } catch (error) {
    console.error(
      "share invite link acceptance failed",
      `user=${row.id}`,
      error instanceof Error ? error.name : "error",
    );
  }
}

/**
 * The verification mail, in the recipient's locale. Better Auth's `additionalFields` are present
 * at runtime but the callback's `user` is typed against the base user shape (`locale` isn't on
 * it), so the row is read for the locale (the renderer falls back to en-US for any unsupported or
 * missing value). The callbackURL is rewritten to the locale-prefixed verify-email page with a
 * safe open-redirect guard; CORS_ORIGIN is the web origin on split-origin deploys so the absolute
 * callback lands on the app.
 */
async function deliverVerificationEmail(
  user: { id: string; email: string },
  url: string,
): Promise<void> {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: { locale: true },
  });
  const { subject, html } = renderVerifyEmail({
    url: withVerificationCallback(url, row?.locale, env.CORS_ORIGIN),
    locale: row?.locale ?? "en-US",
  });
  await sendEmail({ to: user.email, subject, html });
}

const userSlugInputSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const result = validateForwarderSlug(value);
    if (!result.ok) {
      ctx.addIssue({ code: "custom", message: `forwarderSlug.${result.reason}` });
    }
  });

function slugWithRandomSuffix(base: string): string {
  const suffix = randomBytes(4).toString("hex");
  const maxBaseLength = FORWARDER_SLUG_MAX_LENGTH - suffix.length - 1;
  return `${base.slice(0, maxBaseLength).replace(/-$/g, "")}-${suffix}`;
}

async function resolveUniqueUserSlug({
  requestedSlug,
  name,
  email,
}: {
  requestedSlug: string | undefined;
  name: string | undefined;
  email: string | undefined;
}): Promise<string> {
  if (requestedSlug) {
    const result = validateForwarderSlug(requestedSlug);
    if (!result.ok) {
      throw new Error(`forwarderSlug.${result.reason}`);
    }
    const existing = await prisma.user.findUnique({
      where: { slug: requestedSlug },
      select: { id: true },
    });
    if (existing) {
      throw new Error("forwarderSlug.taken");
    }
    return requestedSlug;
  }

  const seed = email?.split("@")[0] || name || "user";
  const fallback = `user-${randomBytes(4).toString("hex")}`;
  const base = slugifyForwarderSeed(seed, fallback);

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = attempt === 0 ? base : slugWithRandomSuffix(base);
    const existing = await prisma.user.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
  }

  return slugWithRandomSuffix("user");
}

export const passwordPepper = createPasswordPepper({
  secret: env.BETTER_AUTH_SECRET,
  previousSecret: env.BETTER_AUTH_SECRET_PREVIOUS,
});

export const auth = betterAuth({
  appName: twoFactorIssuer,
  // The shared client from @ws-model-proxy/db is ALREADY wrapped by the
  // db-seam shutdown fence (Part G pass 2, G1): the fence now covers BOTH
  // better-auth's adapter operations AND the direct procedure/diagnostic
  // calls every other consumer of the ONE shared client makes. Once the
  // MCP shutdown gate closes (apps/server/src/app.ts wires the gate's
  // onClosed into armDbShutdownFence), any NEW database operation initiated by any
  // continuation of this auth instance (including the un-cancellable
  // requireMcpAuth verifier continuations doing DPoP replay
  // reservations) rejects immediately. See
  // @ws-model-proxy/db/shutdown-fence for the full rationale. There is
  // deliberately NO second wrapper here (no double-wrapping).
  // Global transactions remain off; reset spends use a selective transaction.
  database: createCredentialSetupAdapter(),

  logger: {
    // Sanitizing bridge choke point (invariant 10 / L19, pass 9 —
    // TERMINAL policy v3: structure-triggered WHOLE-MESSAGE redaction):
    // non-string first args emit only `[auth] <level> (<ctor|typeof>)`;
    // string firsts containing ANY structural character (`://`, `//`,
    // `\`, `=`, control chars) emit exactly
    // `[auth] <level> [message-redacted: untrusted structure]` — the
    // message NEVER appears; clean static messages pass verbatim
    // (200-char final-safety truncation) with `(Error: <ctor>)` markers
    // at error/warn only. info drops rest args; debug logs nothing.
    // Decision table + rationale in ./auth-logger-bridge.ts.
    log(level, message, ...args) {
      const call = resolveAuthLogCall(level, message, args);
      if (call) console[call.method](...call.args);
    },
  },

  // Sanitized API-error sink (invariant 10 / L19): providing onError
  // REPLACES Better Auth's default error logging (which logs e.message
  // wholesale for Prisma-shaped errors). See api-error-logging.ts.
  onAPIError: {
    onError: (error: unknown) => {
      // DEL-STATE commit point: the session trigger's refusal answers 403
      // like the session.create.before hook (./user-deletion-access-guard.ts).
      mapSessionRefusalToForbidden(error);
      const line = sanitizedApiErrorLogLine(error);
      if (line !== null) console.error(line);
    },
  },

  trustedOrigins: isCrossOrigin ? [env.CORS_ORIGIN!, env.BETTER_AUTH_URL] : [env.BETTER_AUTH_URL],
  user: {
    additionalFields: {
      // Surface the Prisma `User.locale` column on the typed session so the
      // web app can read `session.user.locale` (and the i18n hook can sync it
      // into i18next). Default mirrors the Prisma `@default("en-US")` so a
      // pre-existing user that hasn't picked a locale yet reads as en-US.
      locale: {
        type: "string",
        required: false,
        defaultValue: "en-US",
        input: false, // not settable via signUp/updateUser; goes through the dedicated procedure
      },
      operationalAlerts: {
        type: "boolean",
        required: false,
        defaultValue: true,
        input: false,
      },
      slug: {
        type: "string",
        required: false,
        input: true,
        validator: {
          input: userSlugInputSchema,
        },
      },
    },
  },
  emailAndPassword: {
    enabled: true,
    password: { hash: passwordPepper.hash, verify: passwordPepper.verify },
    // Product policy: keep the creation/reset minimum at eight characters.
    minPasswordLength: 8,
    // When SMTP is unset the app is fully usable without mail. When SMTP is
    // configured, require a verified address for email/password sign-in.
    requireEmailVerification: emailConfigured,
    // Reset by email only with SMTP (no mail, no reset link); a reset signs
    // the account out everywhere. apps/server answers /request-password-reset
    // through ./password-reset-request.ts (behind the per-IP and per-recipient
    // limiters): a uniform 200, with this endpoint run in the background.
    ...passwordResetOptions(emailConfigured, env.CORS_ORIGIN),
  },
  emailVerification: {
    // Not awaited (as the reset mail): the sign-up and resend answers must not depend on the
    // delivery, since only a free address (sign-up) or a registered one (resend) gets a mail, so
    // SMTP latency or a failure would tell the two apart. A failure is logged; the person can ask
    // for the mail again. Delivery runs through the bounded auth-email dispatcher
    // (./auth-email-dispatcher), so a shutdown can wait for queued mails.
    sendVerificationEmail: async ({ user, url }) => {
      // The task catches its own failure (the log line below), so it never rejects and the
      // dispatcher's onError is not needed; a dropped mail (queue full or draining) is logged
      // by the dispatcher and the person asks for the mail again.
      void authEmailDispatcher.enqueue(() =>
        deliverVerificationEmail(user, url).catch((error: unknown) => {
          console.error(
            "verification email send failed",
            `user=${user.id}`,
            error instanceof Error ? error.name : "error",
          );
        }),
      );
    },
    sendOnSignUp: emailConfigured,
    // Re-send when an unverified user tries to sign in (only meaningful with
    // requireEmailVerification). Without SMTP this stays off.
    sendOnSignIn: emailConfigured,
  },
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  session: {
    // Deliberately do not enable Better Auth cookieCache. Session revocation,
    // bans, and role changes must take effect on the next request rather than
    // after a cached-cookie freshness window.
    // session:30d, refresh every 1d
    expiresIn: 60 * 60 * 24 * 30,
    updateAge: 60 * 60 * 24,
  },
  advanced: {
    // Native joins (bucket C of the L19 TERMINAL log policy, pass 6): the
    // installed @better-auth/prisma-adapter implements native joins when
    // this flag is set (core factory.mjs passes the join clause through to
    // findOne/findMany at :561/:609 and transformOutput reads the joined
    // key from the adapter row instead of triggering handleFallbackJoin),
    // which removes the session→user fallback-join (a separate user query
    // whose rejection used to reach the console as a raw Error) at the
    // root. The console shim (bucket B, apps/server better-call-error-log-
    // shim) remains the terminal guarantee: factory.mjs:191-195 still
    // reaches handleFallbackJoin whenever a joined key is absent from the
    // returned row.
    database: { joins: true },
    defaultCookieAttributes: isCrossOrigin
      ? { sameSite: "none", secure: true, httpOnly: true }
      : { httpOnly: true, secure: env.NODE_ENV === "production" },
  },
  plugins: [
    admin({
      defaultRole: "user",
    }),
    twoFactor({
      issuer: twoFactorIssuer,
      // Email OTP as a second factor — only wired when SMTP is configured.
      // TOTP + backup codes always remain available regardless.
      //
      // Caveat (documented, mitigated elsewhere): Better-Auth's send-otp
      // endpoint catches a thrown/rejected sendOTP and still returns
      // { status: true } (otp/index.ts) — it will NOT surface an SMTP failure to
      // the caller. The login challenge therefore preflights SMTP reachability
      // via `auth.verifyEmailTransport` (→ mailer `verifyTransport()`) before
      // claiming a code was sent. Here we just do the real send and let a
      // failure throw so it is logged server-side.
      ...(env.SMTP_HOST
        ? {
            otpOptions: {
              // Hash codes at rest rather than storing them in plaintext
              // (Better-Auth's default).
              storeOTP: "hashed" as const,
              sendOTP: async ({
                user,
                otp,
              }: {
                user: { id: string; email: string };
                otp: string;
              }) => {
                // additionalFields like `locale` aren't on the callback's typed
                // user shape — fetch the row so the code email is localized
                // (renderer falls back to en-US for missing/unsupported values).
                const row = await prisma.user.findUnique({
                  where: { id: user.id },
                  select: { locale: true },
                });
                const { subject, html } = renderTwoFactorOtp({
                  otp,
                  locale: row?.locale ?? "en-US",
                });
                await sendEmail({ to: user.email, subject, html });
              },
            },
          }
        : {}),
    }),
    // Node enrollment is separate from the model-only OAuth device flow below.
    // MCP/OAuth surface. Installed while WMP_MCP_ENABLED is true (the default):
    // jwt/mcp/cimd from Better Auth 1.7.3. The kill switch leaves this spread
    // empty, so the plugin list above is exactly admin and twoFactor.
    ...resolveMcpPlugins({
      enabled: env.WMP_MCP_ENABLED,
      baseUrl: env.BETTER_AUTH_URL,
    }),
  ],
  hooks: {
    // Defense in depth for the pending-deletion restore contract
    // (./user-deletion-access-guard.ts); consumers enforce the marker.
    // An admin's impersonation session is read-only (./impersonation-read-only.ts).
    before: createAuthMiddleware(async (ctx) => {
      await refuseUnexpectedIdentity(ctx);
      await refuseImpersonatedAuthWrite(ctx);
      await refuseAdminRestoreOfDeletingUser(ctx);
      enforceTwoFactorIssuerOnBeforeHook(ctx, twoFactorIssuer);
      // A reset link the admin was shown (not mailed) is spendable only while the account is a
      // pending invite, so one left over after activation is dead here even if the activation's
      // tidy-up failed. Refused exactly like an expired token, which the reset page already
      // handles (password-reset-links.ts `isResetLinkRedeemable`).
      const resetToken = resetTokenOf({ path: ctx.path, body: ctx.body, query: ctx.query });
      if (resetToken && !(await isResetLinkRedeemable(resetToken))) {
        throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
      }
      // Sign-up answers the same for a free and a registered address, so it is no
      // account-existence oracle (./signup-response.ts).
      await refuseSignUpInputBeforeLookup(ctx);
      if (
        ctx.path === "/change-password" &&
        typeof ctx.body === "object" &&
        ctx.body !== null &&
        (ctx.body as Record<string, unknown>).revokeOtherSessions === true
      ) {
        markChangePasswordRevokeOtherSessions();
      }
      await secureAccountBeforePasswordReset(ctx);
      if (resetToken) preparePasswordResetFinalization(ctx.context);
    }),
    after: createAuthMiddleware(async (ctx) => {
      const reset = takeCommittedPasswordReset(ctx.context);
      if (reset) {
        await acceptCommittedResetInvitesQuietly(reset.user);
        if (reset.failure) throw reset.failure.error;
      }
      const change = passwordChangeRevocationTarget({
        path: ctx.path,
        body: ctx.body,
        returned: ctx.context.returned,
      });
      if (change)
        await revokeUserCredentials(change.userId, {
          keepSessionToken: change.keepSessionToken,
          resetLinkIds: passwordChangePreExistingResetLinkIds(),
        });
      // A plain change (no sign-out) revokes no standing credentials, but its
      // pre-acquisition reset links go too (defense in depth: the adapter
      // already deleted them atomically with the password write; this is
      // idempotent, and skipped completely when the snapshot was empty).
      const plainChange = successfulPasswordChangeTarget({
        path: ctx.path,
        returned: ctx.context.returned,
      });
      if (plainChange && !change) {
        const resetLinkIds = passwordChangePreExistingResetLinkIds();
        if (resetLinkIds && resetLinkIds.length > 0)
          await revokeResetLinksOnPasswordChange(plainChange.userId, { resetLinkIds });
      }
      await releaseClaimOfFailedSignUp(ctx);
      const totpResponse = rewriteTwoFactorTotpUriResponse(ctx, {
        issuer: twoFactorIssuer,
        imageUrl: twoFactorLogoUrl,
      });
      if (totpResponse !== undefined) return totpResponse;
      return neutralizeSignUpResponse(ctx, { requireEmailVerification: emailConfigured });
    }),
  },
  databaseHooks: {
    // On a user-delete route, Better Auth deletes sessions and accounts
    // before the user. These hooks refuse a delete that retained history
    // would fail before the first of them is removed
    // (./user-deletion-preflight.ts).
    session: {
      // A pending deletion refuses every new session whatever the ban fields
      // hold (./user-deletion-access-guard.ts).
      create: {
        before: async (session, context) => {
          await refuseSessionForDeletingUser(session);
          await refuseImpersonationByInactiveAdmin(session);
          await fencePasswordSessionBefore(session, context);
        },
        after: async (session, context) => {
          await fencePasswordSessionAfter(session, context);
        },
      },
      delete: {
        before: async (session, context) => {
          await refuseUndeletableUserBeforeCredentialDelete(session, context);
        },
        // After the delete committed: the session's browser sockets close now.
        // The endpoint tells a sign-out from a revoke (./session-ended-listeners.ts).
        after: async (session, context) => {
          notifySessionEnded({
            id: session.id,
            userId: session.userId,
            cause: sessionEndCause(context?.path),
          });
        },
      },
    },
    verification: {
      create: {
        after: async (verification) => {
          await recordTwoFactorChallenge(verification);
        },
      },
    },
    account: {
      create: {
        before: async (account, context) => {
          guardPasswordAccountCreate(account, context);
          recordSignUpCredential(account, context);
          if (account.password) await secureAdminPasswordReset(context, account.userId);
        },
        after: async (_account, context) => {
          await confirmPasswordWriteLocked({ hash: passwordPepper.hash });
          await finishAdminPasswordReset(context);
        },
      },
      update: {
        before: async (data, context) => {
          guardPasswordAccountUpdate(data);
          if (data.password !== undefined) await secureAdminPasswordReset(context);
        },
        after: async (_account, context) => {
          await confirmPasswordWriteLocked({ hash: passwordPepper.hash });
          await finishAdminPasswordReset(context);
        },
      },
      delete: {
        before: async (account, context) => {
          await refuseUndeletableUserBeforeCredentialDelete(account, context);
        },
      },
    },
    user: {
      create: {
        before: async (user, context) => {
          // Only users.invite reaches /admin/create-user, and no caller makes a user verified
          // (./user-create-policy.ts). Refused before the sign-up bookkeeping: neither refusal
          // can come from the public sign-up route.
          refuseUnprovedUserCreation(user, context);
          // Before anything here can refuse: a sign-up refused past this point answers like a
          // registered address does (./signup-response.ts).
          noteUserCreateAttempt(context);
          const { signupEnabled, userCount } = await getSignupAccessState();
          noteUserCreateAttempt(context, userCount);
          const bootstrapAdminIdentity = resolveBootstrapAdminIdentity(user.email);
          // An invite link (the `x-wsmp-invite` header, public sign-up route only). With open
          // sign-up off it is what lets this sign-up through, so it must be pending here and
          // reserved below.
          const inviteToken = signupInviteToken(context);
          const reliesOnInvite =
            !signupEnabled && !(userCount === 0 && bootstrapAdminIdentity.allowed);
          const inviteTokenPending =
            !signupEnabled &&
            inviteToken !== null &&
            (await isPendingShareInviteToken(inviteToken));
          const policy = resolveUserCreatePolicy(
            toUserCreatePolicyInput({
              signupEnabled,
              userCount,
              adminBootstrapAllowed: bootstrapAdminIdentity.allowed,
              inviteTokenPending,
              emailConfigured,
              user,
              context,
            }),
          );
          const slug = await resolveUniqueUserSlug({
            requestedSlug: typeof user.slug === "string" ? user.slug.trim() : undefined,
            name: typeof user.name === "string" ? user.name : undefined,
            email: typeof user.email === "string" ? user.email : undefined,
          });
          // Reserve the invite for this sign-up's e-mail (compare-and-swap), after every other
          // refusal so a refused request does not hold it. The claim is written outside the
          // sign-up transaction: if the insert rolls back, the sign-up's after hook releases it
          // (./signup-response.ts), and the same e-mail can retry at once anyway.
          // Another e-mail inside the claim window gets "in use"; an invite that is no longer
          // available refuses the sign-up only when the invite is what admits it.
          if (inviteToken !== null && context && typeof user.email === "string") {
            const claimedAt = new Date();
            const claim = await claimShareInviteToken(inviteToken, user.email, claimedAt);
            if (claim === "claimed") {
              inviteClaims.set(context, inviteToken);
              noteInviteClaim(context, { token: inviteToken, email: user.email, claimedAt });
            } else if (claim === "in_use") throw inviteInUseError();
            else if (reliesOnInvite) throw new SignupDisabledError();
          }
          const locale = getAdminInviteLocale() ?? resolveSignupLocale(context?.headers);
          return {
            data: {
              ...user,
              // The create hook runs before the adapter's Prisma insert. For
              // production bootstrap requests, write the configured canonical
              // identity so concurrent case/whitespace variants collide on
              // User.@@unique([email]) and only one request can win.
              email: bootstrapAdminIdentity.canonicalEmail ?? user.email,
              slug,
              locale,
              ...(policy.emailVerified ? { emailVerified: true } : {}),
              role: policy.role,
            },
          };
        },
        // The invite link the person signed up through becomes a share (the token is the
        // proof); pending share invites to this e-mail become shares once the e-mail is proven.
        after: async (user, context) => {
          // An admin-created account has no mailbox proof yet: its pool invites wait for the
          // mailed set-password link being spent (./password-reset-links.ts), verify-email, or
          // the share link. A link shown to the admin proves nothing.
          if (isAdminCreateUserPath(typeof context?.path === "string" ? context.path : null)) {
            return;
          }
          const claimedToken = context ? inviteClaims.get(context) : undefined;
          if (context && claimedToken) {
            inviteClaims.delete(context);
            await acceptClaimedInviteQuietly(user, claimedToken);
          }
          await acceptInvitesQuietly(user);
        },
      },
      update: {
        // The account slug is the first half of every callable ID of the person's pools: it
        // changes only through `settings.update`, which claims the renamed IDs against the
        // person's own aliases under their owner fence (packages/api lib/model-names.ts).
        // Better Auth's update routes (`/update-user`, `/admin/update-user`) cannot take it.
        // The e-mail address cannot change there either: reset and invite links carry only the
        // user id, so a link mailed to the old address would still set the password of the
        // account now under the new one. An address change needs its own flow that also deletes
        // the user's reset links and leaves the new address unverified and unproved until it is.
        // And `/admin/update-user` may not set `emailVerified`: an admin saying an address is
        // verified proves nothing about the mailbox (Better Auth's verify-email route sets it on
        // another path). A write that verifies the address activates the account: its leftover
        // set-password links die once it is committed (./account-activation.ts).
        before: async (data, context) => {
          if ((data as { slug?: unknown }).slug !== undefined) throw slugChangeRefused();
          if ((data as { email?: unknown }).email !== undefined) throw emailChangeRefused();
          if (
            context?.path === ADMIN_UPDATE_USER_PATH &&
            (data as { emailVerified?: unknown }).emailVerified !== undefined
          ) {
            throw adminVerificationRefused();
          }
          noteVerificationWrite(data, context);
        },
        // A user row that now carries an ACTIVE ban (`/admin/ban-user`, or an
        // `/admin/update-user` that sets `banned`) ends the user's in-flight
        // relay work. Better Auth runs `after` once the update's transaction
        // committed. Any later update of a still-banned user notifies again;
        // the cancel is idempotent. An unban or an expired ban notifies nothing.
        after: async (user, context) => {
          if (!user) return;
          await afterUserUpdate(user, context);
          // Verifying the e-mail proves it (for direct shares) and accepts the invites sent to
          // it — only on the verification routes. A mailed reset stages its proof
          // atomically in the selective adapter; no other user update proves anything.
          if (isEmailVerificationPath(context?.path)) {
            await recordProvedEmailQuietly(user);
            await acceptInvitesQuietly(user);
          }
          const row = user as { id: string; banned?: unknown; banExpires?: unknown };
          if (
            isUserBanned(
              {
                banned: row.banned === true,
                banExpires: row.banExpires instanceof Date ? row.banExpires : null,
              },
              new Date(),
            )
          ) {
            try {
              await revokeModelGrantsForUser(row.id);
            } finally {
              await notifyUserBanned(row.id);
            }
          }
        },
      },
      delete: {
        // Admin remove-user (and the self-service delete-user route, which is
        // not enabled) reach internalAdapter.deleteUser after deleting the
        // user's sessions and accounts. Its plain adapter DELETE would bypass
        // the owner fences every graph write takes (DL-1 writer class M; the
        // graph-write fence trigger refuses it) and the history drain. The
        // hook performs the durable, bounded delete itself
        // (@ws-model-proxy/db/parent-deletion: preflight, deletion marker and
        // ban, history drain in short batches, then the graph delete under
        // owner fences) and returns false so Better Auth skips its own
        // DELETE. Retained history was already refused before sessions and
        // accounts were touched (./user-deletion-preflight.ts). If completion
        // fails transiently the marker stays and the deletion sweeper finishes
        // the user (note: Better Auth 1.7.29's admin.removeUser re-checks
        // findUserById and throws FAILED_TO_DELETE_USER if the row remains,
        // while wsmp blocks HTTP /api/auth/admin/remove-user via
        // betterAuthAdminGate and users.remove calls deleteUserDurably directly).
        // After the delete commits, close the deleted user's live relay sessions in this
        // process (see user-deletion-listeners.ts); Better Auth runs no
        // delete.after for a delete the before hook declined.
        before: async (user) => {
          const result = await deleteUserDurably(prisma, user.id, {
            onMarked: notifyUserDeletionMarked,
            onTransientFailure: (error) =>
              console.error(
                "[auth] user delete incomplete, the deletion sweeper will finish it:",
                error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error,
              ),
          });
          if (result === "deleted") await notifyUserDeleted(user.id);
          return false;
        },
      },
    },
  },
});

export type Session = typeof auth.$Infer.Session;
