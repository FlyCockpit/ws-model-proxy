/**
 * Single transition authority for the durable `MediaAsset` lifecycle:
 *
 *   PUBLISHING ──(commit bytes + promote CAS)──▶ LIVE ──(renew CAS)──▶ LIVE
 *        │                                         │
 *        ├──(commit/promote abort)──▶ DELETING ◀──(expiry/admin CAS)──┘
 *                                        │
 *                              (store.delete + row delete)
 *                                        ▼
 *                                     [gone]
 *
 * Invariants:
 * - Only `LIVE` assets are readable, signable, or eligible for dedup/renewal.
 * - Bytes are never unlinked until a database CAS has durably moved the row into
 *   `DELETING`, so a racing renewal can never have its backing bytes removed.
 * - A `store.delete` or metadata-delete failure leaves the row in `DELETING`
 *   (invisible to readers and dedup) so the background sweep retries cleanly.
 * - Publishing inserts a `PUBLISHING` row before committing bytes and reconciles
 *   ambiguous promotion errors against the database before touching any bytes.
 */
import type defaultPrisma from "@ws-model-proxy/db";
import type { MediaStore, StagedObject } from "./store.js";

export type MediaLifecyclePrisma = Pick<typeof defaultPrisma, "mediaAsset">;

/** How long a `PUBLISHING` row may sit before cleanup treats it as a crashed upload. */
export const STALE_PUBLISHING_MS = 15 * 60 * 1000;

/** Renew a `LIVE`, unexpired asset's TTL. Returns false if it expired or entered `DELETING`. */
export async function renewLiveMedia({
  id,
  expiresAt,
  now,
  prisma,
}: {
  id: string;
  expiresAt: Date;
  now: Date;
  prisma: MediaLifecyclePrisma;
}): Promise<boolean> {
  const refreshed = await prisma.mediaAsset.updateMany({
    where: { id, state: "LIVE", expiresAt: { gt: now } },
    data: { expiresAt },
  });
  return refreshed.count > 0;
}

/**
 * Finish removing an asset already durably claimed in `DELETING`: unlink bytes first,
 * then remove the `DELETING` row. Throws if unlinking fails so the row stays `DELETING`
 * for a later retry.
 */
export async function finishDeletingMedia({
  id,
  prisma,
  store,
}: {
  id: string;
  prisma: MediaLifecyclePrisma;
  store: MediaStore;
}): Promise<number> {
  await store.delete(id);
  const { count } = await prisma.mediaAsset.deleteMany({
    where: { id, state: "DELETING" },
  });
  return count;
}

/**
 * Claim an expired `LIVE` asset (`LIVE -> DELETING` where `expiresAt <= now`) and then
 * unlink bytes and delete the row. Returns `0` without touching bytes if a renewal won
 * first or another worker already claimed it.
 */
export async function claimAndDeleteExpiredMedia({
  id,
  now,
  prisma,
  store,
}: {
  id: string;
  now: Date;
  prisma: MediaLifecyclePrisma;
  store: MediaStore;
}): Promise<number> {
  const claimed = await prisma.mediaAsset.updateMany({
    where: { id, state: "LIVE", expiresAt: { lte: now } },
    data: { state: "DELETING", stateChangedAt: now },
  });
  if (claimed.count === 0) return 0;
  return finishDeletingMedia({ id, prisma, store });
}

/**
 * Claim a stale `PUBLISHING` asset (`PUBLISHING -> DELETING` where `stateChangedAt <= cutoff`)
 * and remove its bytes + row.
 */
export async function claimAndDeleteStalePublishingMedia({
  id,
  cutoff,
  now,
  prisma,
  store,
}: {
  id: string;
  cutoff: Date;
  now: Date;
  prisma: MediaLifecyclePrisma;
  store: MediaStore;
}): Promise<number> {
  const claimed = await prisma.mediaAsset.updateMany({
    where: { id, state: "PUBLISHING", stateChangedAt: { lte: cutoff } },
    data: { state: "DELETING", stateChangedAt: now },
  });
  if (claimed.count === 0) return 0;
  return finishDeletingMedia({ id, prisma, store });
}

