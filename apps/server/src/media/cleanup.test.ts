import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalMediaStore, type MediaStore } from "./store.js";

vi.mock("@ws-model-proxy/db", () => ({ default: {} }));
vi.mock("@ws-model-proxy/env/server", () => ({ env: {} }));
const { startMediaCleanup, sweepExpiredMedia, sweepOrphanMediaObjects } = await import(
  "./cleanup.js"
);
const { STALE_PUBLISHING_MS } = await import("./lifecycle.js");

const NOW = new Date("2026-11-12T12:00:00Z");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33, 0x44]);

type Row = {
  id: string;
  state: "PUBLISHING" | "LIVE" | "DELETING";
  stateChangedAt: Date;
  expiresAt: Date;
};

function fixture(count: number, makeRow?: (i: number) => Partial<Row>) {
  let rows: Row[] = Array.from({ length: count }, (_, i) => ({
    id: `asset-${i}`,
    state: "LIVE",
    stateChangedAt: NOW,
    expiresAt: NOW,
    ...makeRow?.(i),
  }));
  const mediaAsset = {
    findMany: vi.fn(
      async ({
        where,
        take,
      }: {
        where: {
          id?: { notIn?: string[]; in?: string[] };
          OR?: Array<Record<string, unknown>>;
        };
        take?: number;
      }) => {
        const filtered = rows.filter((row) => {
          if (where.id?.notIn?.includes(row.id)) return false;
          if (where.id?.in && !where.id.in.includes(row.id)) return false;
          if (!where.OR) return true;
          return where.OR.some((clause) => {
            if (clause.state === "DELETING") return row.state === "DELETING";
            if (clause.state === "PUBLISHING") {
              const cutoff = (clause.stateChangedAt as { lte: Date }).lte;
              return row.state === "PUBLISHING" && row.stateChangedAt <= cutoff;
            }
            if (clause.state === "LIVE") {
              const lte = (clause.expiresAt as { lte: Date }).lte;
              return row.state === "LIVE" && row.expiresAt <= lte;
            }
            return false;
          });
        });
        return take ? filtered.slice(0, take) : filtered;
      },
    ),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: {
          id: string;
          state: Row["state"];
          expiresAt?: { lte: Date };
          stateChangedAt?: { lte: Date };
        };
        data: { state: Row["state"]; stateChangedAt: Date };
      }) => {
        let countUpdated = 0;
        for (const row of rows) {
          if (row.id !== where.id || row.state !== where.state) continue;
          if (where.expiresAt && row.expiresAt > where.expiresAt.lte) continue;
          if (where.stateChangedAt && row.stateChangedAt > where.stateChangedAt.lte) continue;
          row.state = data.state;
          row.stateChangedAt = data.stateChangedAt;
          countUpdated += 1;
        }
        return { count: countUpdated };
      },
    ),
    deleteMany: vi.fn(async ({ where }: { where: { id: string; state: Row["state"] } }) => {
      const before = rows.length;
      rows = rows.filter((row) => row.id !== where.id || row.state !== where.state);
      return { count: before - rows.length };
    }),
  };
  const prisma = { mediaAsset };
  const store = {
    delete: vi.fn(async (_id: string) => {}),
    stage: vi.fn<MediaStore["stage"]>(),
    getStream: vi.fn<MediaStore["getStream"]>(),
    sweepStaleTmp: vi.fn<MediaStore["sweepStaleTmp"]>(async () => 0),
    sweepOrphanObjects: vi.fn(async () => 0),
  };
  return { prisma, store, rows: () => rows };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sweepExpiredMedia", () => {
  it("keeps bytes when expiry was refreshed before the LIVE -> DELETING CAS", async () => {
    const { prisma, store, rows } = fixture(1);
    const row = rows()[0]!;
    prisma.mediaAsset.findMany.mockImplementationOnce(async () => {
      row.expiresAt = new Date(NOW.getTime() + 60_000);
      return [row];
    });
    expect(await sweepExpiredMedia({ prisma: prisma as never, store, now: NOW })).toBe(0);
    expect(store.delete).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.state).toBe("LIVE");
  });

  it("keeps failed unlinks in DELETING for retry, excludes failed ids, and finishes a full batch", async () => {
    const { prisma, store, rows } = fixture(501);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.delete.mockImplementation(async (id) => {
      if (id === "asset-0") throw new Error("secret path or database credentials");
    });
    expect(await sweepExpiredMedia({ prisma: prisma as never, store, now: NOW })).toBe(500);
    expect(rows().map((row) => ({ id: row.id, state: row.state }))).toEqual([
      { id: "asset-0", state: "DELETING" },
    ]);
    expect(store.delete.mock.calls.filter(([id]) => id === "asset-0")).toHaveLength(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[media] expired asset deletion failed; retained for retry.",
    );

    // Next sweep retries the DELETING row once storage recovers.
    store.delete.mockResolvedValue(undefined);
    expect(await sweepExpiredMedia({ prisma: prisma as never, store, now: NOW })).toBe(1);
    expect(rows()).toEqual([]);
  });

  it("moves LIVE -> DELETING before unlinking and removes the row only after unlink", async () => {
    const { prisma, store, rows } = fixture(1);
    store.delete.mockImplementation(async () => {
      expect(rows()).toHaveLength(1);
      expect(rows()[0]?.state).toBe("DELETING");
    });
    expect(await sweepExpiredMedia({ prisma: prisma as never, store, now: NOW })).toBe(1);
    expect(rows()).toEqual([]);
  });

  it("reclaims stale PUBLISHING rows while leaving fresh in-flight uploads alone", async () => {
    const { prisma, store, rows } = fixture(2, (i) =>
      i === 0
        ? {
            state: "PUBLISHING",
            stateChangedAt: new Date(NOW.getTime() - STALE_PUBLISHING_MS - 1_000),
            expiresAt: new Date(NOW.getTime() + 3_600_000),
          }
        : {
            state: "PUBLISHING",
            stateChangedAt: new Date(NOW.getTime() - 1_000),
            expiresAt: new Date(NOW.getTime() + 3_600_000),
          },
    );
    expect(await sweepExpiredMedia({ prisma: prisma as never, store, now: NOW })).toBe(1);
    expect(rows().map((r) => r.id)).toEqual(["asset-1"]);
  });

  it("sweeps orphan final objects older than the grace window while keeping referenced ones (codex SM-03)", async () => {
    const root = await mkdtemp(join(tmpdir(), "media-orphan-"));
    try {
      const store = new LocalMediaStore(root);
      const staged1 = await store.stage(Readable.from([PNG]));
      await staged1.commit("referenced-id");
      const staged2 = await store.stage(Readable.from([PNG]));
      await staged2.commit("orphan-old");
      const staged3 = await store.stage(Readable.from([PNG]));
      await staged3.commit("orphan-fresh");

      const oldTime = new Date(Date.now() - 2 * STALE_PUBLISHING_MS);
      await utimes(join(root, "objects", "re", "referenced-id"), oldTime, oldTime);
      await utimes(join(root, "objects", "or", "orphan-old"), oldTime, oldTime);

      const prisma = {
        mediaAsset: {
          findMany: vi.fn(async () => [{ id: "referenced-id" }]),
        },
      };
      const removed = await sweepOrphanMediaObjects({
        store,
        prisma: prisma as never,
        olderThanMs: STALE_PUBLISHING_MS,
      });
      expect(removed).toBe(1);
      const kept = await store.getStream("referenced-id");
      expect(kept).not.toBeNull();
      kept?.stream.destroy();
      const fresh = await store.getStream("orphan-fresh");
      expect(fresh).not.toBeNull();
      fresh?.stream.destroy();
      expect(await store.getStream("orphan-old")).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("startMediaCleanup", () => {
  it("cancels the startup boot timer when stopped before 30s (agy SM-40)", async () => {
    vi.useFakeTimers();
    const { prisma, store } = fixture(0);
    const stop = startMediaCleanup({
      store,
      prisma: prisma as never,
      bootDelayMs: 30_000,
      intervalMs: 60_000,
    });
    expect(stop).not.toBeNull();
    await stop!();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(prisma.mediaAsset.findMany).not.toHaveBeenCalled();
    expect(store.sweepStaleTmp).not.toHaveBeenCalled();
  });
});
