/**
 * An impersonation session (Better Auth `impersonatedBy`) acts on the actor's
 * admin authority, so it may only be inserted while that actor is still a
 * live verified admin: the admin token (roles.ts), a verified email, no active
 * ban or archive, no pending deletion.
 *
 * Better Auth checks the actor when `/admin/impersonate-user` starts, then
 * inserts the session later. `users.setRole`, `users.archive` and
 * `users.remove` revoke the actor and delete the sessions it impersonates
 * (`impersonatedBy`) in one transaction, so a revocation racing that window
 * must either refuse the insertion or see the inserted session:
 *
 * - Revocation first: the insertion's transaction (the selective adapter,
 *   credential-setup-adapter.ts) rewrites the actor's `user` row before it
 *   inserts ({@link fenceImpersonationInsert}). READ COMMITTED, so it waits
 *   for the revocation's row write and reads the actor as committed, and
 *   refuses.
 * - Insertion first: the revocations run SERIALIZABLE (admin-presence.ts
 *   `withAdminRemovalGuard`, the deletion mark). A snapshot that predates the
 *   insertion's commit cannot see the new session, but its own write to the
 *   actor row then meets the insertion's committed row version and fails with
 *   a serialization error (CONFLICT, nothing changed; the admin retries). A
 *   mere row lock would not do: a lock alone never fails a later updater.
 *
 * {@link refuseImpersonationByInactiveAdmin} gives the ordinary case its 403
 * from the session-create hook; the fence is the commit point.
 *
 * Lock order: both user rows of the session (owner FOR SHARE, actor written)
 * in the database's id order, before the insert; the `session_refuse_deleting_user` trigger
 * then re-reads rows already held (packages/db capacity-lock-order.ts).
 */
import prisma, { type Prisma } from "@ws-model-proxy/db";
import { APIError } from "better-auth/api";
import { isUserBanned } from "./is-user-banned";
import { isAdminRole } from "./roles";

export const IMPERSONATOR_NOT_ADMIN_MESSAGE =
  "Only an active, verified admin can impersonate a user.";

type ActorRow = {
  role: string | null;
  emailVerified: boolean;
  banned: boolean | null;
  banExpires: Date | null;
  deletionRequestedAt: Date | null;
};

function isLiveAdmin(actor: ActorRow | null | undefined, now = new Date()): boolean {
  return (
    !!actor &&
    isAdminRole(actor.role) &&
    actor.emailVerified === true &&
    actor.deletionRequestedAt === null &&
    !isUserBanned(actor, now)
  );
}

function notAdmin(): APIError {
  return new APIError("FORBIDDEN", {
    message: IMPERSONATOR_NOT_ADMIN_MESSAGE,
    code: "IMPERSONATOR_NOT_ADMIN",
  });
}

/** `databaseHooks.session.create.before`: a plain read, for the ordinary 403. */
export async function refuseImpersonationByInactiveAdmin(
  session: { userId: string; impersonatedBy?: string | null },
  db: Pick<typeof prisma, "user"> = prisma,
): Promise<void> {
  const actorId = session.impersonatedBy;
  if (typeof actorId !== "string") return;
  const actor = await db.user.findUnique({
    where: { id: actorId },
    select: {
      role: true,
      emailVerified: true,
      banned: true,
      banExpires: true,
      deletionRequestedAt: true,
    },
  });
  if (!isLiveAdmin(actor)) throw notAdmin();
}

/**
 * Inside the transaction that inserts the impersonation session, before the
 * insert: hold the owner's row, rewrite the actor's row (no value changes) and
 * refuse unless the actor, as now committed, is a live verified admin.
 */
export async function fenceImpersonationInsert(
  tx: Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw">,
  session: { userId: string; impersonatedBy: string },
): Promise<void> {
  // The database's own id order, as the other sorted user-row lockers use
  // (`ORDER BY id`), so a JavaScript sort's collation can never disagree.
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "user"
    WHERE id IN (${session.userId}, ${session.impersonatedBy}) ORDER BY id`;
  if (!rows.some((row) => row.id === session.impersonatedBy)) throw notAdmin();
  for (const { id } of rows) {
    if (id !== session.impersonatedBy) {
      await tx.$executeRaw`SELECT id FROM "user" WHERE id = ${id} FOR SHARE`;
      continue;
    }
    const [actor] = await tx.$queryRaw<ActorRow[]>`
      UPDATE "user" SET role = role WHERE id = ${id}
      RETURNING role, "emailVerified", banned, "banExpires", "deletionRequestedAt"`;
    if (!isLiveAdmin(actor)) throw notAdmin();
  }
}