/**
 * Claim any asset for administrative deletion (`PUBLISHING | LIVE | DELETING -> DELETING`)
 * before unlinking bytes. If unlinking or row deletion fails, the row remains `DELETING`
 * (excluded from reads and dedup) for the background sweep to finish.
 */
export async function claimAndDeleteMediaForAdmin({
  id,
  now = new Date(),
  prisma,
  store,
}: {
  id: string;
  now?: Date;
  prisma: MediaLifecyclePrisma;
  store: MediaStore;
}): Promise<number> {
  const claimed = await prisma.mediaAsset.updateMany({
    where: { id, state: { in: ["PUBLISHING", "LIVE", "DELETING"] } },
    data: { state: "DELETING", stateChangedAt: now },
  });
  if (claimed.count === 0) return 0;
  return finishDeletingMedia({ id, prisma, store });
}

/**
 * Publish a staged upload through explicit durable states:
 * 1. Insert the metadata row in `PUBLISHING`.
 * 2. Commit staged bytes to the final object path.
 * 3. Promote `PUBLISHING -> LIVE` via CAS.
 *
 * On an ambiguous promotion error, reconcile the database row before touching bytes so a
 * committed promotion can never have its backing bytes deleted by compensation.
 */
export async function publishMediaAsset({
  id,
  userId,
  mime,
  staged,
  expiresAt,
  now,
  prisma,
  store,
}: {
  id: string;
  userId: string;
  mime: string;
  staged: StagedObject;
  expiresAt: Date;
  now: Date;
  prisma: MediaLifecyclePrisma;
  store: MediaStore;
}): Promise<{ id: string; createdAt: Date }> {
  const created = await prisma.mediaAsset.create({
    data: {
      id,
      userId,
      mime,
      sizeBytes: staged.sizeBytes,
      sha256: staged.sha256,
      expiresAt,
      state: "PUBLISHING",
      stateChangedAt: now,
    },
    select: { id: true, createdAt: true },
  });

  const abortPublishing = async () => {
    const claimed = await prisma.mediaAsset
      .updateMany({
        where: { id: created.id, state: "PUBLISHING" },
        data: { state: "DELETING", stateChangedAt: new Date() },
      })
      .catch(() => ({ count: 0 }));
    if (claimed.count > 0) {
      await finishDeletingMedia({ id: created.id, prisma, store }).catch(() => {});
    }
  };

  try {
    await staged.commit(created.id);
  } catch (err) {
    await abortPublishing();
    throw err;
  }

  let promotedCount: number;
  try {
    const promoted = await prisma.mediaAsset.updateMany({
      where: { id: created.id, state: "PUBLISHING" },
      data: { state: "LIVE", stateChangedAt: now },
    });
    promotedCount = promoted.count;
  } catch (err) {
    // Reconcile before any compensation: if promotion actually committed before a
    // transport/client error, NEVER delete the live object's bytes.
    const current = await prisma.mediaAsset
      .findUnique({
        where: { id: created.id },
        select: { state: true },
      })
      .catch(() => undefined);
    if (current?.state === "LIVE") {
      return created;
    }
    if (current?.state === "PUBLISHING") {
      await abortPublishing();
    }
    throw err;
  }

  if (promotedCount === 1) {
    return created;
  }

  // Promotion returned 0 cleanly (e.g. preempted by admin delete before promote).
  // Reconcile once: only unlink if the row is confirmed absent; never touch LIVE bytes.
  const current = await prisma.mediaAsset
    .findUnique({
      where: { id: created.id },
      select: { state: true },
    })
    .catch(() => undefined);
  if (current?.state === "LIVE") {
    return created;
  }
  if (current === null) {
    await store.delete(created.id).catch(() => {});
  } else if (current?.state === "PUBLISHING") {
    await abortPublishing();
  }
  throw new Error("Media asset publication was preempted before becoming live.");
}
