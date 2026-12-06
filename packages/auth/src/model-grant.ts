import prisma, { type Prisma } from "@ws-model-proxy/db";
import { fenceOwners, runCapacityOrderedTransaction } from "@ws-model-proxy/db/capacity-lock-order";
import {
  poolOwnerActive,
  userCredentialAccessBlocked,
} from "@ws-model-proxy/db/user-deletion-access";
import { APIError } from "better-auth/api";
import { z } from "zod";
import { hasLiveCredentialSession } from "./credential-session";
import { isForceTwoFactorRequired } from "./force-two-factor-policy";
import {
  MODEL_CLIENT_ID,
  MODEL_CLIENT_NAME,
  MODEL_SCOPE,
  MODEL_SCOPES,
  machineNameOf,
} from "./model-login-config";

export const modelAccessSchema = z
  .object({
    poolIds: z
      .array(z.string().min(1))
      .min(1)
      .max(256)
      .transform((ids) => [...new Set(ids)])
      .nullable(),
    expiresInDays: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365)]),
  })
  .strict();
export type ModelAccess = z.infer<typeof modelAccessSchema>;
export function invalidModelGrant(): APIError {
  return new APIError("BAD_REQUEST", {
    error: "invalid_grant",
    error_description: "The model grant is no longer active.",
  });
}
export async function deviceLoginEnabled(
  db: Pick<Prisma.TransactionClient, "appSetting"> = prisma,
): Promise<boolean> {
  return (
    (
      await db.appSetting.findUnique({
        where: { key: "deviceLoginEnabled" },
        select: { value: true },
      })
    )?.value !== "false"
  );
}

