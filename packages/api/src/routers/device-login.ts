import { ORPCError } from "@orpc/server";
import { hasLiveCredentialSession } from "@ws-model-proxy/auth/credential-session";
import {
  createModelGrant,
  deviceLoginEnabled,
  modelGrantOwners,
} from "@ws-model-proxy/auth/model-grant";
import {
  DEVICE_USER_ALPHABET,
  displayUserCode,
  MODEL_CLIENT_ID,
  MODEL_CLIENT_NAME,
  MODEL_SCOPE,
} from "@ws-model-proxy/auth/model-login-config";
import prisma, { type Prisma } from "@ws-model-proxy/db";
import { env } from "@ws-model-proxy/env/server";
import type { SignedInContext } from "../contract-procedure";
import { contractProcedure } from "../contract-procedure";
import { deviceLoginContract as c } from "../contracts/device-login";
import { runAccessTransaction } from "../lib/access-transaction";

async function enabled(tx: Pick<Prisma.TransactionClient, "appSetting"> = prisma) {
  if (!env.WMP_MCP_ENABLED || !(await deviceLoginEnabled(tx)))
    throw new ORPCError("FORBIDDEN", { message: "device_login_disabled" });
}
async function limit(context: SignedInContext, code: string, failed = false) {
  const limiter = context.services?.limitDeviceLogin;
  if (!limiter || !(await limiter(context.session.user.id, code, failed)))
    throw new ORPCError("TOO_MANY_REQUESTS");
}
async function missing(context: SignedInContext, code: string): Promise<never> {
  await limit(context, code, true);
  throw new ORPCError("NOT_FOUND");
}
async function codeRow(
  tx: Prisma.TransactionClient,
  context: SignedInContext,
  code: string,
  bind = false,
) {
  if (code.length !== 8 || [...code].some((char) => !DEVICE_USER_ALPHABET.includes(char)))
    return missing(context, code);
  const userId = context.session.user.id;
  if (bind)
    await tx.deviceCode.updateMany({
      where: {
        userCode: code,
        userId: null,
        status: "pending",
        expiresAt: { gt: new Date() },
        oauthClientId: MODEL_CLIENT_ID,
      },
      data: { userId },
    });
  const row = await tx.deviceCode.findFirst({
    where: {
      userCode: code,
      oauthClientId: MODEL_CLIENT_ID,
      OR: [{ userId }, ...(bind ? [{ userId: null }] : [])],
    },
  });
  if (!row) return missing(context, code);
  if (row.expiresAt.getTime() <= Date.now())
    throw new ORPCError("BAD_REQUEST", { message: "expired" });
  if (row.status !== "pending") throw new ORPCError("CONFLICT");
  if (row.userId !== userId) return missing(context, code);
  return row;
}
export const deviceLoginRouter = {
  status: contractProcedure(c.status).handler(async () => ({
    enabled: env.WMP_MCP_ENABLED && (await deviceLoginEnabled()),
  })),
  lookup: contractProcedure(c.lookup).handler(async ({ context, input }) => {
    await enabled();
    await limit(context, input.userCode);
    const row = await runAccessTransaction({ owners: [context.session.user.id] }, async (tx) => {
      if (
        !(await hasLiveCredentialSession(tx, context.session.user.id, context.session.session.id))
      )
        throw new ORPCError("UNAUTHORIZED");
      return codeRow(tx, context, input.userCode, true);
    });
    return {
      userCode: displayUserCode(row.userCode),
      clientId: MODEL_CLIENT_ID,
      clientName: MODEL_CLIENT_NAME,
      machineName: row.machineName,
      scopes: (row.scope ?? "").split(" ").filter(Boolean),
      expiresAt: row.expiresAt,
    };
  }),
  approve: contractProcedure(c.approve).handler(async ({ context, input }) => {
    await enabled();
    await limit(context, input.userCode);
    const userId = context.session.user.id;
    const owners = await modelGrantOwners(userId, input.poolIds);
    await runAccessTransaction({ owners }, async (tx) => {
      await enabled(tx);
      const row = await codeRow(tx, context, input.userCode);
      const scopes = (row.scope ?? "").split(" ").filter(Boolean);
      if (
        !scopes.includes(MODEL_SCOPE) ||
        !scopes.includes("offline_access") ||
        scopes.some((scope) => scope !== MODEL_SCOPE && scope !== "offline_access")
      )
        throw new ORPCError("BAD_REQUEST", { message: "Invalid model scopes." });
      const approved = await tx.deviceCode.updateMany({
        where: { id: row.id, userId, status: "pending", expiresAt: { gt: new Date() } },
        data: { status: "approved" },
      });
      if (approved.count !== 1) throw new ORPCError("CONFLICT");
      try {
        await createModelGrant(tx, {
          userId,
          sessionId: context.session.session.id,
          binding: `device:${row.id}`,
          machineName: row.machineName,
          access: input,
          scopes,
        });
      } catch (error) {
        if (error instanceof Error && "status" in error) {
          if (error.status === "BAD_REQUEST")
            throw new ORPCError("BAD_REQUEST", { message: "Invalid model access." });
          if (error.status === "UNAUTHORIZED") throw new ORPCError("UNAUTHORIZED");
          if (error.status === "FORBIDDEN")
            throw new ORPCError("FORBIDDEN", {
              message: "Two-factor authentication setup is required.",
            });
        }
        throw error;
      }
    });
    return { ok: true as const };
  }),
  deny: contractProcedure(c.deny).handler(async ({ context, input }) => {
    await enabled();
    await limit(context, input.userCode);
    await runAccessTransaction({ owners: [context.session.user.id] }, async (tx) => {
      if (
        !(await hasLiveCredentialSession(tx, context.session.user.id, context.session.session.id))
      )
        throw new ORPCError("UNAUTHORIZED");
      const row = await codeRow(tx, context, input.userCode);
      const denied = await tx.deviceCode.updateMany({
        where: {
          id: row.id,
          userId: context.session.user.id,
          status: "pending",
          expiresAt: { gt: new Date() },
        },
        data: { status: "denied" },
      });
      if (denied.count !== 1) throw new ORPCError("CONFLICT");
    });
    return { ok: true as const };
  }),
};
