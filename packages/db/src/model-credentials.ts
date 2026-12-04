import type { Prisma } from "../prisma/generated/client";

/** Called under the user's owner fence when access is removed by archive/deletion. */
export async function revokeUserModelCredentials(tx: Prisma.TransactionClient, userId: string) {
  await tx.apiKey.updateMany({
    where: { userId, kind: "OAUTH", revokedAt: null },
    data: { revokedAt: new Date() },
  });
  const where = { userId, clientId: "cockpit-code" };
  await tx.oauthAccessToken.deleteMany({ where });
  await tx.oauthRefreshToken.deleteMany({ where });
  await tx.oauthConsent.deleteMany({ where });
  await tx.deviceCode.deleteMany({ where: { userId } });
}