/** Pools may belong to other people: acquire every owner fence before writing restrictions. */
export async function modelGrantOwners(
  userId: string,
  poolIds: string[] | null,
): Promise<string[]> {
  const pools =
    poolIds === null
      ? []
      : await prisma.pool.findMany({ where: { id: { in: poolIds } }, select: { userId: true } });
  return [userId, ...pools.map((pool) => pool.userId)];
}
export async function createModelGrant(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    sessionId: string;
    binding: string;
    machineName: string | null;
    access: ModelAccess;
    scopes?: string[];
  },
) {
  if (!(await hasLiveCredentialSession(tx, input.userId, input.sessionId)))
    throw new APIError("UNAUTHORIZED", { message: "A live session is required." });
  const user = await tx.user.findUnique({
    where: { id: input.userId },
    select: {
      banned: true,
      banExpires: true,
      deletionRequestedAt: true,
      twoFactorEnabled: true,
    },
  });
  if (!user || userCredentialAccessBlocked(user, new Date())) throw invalidModelGrant();
  const force2faRow = await tx.appSetting.findUnique({
    where: { key: "force2fa" },
    select: { value: true },
  });
  const forceTwoFactor =
    force2faRow !== undefined ? force2faRow?.value === "true" : await isForceTwoFactorRequired();
  if (forceTwoFactor && user.twoFactorEnabled !== true) {
    throw new APIError("FORBIDDEN", {
      error: "two_factor_required",
      message: "Two-factor authentication setup is required.",
    });
  }
  if (input.access.poolIds !== null) {
    const pools = await tx.pool.findMany({
      where: {
        id: { in: input.access.poolIds },
        OR: [
          { userId: input.userId },
          { Shares: { some: { granteeUserId: input.userId, canUse: true } } },
        ],
      },
      select: {
        id: true,
        User: { select: { banned: true, banExpires: true, deletionRequestedAt: true } },
      },
    });
    if (
      pools.length !== input.access.poolIds.length ||
      pools.some((pool) => !poolOwnerActive(pool.User, new Date()))
    )
      throw new APIError("BAD_REQUEST", {
        error: "invalid_request",
        error_description: "One or more selected pools are unavailable.",
      });
  }
  const machineName = machineNameOf(input.machineName);
  return tx.apiKey.create({
    data: {
      kind: "OAUTH",
      userId: input.userId,
      name: `${MODEL_CLIENT_NAME} on ${machineName ?? "unknown machine"}`,
      oauthClientId: MODEL_CLIENT_ID,
      oauthScopes: input.scopes ?? [...MODEL_SCOPES],
      oauthBinding: input.binding,
      machineName,
      scope: input.access.poolIds === null ? "ALL_POOLS" : "SELECTED_POOLS",
      expiresAt: new Date(Date.now() + input.access.expiresInDays * 86_400_000),
      ...(input.access.poolIds === null
        ? {}
        : { Pools: { create: input.access.poolIds.map((poolId) => ({ poolId })) } }),
    },
  });
}
export async function recordModelConsent(input: Parameters<typeof createModelGrant>[1]) {
  const owners = await modelGrantOwners(input.userId, input.access.poolIds);
  return runCapacityOrderedTransaction(prisma, async (tx) => {
    await fenceOwners(tx, owners);
    return createModelGrant(tx, input);
  });
}
export async function requireLiveModelGrant(userId: string, binding: string) {
  const grant = await prisma.apiKey.findUnique({
    where: { oauthBinding: binding },
    include: {
      User: {
        select: {
          banned: true,
          banExpires: true,
          deletionRequestedAt: true,
          twoFactorEnabled: true,
        },
      },
    },
  });
  if (
    !grant ||
    grant.userId !== userId ||
    grant.kind !== "OAUTH" ||
    grant.oauthClientId !== MODEL_CLIENT_ID ||
    grant.revokedAt ||
    !grant.expiresAt ||
    grant.expiresAt.getTime() <= Date.now() ||
    userCredentialAccessBlocked(grant.User, new Date()) ||
    (grant.User.twoFactorEnabled !== true && (await isForceTwoFactorRequired()))
  )
    throw invalidModelGrant();
  if (
    await prisma.verification.findUnique({
      where: { id: modelRevocationMarkerId(binding) },
      select: { id: true },
    })
  )
    throw invalidModelGrant();
  return grant;
}
export async function issueModelGrantClaims(input: {
  userId: string | undefined;
  referenceId: string | undefined;
  grantType: string | undefined;
  scopes: string[];
}) {
  if (
    !input.userId ||
    !input.referenceId ||
    !input.scopes.includes(MODEL_SCOPE) ||
    !input.scopes.includes("offline_access") ||
    input.scopes.some((scope) => scope !== MODEL_SCOPE && scope !== "offline_access")
  )
    throw invalidModelGrant();
  const binding = input.referenceId.startsWith("device:")
    ? input.referenceId
    : `consent:${input.referenceId}`;
  const grant = await requireLiveModelGrant(input.userId, binding);
  if (
    input.grantType === "authorization_code" ||
    input.grantType === "urn:ietf:params:oauth:grant-type:device_code"
  ) {
    const claimed = await prisma.apiKey.updateMany({
      where: { id: grant.id, oauthIssuedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { oauthIssuedAt: new Date() },
    });
    if (claimed.count !== 1) throw invalidModelGrant();
  } else if (!grant.oauthIssuedAt) throw invalidModelGrant();
  return { wsmp_model_grant: grant.id };
}

/** Private Verification namespace; never an email, code or DPoP record. */
export function modelRevocationMarkerId(binding: string): string {
  return `model-revoke-pending:${binding}`;
}
export async function requestModelGrantRevocation(grant: {
  oauthBinding: string | null;
  expiresAt: Date | null;
}): Promise<void> {
  if (!grant.oauthBinding || !grant.expiresAt) throw invalidModelGrant();
  const id = modelRevocationMarkerId(grant.oauthBinding);
  // The grant cannot outlive this marker. The deterministic primary key makes
  // retries and concurrent replicas idempotent without a schema change.
  await prisma.verification.upsert({
    where: { id },
    create: { id, identifier: id, value: "revoke", expiresAt: grant.expiresAt },
    update: {},
  });
}

type Revocation = { userId: string; apiKeyId: string };
const listeners = new Set<(event: Revocation) => void | Promise<void>>();
export function onModelGrantRevoked(listener: (event: Revocation) => void | Promise<void>) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export async function revokeModelGrant(
  id: string,
  userId: string,
  options: { ifNoLiveRefreshAt?: Date } = {},
): Promise<boolean> {
  const revoked = await runCapacityOrderedTransaction(prisma, async (tx) => {
    await fenceOwners(tx, [userId]);
    const grant = await tx.apiKey.findFirst({ where: { id, userId, kind: "OAUTH" } });
    if (!grant) return false;
    if (options.ifNoLiveRefreshAt && (!grant.oauthIssuedAt || grant.revokedAt)) return false;
    const referenceId = grant.oauthBinding?.startsWith("consent:")
      ? grant.oauthBinding.slice(8)
      : grant.oauthBinding;
    if (!referenceId) throw invalidModelGrant();
    const where = { userId, clientId: MODEL_CLIENT_ID, referenceId };
    if (options.ifNoLiveRefreshAt) {
      // Check under the owner fence, immediately before tombstoning. A rotated
      // predecessor still in its retry window can be replayed during rotation.
      const live = await tx.oauthRefreshToken.findFirst({
        where: {
          ...where,
          expiresAt: { gt: options.ifNoLiveRefreshAt },
          OR: [{ revoked: null }, { rotationReplayExpiresAt: { gt: options.ifNoLiveRefreshAt } }],
        },
        select: { id: true },
      });
      if (live) return false;
    }
    await tx.apiKey.updateMany({
      where: { id, userId, kind: "OAUTH", revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.oauthAccessToken.deleteMany({ where });
    await tx.oauthRefreshToken.deleteMany({ where });
    await tx.oauthConsent.deleteMany({ where });
    await tx.verification.deleteMany({
      where: { id: modelRevocationMarkerId(grant.oauthBinding!) },
    });
    return true;
  });
  if (revoked)
    for (const listener of listeners) {
      try {
        await listener({ userId, apiKeyId: id });
      } catch (error) {
        console.error(
          "[model-grant] revocation listener failed",
          error instanceof Error ? error.name : typeof error,
        );
      }
    }
  return revoked;
}

export async function revokeModelGrantsForUser(userId: string): Promise<void> {
  const rows = await prisma.apiKey.findMany({
    where: { userId, kind: "OAUTH", revokedAt: null },
    select: { id: true },
  });
  for (const row of rows) await revokeModelGrant(row.id, userId);
}
