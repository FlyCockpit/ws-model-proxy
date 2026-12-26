import prisma, { type Prisma } from "@ws-model-proxy/db";
import {
  fenceOwners,
  requireOwnerFences,
  runCapacityOrderedTransaction,
} from "@ws-model-proxy/db/capacity-lock-order";
import { BASE_ERROR_CODES, type BetterAuthOptions } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError } from "better-auth/api";
import { revokeUserCredentialsInTx } from "./credential-revocation.js";
import { lockCredentialSetup, RESET_PASSWORD_IDENTIFIER_PREFIX } from "./credential-setup-lock.js";
import { fenceImpersonationInsert } from "./impersonation-actor-fence.js";
import { withLockSlot } from "./lock-slots.js";
import { admitResetSpend, deleteResetLinks } from "./password-reset-links.js";
import {
  assertPasswordWriteLocked,
  isResetPasswordWrite,
  passwordChangeWriteContext,
  passwordWriteLockKey,
} from "./password-write-lock.js";

type Adapter = ReturnType<ReturnType<typeof prismaAdapter>>;

/** One client, one acyclic order. No separate/nested lock connection. */
async function lockActivation(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${passwordWriteLockKey(userId)}))`;
  await lockCredentialSetup(tx, userId);
}

/**
 * Global transactions stay OFF. Only the reset's existing adapter transaction
 * is real. Verification writes use short local transactions;
 * signup locale reads, SMTP and callback network work never sit inside one.
 */
export function createCredentialSetupAdapter(database = prisma) {
  return (options: BetterAuthOptions): Adapter => {
    const admittedResets = new WeakMap<Prisma.TransactionClient, Set<string>>();
    const make = (client: typeof prisma | Prisma.TransactionClient) =>
      prismaAdapter(client, { provider: "postgresql" })(options);
    const bind = (inner: Adapter, tx?: Prisma.TransactionClient): Adapter => {
      const admitResetRow = async (row: { identifier: string; value: string }) => {
        if (!row.identifier.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX)) return;
        if (!tx || !isResetPasswordWrite())
          throw new Error("Reset consumption requires its password transaction");
        assertPasswordWriteLocked(row.value);
        const token = row.identifier.slice(RESET_PASSWORD_IDENTIFIER_PREFIX.length);
        let admitted = admittedResets.get(tx);
        if (admitted?.has(token)) return;
        if (
          !(await admitResetSpend(tx, token, new Date(), {
            activatePrivateInvite: options.emailAndPassword?.requireEmailVerification === false,
          }))
        ) {
          throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
        }
        if (!admitted) {
          admitted = new Set<string>();
          admittedResets.set(tx, admitted);
        }
        admitted.add(token);
      };
      const verificationWrite = async <T>(
        args: Parameters<Adapter["update"]>[0],
        write: (adapter: Adapter) => Promise<T>,
      ): Promise<T> => {
        // Verification can select the user by email or id.
        // Email is immutable. Require scalar, case-sensitive equality before
        // lookup, locks or writes: one selector must identify exactly one user.
        if (
          args.where.length !== 1 ||
          !["id", "email"].includes(args.where[0]!.field) ||
          (args.where[0]!.operator && args.where[0]!.operator !== "eq") ||
          args.where[0]!.mode === "insensitive" ||
          typeof args.where[0]!.value !== "string"
        ) {
          throw new Error("Activation requires an exact user selector");
        }
        const target = await inner.findOne<{ id: string }>({ model: "user", where: args.where });
        if (!target) return write(inner);
        const userId = target.id;
        if (tx) {
          // Reset already holds password-write/credential; never reacquire them.
          await requireOwnerFences(tx, [userId]);
          const result = await write(inner);
          await deleteResetLinks(tx, userId);
          return result;
        }
        return withLockSlot(() =>
          database.$transaction(async (client) => {
            await lockActivation(client, userId);
            const result = await write(make(client));
            await deleteResetLinks(client, userId);
            return result;
          }),
        );
      };
      return {
        ...inner,
        // BA consults this AFTER transaction failure to decide whether queued
        // hooks must run for writes that could not roll back. Advertise the
        // selective reset truth per request, without mutating shared options.
        options: inner.options && {
          ...inner.options,
          adapterConfig: {
            ...inner.options.adapterConfig,
            get transaction() {
              return isResetPasswordWrite() ? inner.transaction : false;
            },
          },
        },
        transaction: async (callback) => {
          if (tx || !isResetPasswordWrite()) return callback(bind(inner, tx));
          // The outer password-write holder reserved this nested slot before
          // opening its lock connection. Hooks flush after this returns/releases.
          return withLockSlot(() =>
            database.$transaction(async (client) => {
              return callback(bind(make(client), client));
            }),
          );
        },
        deleteMany: async (args) => {
          if (args.model.toLowerCase() === "verification" && tx && isResetPasswordWrite()) {
            const hasOr = args.where.some((clause) => clause.connector === "OR");
            const idClause = hasOr
              ? undefined
              : args.where.find(
                  (clause) =>
                    clause.field === "identifier" &&
                    (!clause.operator || clause.operator === "eq") &&
                    clause.mode !== "insensitive" &&
                    typeof clause.value === "string" &&
                    clause.value.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX),
                );
            if (idClause && typeof idClause.value === "string") {
              // Better Auth 1.7.29's consumeVerificationValue runs deleteMany to
              // clear duplicate rows before consumeOne. Admit the reset spend (and
              // acquire the owner fence) before any write executes in tx.
              const [row] = await inner.findMany<{ identifier: string; value: string }>({
                model: "verification",
                where: [{ field: "identifier", value: idClause.value }],
                sortBy: { field: "createdAt", direction: "desc" },
                limit: 1,
              });
              if (row) await admitResetRow(row);
            }
          }
          return inner.deleteMany(args);
        },
        consumeOne: async (args) => {
          if (args.model.toLowerCase() !== "verification") return inner.consumeOne(args);
          const row = await inner.findOne<{ identifier: string; value: string }>({ ...args });
          if (row) await admitResetRow(row);
          return inner.consumeOne(args);
        },
        // Password-reset verification inserts are serialized behind the user's
        // credential-setup fence (owner fence) so a concurrent password change's
        // pre-acquisition snapshot drains any in-flight insert cleanly.
        // An impersonation session is inserted behind the actor fence
        // (impersonation-actor-fence.ts). Every other insert is unchanged.
        create: async (args) => {
          const model = args.model.toLowerCase();
          if (model === "verification") {
            const { identifier, value } = args.data;
            if (
              typeof identifier === "string" &&
              identifier.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX)
            ) {
              if (typeof value !== "string" || value.length === 0) {
                throw new Error("Password reset verification requires a non-empty userId value");
              }
              if (tx) {
                await lockCredentialSetup(tx, value);
                return inner.create(args);
              }
              return withLockSlot(() =>
                database.$transaction(async (client) => {
                  await lockCredentialSetup(client, value);
                  return make(client).create(args);
                }),
              );
            }
            return inner.create(args);
          }
          const { userId, impersonatedBy } = args.data;
          if (
            model !== "session" ||
            typeof impersonatedBy !== "string" ||
            typeof userId !== "string"
          )
            return inner.create(args);
          const fenced = { userId, impersonatedBy };
          if (tx) {
            await fenceImpersonationInsert(tx, fenced);
            return inner.create(args);
          }
          return database.$transaction(async (client) => {
            await fenceImpersonationInsert(client, fenced);
            return make(client).create(args);
          });
        },
        update: async <T>(args: Parameters<Adapter["update"]>[0]): Promise<T | null> => {
          const model = args.model.toLowerCase();
          if (
            model === "account" &&
            "password" in args.update &&
            args.update.password !== undefined
          ) {
            const change = passwordChangeWriteContext();
            if (change) {
              // A change that asked to sign other devices out also revokes the
              // standing credentials; a plain one only kills its pre-acquisition
              // reset links (skipping the write and fence when the snapshot is
              // empty). Both commit with the password write, under the fence.
              const revoke = change.revokeOtherSessions;
              const resetLinkIds = change.preExistingResetLinkIds;
              if (!revoke && resetLinkIds.length === 0) {
                return inner.update<T>(args);
              }
              if (tx) {
                await fenceOwners(tx, [change.userId]);
                const updated = await inner.update<T>(args);
                if (revoke) {
                  await revokeUserCredentialsInTx(tx, change.userId, {
                    keepSessionId: change.sessionId,
                    preserveMachines: true,
                    resetLinkIds,
                  });
                } else {
                  await deleteResetLinks(tx, change.userId, { ids: resetLinkIds });
                }
                return updated;
              }
              // runCapacityOrderedTransaction acquires the nested lock slot reserved
              // by withPasswordWriteLock; never double-acquire a slot here.
              return runCapacityOrderedTransaction(database, async (client) => {
                await fenceOwners(client, [change.userId]);
                const updated = await make(client).update<T>(args);
                if (revoke) {
                  await revokeUserCredentialsInTx(client, change.userId, {
                    keepSessionId: change.sessionId,
                    preserveMachines: true,
                    resetLinkIds,
                  });
                } else {
                  await deleteResetLinks(client, change.userId, { ids: resetLinkIds });
                }
                return updated;
              });
            }
          }
          if (model !== "user" || args.update.emailVerified !== true) return inner.update<T>(args);
          return verificationWrite(args, (writer) => writer.update<T>(args));
        },
        updateMany: async (args) => {
          if (args.model.toLowerCase() !== "user" || args.update.emailVerified !== true)
            return inner.updateMany(args);
          return verificationWrite(args, (writer) => writer.updateMany(args));
        },
      };
    };
    return bind(make(database));
  };
}
