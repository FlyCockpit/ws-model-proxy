import { randomBytes } from "node:crypto";
import prisma, { type Prisma } from "@ws-model-proxy/db";
import { fenceOwners, runCapacityOrderedTransaction } from "@ws-model-proxy/db/capacity-lock-order";
import { NODE_REVOCATION_NOTIFY_CHANNEL } from "@ws-model-proxy/db/postgres-notifications";
import { hashPassword } from "better-auth/crypto";
import { notifyMachineCredentialsRevoked } from "./machine-credential-listeners";
import { deleteResetLinks } from "./password-reset-links";
import { notifyUserBanned } from "./user-ban-listeners";

/**
 * Transactional core of standing credential revocation. Must be called inside a
 * transaction that already holds the user's owner fence (`fenceOwners(tx, [userId])`).
 *
 * When `keepSessionToken` or `keepSessionId` is provided (password change with
 * sign-out), machine credentials/enrollment codes are preserved; recovery and
 * quarantine revoke them too and return the affected `NodeCredential` IDs for
 * post-commit cross-replica disconnect notification.
 */
export async function revokeUserCredentialsInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  {
    keepSessionToken,
    keepSessionId,
    preserveMachines = keepSessionToken !== undefined || keepSessionId !== undefined,
    now = new Date(),
    resetLinkIds,
  }: {
    keepSessionToken?: string;
    keepSessionId?: string;
    preserveMachines?: boolean;
    now?: Date;
    /** Exact pre-snapshot reset-link IDs to delete (from a password change's `00:owner` snapshot fence). */
    resetLinkIds?: readonly string[];
  } = {},
): Promise<{ revokedCredentialIds: string[] }> {
  // Auth has no secondary session storage and cookieCache is disabled (index.ts).
  // Delete in the credential transaction so a cached request context cannot mint
  // after this fence releases, even if the post-reset sweep fails. An admin's
  // impersonation sessions belong to the target user, but recovery of the acting
  // admin must revoke those too. Repeat that deletion in the post-sweep and on a
  // password change with sign-out, while keeping its current session.
  const ownSessionFilter =
    keepSessionToken !== undefined
      ? { userId, token: { not: keepSessionToken } }
      : keepSessionId !== undefined
        ? { userId, id: { not: keepSessionId } }
        : { userId };
  await tx.session.deleteMany({
    where: { OR: [ownSessionFilter, { impersonatedBy: userId }] },
  });
  // Better Auth 1.7.29 two-factor stores the user id only on the 2fa-* login
  // challenge and trust-device-* rows. OTP values are `${hashedCode}:${attempts}`
  // and attempt counters are numeric strings, so collect their parent challenge
  // identifiers before deleting anything. Repeat in both sweeps under the fence.
  const challenges = await tx.verification.findMany({
    where: { value: userId, identifier: { startsWith: "2fa-" } },
    select: { identifier: true },
  });
  await tx.verification.deleteMany({
    where: {
      OR: [
        { value: userId, identifier: { startsWith: "2fa-" } },
        { value: userId, identifier: { startsWith: "trust-device-" } },
        {
          identifier: {
            in: challenges.flatMap(({ identifier }) => [
              `2fa-otp-${identifier}`,
              `2fa-attempts-${identifier}`,
            ]),
          },
        },
        // OTPs requested with an authenticated session use userId!sessionId.
        { identifier: { startsWith: `2fa-otp-${userId}!` } },
      ],
    },
  });
  const standing = { userId, revokedAt: null };
  const revoked = { revokedAt: now };
  await tx.apiKey.updateMany({ where: standing, data: revoked });
  await tx.agentToken.updateMany({ where: standing, data: revoked });
  await tx.mcpGrant.updateMany({ where: standing, data: revoked });
  // Password change keeps machines; recovery/quarantine revoke every unrevoked
  // code (including partly used multi-use codes) and credential, never Nodes.
  let revokedCredentialIds: string[] = [];
  if (!preserveMachines) {
    const activeNodeCreds = await tx.nodeCredential.findMany({
      where: standing,
      select: { id: true },
    });
    revokedCredentialIds = (activeNodeCreds ?? []).map((row) => row.id);
    await tx.nodeCredential.updateMany({ where: standing, data: revoked });
    await tx.nodeEnrollmentCode.updateMany({ where: standing, data: revoked });
  }
  await tx.oauthRefreshToken.updateMany({
    where: { userId, revoked: null },
    data: { revoked: now },
  });
  await tx.oauthAccessToken.updateMany({
    where: { userId, revoked: null },
    data: { revoked: now },
  });
  await tx.oauthConsent.deleteMany({ where: { userId } });
  await tx.oauthAccessToken.deleteMany({ where: { userId, clientId: "cockpit-code" } });
  await tx.oauthRefreshToken.deleteMany({ where: { userId, clientId: "cockpit-code" } });
  await tx.deviceCode.deleteMany({ where: { userId } });
  await tx.queuedNodeCommand.updateMany({
    where: { userId, state: "QUEUED" },
    data: {
      state: "EXPIRED",
      decidedAt: now,
      decidedBy: null,
      outcome: "credential_revoked",
    },
  });
  await tx.claimReleaseRequest.updateMany({
    where: { userId, state: "PENDING" },
    data: {
      state: "CLEARED",
      pendingRankId: null,
      decidedAt: now,
    },
  });
  // ONLY when the caller snapshotted them (a password change's `00:owner`
  // snapshot fence). Revoking on recovery/quarantine/admin sweeps without a
  // snapshot would kill the very reset link /reset-password is about to spend.
  // An empty snapshot skips the write completely.
  if (resetLinkIds !== undefined && resetLinkIds.length > 0) {
    await deleteResetLinks(tx, userId, { ids: resetLinkIds });
  }
  return { revokedCredentialIds };
}

