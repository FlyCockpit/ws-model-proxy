import type { Prisma } from "../prisma/generated/client";

/**
 * Called under the user's owner fence when access is removed by archive/deletion.
 * Revokes OAuth model grants, MCP grants, all OAuth tokens/consents, pending device
 * codes, queued node commands, and pending claim release requests atomically.
 */
export async function revokeUserModelCredentials(tx: Prisma.TransactionClient, userId: string) {
  const now = new Date();
  await tx.apiKey.updateMany({
    where: { userId, kind: "OAUTH", revokedAt: null },
    data: { revokedAt: now },
  });
  await tx.mcpGrant.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: now },
  });
  await tx.oauthAccessToken.updateMany({
    where: { userId, revoked: null },
    data: { revoked: now },
  });
  await tx.oauthRefreshToken.updateMany({
    where: { userId, revoked: null },
    data: { revoked: now },
  });
  const where = { userId, clientId: "cockpit-code" };
  await tx.oauthAccessToken.deleteMany({ where });
  await tx.oauthRefreshToken.deleteMany({ where });
  await tx.oauthConsent.deleteMany({ where: { userId } });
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
}
