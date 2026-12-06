import defaultPrisma from "@ws-model-proxy/db";
import { getMediaConfig } from "./config.js";
import {
  claimAndDeleteExpiredMedia,
  claimAndDeleteStalePublishingMedia,
  finishDeletingMedia,
  STALE_PUBLISHING_MS,
} from "./lifecycle.js";
import { LocalMediaStore, type MediaStore } from "./store.js";

type MediaPrisma = Pick<typeof defaultPrisma, "mediaAsset">;

const SWEEP_INTERVAL_MS = 60 * 60 * 1000; // hourly
const SWEEP_BATCH = 500;
const BOOT_SWEEP_DELAY_MS = 30_000;
// Staged temp files and unreferenced final objects this old are crashed-process
// leftovers (a live upload commits or discards within seconds).
const STALE_TMP_MS = 24 * 60 * 60 * 1000;
const ORPHAN_OBJECT_MS = STALE_PUBLISHING_MS;

/**
 * Reclaim media assets that are:
 * 1. Already claimed in `DELETING` (e.g. after a transient unlink/DB failure or crash),
 * 2. Stuck in `PUBLISHING` past `STALE_PUBLISHING_MS`, or
 * 3. `LIVE` and past `expiresAt`.
 * Returns the number of assets removed. Logs counts ONLY — never ids or user data.
 */
export async function sweepExpiredMedia({
  store,
  prisma = defaultPrisma as unknown as MediaPrisma,
  now = new Date(),
}: {
  store: MediaStore;
  prisma?: MediaPrisma;
  now?: Date;
}): Promise<number> {
  let removed = 0;
  const skippedIds: string[] = [];
  const stalePublishingCutoff = new Date(now.getTime() - STALE_PUBLISHING_MS);

  // Batch to avoid loading an unbounded set of ids into memory.
  for (;;) {
    const candidates = await prisma.mediaAsset.findMany({
      where: {
        id: { notIn: skippedIds },
        OR: [
          { state: "DELETING" },
          { state: "PUBLISHING", stateChangedAt: { lte: stalePublishingCutoff } },
          { state: "LIVE", expiresAt: { lte: now } },
        ],
      },
      select: { id: true, state: true },
      take: SWEEP_BATCH,
    });
    if (candidates.length === 0) break;

    for (const candidate of candidates) {
      try {
        if (candidate.state === "DELETING") {
          removed += await finishDeletingMedia({ id: candidate.id, prisma, store });
        } else if (candidate.state === "PUBLISHING") {
          removed += await claimAndDeleteStalePublishingMedia({
            id: candidate.id,
            cutoff: stalePublishingCutoff,
            now,
            prisma,
            store,
          });
        } else {
          removed += await claimAndDeleteExpiredMedia({ id: candidate.id, now, prisma, store });
        }
      } catch {
        console.warn("[media] expired asset deletion failed; retained for retry.");
        skippedIds.push(candidate.id);
      }
    }

    if (candidates.length < SWEEP_BATCH) break;
  }
  return removed;
}

/**
 * Reclaim final object files in storage that are older than `olderThanMs` and have
 * no corresponding `MediaAsset` row in Postgres (e.g. crash or manual DB cleanup).
 */
export async function sweepOrphanMediaObjects({
  store,
  prisma = defaultPrisma as unknown as MediaPrisma,
  olderThanMs = ORPHAN_OBJECT_MS,
}: {
  store: MediaStore;
  prisma?: MediaPrisma;
  olderThanMs?: number;
}): Promise<number> {
  if (!store.sweepOrphanObjects) return 0;
  return store.sweepOrphanObjects(olderThanMs, async (ids) => {
    const rows = await prisma.mediaAsset.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true },
    });
    return new Set(rows.map((row) => row.id));
  });
}

/**
 * Start the in-process hourly sweep when media is configured. Returns a stop
 * function that cancels both the boot timer and recurring interval and awaits
 * any in-flight sweep, or null when media is off.
 */
export function startMediaCleanup(deps?: {
  store?: MediaStore;
  prisma?: MediaPrisma;
  bootDelayMs?: number;
  intervalMs?: number;
}): (() => Promise<void>) | null {
  let store = deps?.store;
  if (!store) {
    const config = getMediaConfig();
    if (!config) return null;
    store = new LocalMediaStore(config.root);
  }
  const activeStore = store;
  const activePrisma = deps?.prisma ?? (defaultPrisma as unknown as MediaPrisma);
  const bootDelayMs = deps?.bootDelayMs ?? BOOT_SWEEP_DELAY_MS;
  const intervalMs = deps?.intervalMs ?? SWEEP_INTERVAL_MS;

  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const run = () => {
    if (stopped || inFlight) return;
    inFlight = (async () => {
      try {
        const removed = await sweepExpiredMedia({ store: activeStore, prisma: activePrisma });
        if (removed > 0) {
          console.log(`[media] cleanup swept ${removed} expired asset(s).`);
        }
      } catch {
        console.warn("[media] cleanup sweep failed.");
      }

      if (stopped) return;
      try {
        const removed = await activeStore.sweepStaleTmp(STALE_TMP_MS);
        if (removed > 0) {
          console.log(`[media] cleanup removed ${removed} stale staging file(s).`);
        }
      } catch {
        console.warn("[media] cleanup stale-tmp sweep failed.");
      }

      if (stopped) return;
      try {
        const removed = await sweepOrphanMediaObjects({
          store: activeStore,
          prisma: activePrisma,
        });
        if (removed > 0) {
          console.log(`[media] cleanup removed ${removed} orphan object file(s).`);
        }
      } catch {
        console.warn("[media] cleanup orphan-object sweep failed.");
      }
    })().finally(() => {
      inFlight = null;
    });
  };

  const timer = setInterval(run, intervalMs);
  // Don't keep the event loop alive solely for the sweep.
  timer.unref?.();
  // Kick one sweep shortly after boot without blocking startup.
  const bootTimer = setTimeout(run, bootDelayMs);
  bootTimer.unref?.();

  return async () => {
    stopped = true;
    clearTimeout(bootTimer);
    clearInterval(timer);
    if (inFlight) await inFlight;
  };
}
