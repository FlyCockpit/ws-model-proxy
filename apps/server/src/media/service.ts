import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import defaultPrisma from "@ws-model-proxy/db";
import { publishMediaAsset, renewLiveMedia } from "./lifecycle.js";
import { MediaTypeNotAllowedError, sniffMediaMime } from "./sniff.js";
import type { MediaStore } from "./store.js";

/** Minimal Prisma surface this module touches — keeps tests easy to mock. */
type MediaPrisma = Pick<typeof defaultPrisma, "mediaAsset">;

/**
 * Thrown when a new upload would push the user's total UNEXPIRED asset bytes
 * past their quota. Distinct so routes can surface a clear 413-style / OpenAI
 * quota error instead of a generic failure. A dedup hit never reaches here (it
 * adds no new bytes).
 */
export class MediaQuotaExceededError extends Error {
  constructor(readonly quotaBytes: number) {
    super(
      `Upload rejected: it would exceed your media storage quota of ${quotaBytes} bytes. ` +
        "Delete or let existing uploads expire, or send this asset as a base64 data URL or external https URL.",
    );
    this.name = "MediaQuotaExceededError";
  }
}

export interface UploadedMedia {
  id: string;
  expiresAt: Date;
  mime: string;
  sizeBytes: number;
  /**
   * The persisted asset's real creation time. On a dedup hit this is the
   * ORIGINAL asset's createdAt (older than `now`), so callers that echo it back
   * stay consistent with what GET reports for the same id.
   */
  createdAt: Date;
  /** True when an identical unexpired upload by the same user was reused. */
  deduped: boolean;
}

/**
 * Stage bytes, sniff the type (allowlist only), run per-user sha256 dedup, and
 * persist metadata. The declared content-type is ignored except as a hint — the
 * stored mime is always the sniffed one.
 *
 * Dedup: if the same user already has an UNEXPIRED asset with identical bytes,
 * the staged copy is discarded and the existing asset's expiresAt is refreshed.
 */
export async function uploadMedia({
  source,
  userId,
  store,
  ttlHours,
  maxUploadBytes,
  maxBytesPerUser,
  prisma = defaultPrisma as unknown as MediaPrisma,
  now = () => new Date(),
}: {
  source: Readable;
  userId: string;
  store: MediaStore;
  ttlHours: number;
  /** Hard per-upload byte cap enforced WHILE streaming (defense in depth). */
  maxUploadBytes?: number;
  /** Per-user total-bytes quota; 0/undefined disables. Dedup hits are exempt. */
  maxBytesPerUser?: number;
  prisma?: MediaPrisma;
  now?: Date | (() => Date);
}): Promise<UploadedMedia> {
  const staged = await store.stage(source, { maxBytes: maxUploadBytes });

  try {
    const mime = sniffMediaMime(staged.header);
    if (!mime) throw new MediaTypeNotAllowedError();

    // Read the clock after staging: a streamed upload may cross an expiry boundary.
    const currentTime = typeof now === "function" ? now() : now;
    const expiresAt = new Date(currentTime.getTime() + ttlHours * 60 * 60 * 1000);

    const existing = await prisma.mediaAsset.findFirst({
      where: { userId, sha256: staged.sha256, state: "LIVE", expiresAt: { gt: currentTime } },
      orderBy: { createdAt: "desc" },
      select: { id: true, mime: true, sizeBytes: true, createdAt: true },
    });

    if (existing) {
      // A concurrent expiry or admin deletion may have claimed the candidate since lookup.
      // Only discard the staged copy after securing a still-LIVE, unexpired row.
      const renewed = await renewLiveMedia({
        id: existing.id,
        expiresAt,
        now: currentTime,
        prisma,
      });
      if (renewed) {
        return {
          id: existing.id,
          expiresAt,
          mime: existing.mime,
          sizeBytes: existing.sizeBytes,
          createdAt: existing.createdAt,
          deduped: true,
        };
      }
    }

    // Per-user storage quota. Checked as late as sensible — the real size is known
    // now (post-staging) and a dedup hit already returned above, so a reused
    // upload never counts. Sum the user's UNEXPIRED live bytes; reject and discard the
    // staged temp if this new upload would push them over.
    if (typeof maxBytesPerUser === "number" && maxBytesPerUser > 0) {
      const agg = await prisma.mediaAsset.aggregate({
        where: { userId, state: "LIVE", expiresAt: { gt: currentTime } },
        _sum: { sizeBytes: true },
      });
      const existingBytes = agg._sum.sizeBytes ?? 0;
      if (existingBytes + staged.sizeBytes > maxBytesPerUser) {
        throw new MediaQuotaExceededError(maxBytesPerUser);
      }
    }

    const id = randomUUID();
    const asset = await publishMediaAsset({
      id,
      userId,
      mime,
      staged,
      expiresAt,
      now: currentTime,
      prisma,
      store,
    });

    return {
      id: asset.id,
      expiresAt,
      mime,
      sizeBytes: staged.sizeBytes,
      createdAt: asset.createdAt,
      deduped: false,
    };
  } finally {
    // Idempotent, and a no-op after commit. Covers every post-staging DB failure.
    await staged.discard();
  }
}
