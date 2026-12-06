import type defaultPrisma from "@ws-model-proxy/db";
import { claimAndDeleteExpiredMedia } from "./lifecycle.js";
import type { MediaStore } from "./store.js";

/**
 * Claim an expired `LIVE` asset (`LIVE -> DELETING` where `expiresAt <= now`)
 * before unlinking its bytes. Refreshes that win first leave `count === 0` so
 * bytes are untouched; an unlink failure leaves the row in `DELETING` (invisible
 * to readers and dedup) for the cleanup sweep to retry.
 */
export function deleteExpiredMedia({
  id,
  now,
  prisma,
  store,
}: {
  id: string;
  now: Date;
  prisma: Pick<typeof defaultPrisma, "mediaAsset">;
  store: MediaStore;
}): Promise<number> {
  return claimAndDeleteExpiredMedia({ id, now, prisma, store });
}