/**
 * Password recovery and a password change with sign-out revoke standing access.
 * Recovery additionally revokes machine credentials/codes; password change preserves them.
 * Keep tombstones: issued OAuth JWTs and cached refresh replies are refused by the live
 * grant check on every MCP request. API keys and agent tokens likewise
 * read revokedAt on admission; there is no credential-authority cache to invalidate.
 * The owner fence orders all standing-credential writes; issuers recheck the
 * authorizing session inside that fence, never trusting a request's cached context.
 *
 * Recovery also deletes all sessions before the password transition, under this same
 * fence, then repeats the credential sweep afterward. Pending OAuth codes require
 * their original live session under this fence at exchange, so those die too.
 */
export async function revokeUserCredentials(
  userId: string,
  {
    keepSessionToken,
    resetLinkIds,
  }: { keepSessionToken?: string; resetLinkIds?: readonly string[] } = {},
): Promise<void> {
  try {
    const { revokedCredentialIds } = await runCapacityOrderedTransaction(prisma, async (tx) => {
      await fenceOwners(tx, [userId]);
      return revokeUserCredentialsInTx(tx, userId, { keepSessionToken, resetLinkIds });
    });
    // Reuse the ban announcement to end this user's open streams and relay work.
    // This announces lost access only; it does not ban the user.
    if (keepSessionToken === undefined) {
      await notifyMachineCredentialsRevoked(userId);
      for (const credentialId of revokedCredentialIds) {
        try {
          await prisma.$executeRaw`SELECT pg_notify(${NODE_REVOCATION_NOTIFY_CHANNEL}, ${credentialId})`;
        } catch {
          // Best-effort cross-replica wake; local sockets already closed and periodic sweep covers peers.
        }
      }
    }
    await notifyUserBanned(userId);
  } catch (error) {
    console.error(
      "[auth] SECURITY: password credential revocation failed; standing credentials may still be live",
      `user=${userId}`,
      error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error,
    );
    throw error;
  }
}

/**
 * The target of EVERY successful password change (a `/change-password` that
 * answered with the changed user), whatever it asked to revoke. The selective
 * adapter commits the write's own revocation; this after-hook only repeats it
 * as defense in depth, so a null here means an unrelated request.
 */
export function successfulPasswordChangeTarget(ctx: {
  path?: string;
  returned?: unknown;
}): { userId: string } | null {
  if (ctx.path !== "/change-password") return null;
  if (!isRecord(ctx.returned) || !isRecord(ctx.returned.user)) return null;
  const id = ctx.returned.user.id;
  return typeof id === "string" && id.length > 0 ? { userId: id } : null;
}

/** Only a successful password change that requested sign-out may revoke credentials. */
export function passwordChangeRevocationTarget(ctx: {
  path?: string;
  body?: unknown;
  returned?: unknown;
}): { userId: string; keepSessionToken: string } | null {
  if (ctx.path !== "/change-password") return null;
  if (!isRecord(ctx.body) || ctx.body.revokeOtherSessions !== true) return null;
  if (!isRecord(ctx.returned) || !isRecord(ctx.returned.user)) return null;
  const id = ctx.returned.user.id;
  const token = ctx.returned.token;
  return typeof id === "string" && id.length > 0 && typeof token === "string" && token.length > 0
    ? { userId: id, keepSessionToken: token }
    : null;
}

/**
 * The narrow password-change sweep: ONLY the user's pending reset links from
 * the exact snapshot taken under the shared `00:owner:<userId>` setup fence
 * before the change handler ran (or every reset link when `resetLinkIds` is
 * omitted on a direct call), under the owner fence, in its own capacity-ordered
 * transaction. A plain change (no "sign out other devices") runs this instead
 * of the full revocation; an empty snapshot skips the write completely, and
 * after a full one it repeats nothing (the links are already gone) and stays
 * idempotent.
 *
 * Fails loudly: a link that survives its password change can still reset the
 * account to an attacker-chosen password.
 */
export async function revokeResetLinksOnPasswordChange(
  userId: string,
  { resetLinkIds }: { resetLinkIds?: readonly string[] } = {},
): Promise<void> {
  if (resetLinkIds !== undefined && resetLinkIds.length === 0) return;
  try {
    await runCapacityOrderedTransaction(prisma, async (tx) => {
      await fenceOwners(tx, [userId]);
      await deleteResetLinks(tx, userId, resetLinkIds === undefined ? {} : { ids: resetLinkIds });
    });
  } catch (error) {
    console.error(
      "[auth] SECURITY: password-change reset-link revocation failed; a pending reset link may still be live",
      `user=${userId}`,
      error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error,
    );
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** An unconfirmed password cannot remain usable after a lock lapse. */
export async function quarantineUntrustedPasswordWrite(
  userId: string,
  { hash = hashPassword }: { hash?: (password: string) => Promise<string> } = {},
): Promise<void> {
  try {
    const unusable = await hash(randomBytes(32).toString("base64url"));
    await runCapacityOrderedTransaction(prisma, async (tx) => {
      await fenceOwners(tx, [userId]);
      await tx.account.updateMany({
        where: { userId, providerId: "credential" },
        data: { password: unusable },
      });
    });
    await revokeUserCredentials(userId);
  } catch (error) {
    console.error(
      "[auth] SECURITY: password quarantine failed",
      `user=${userId}`,
      error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error,
    );
    throw error;
  }
}
