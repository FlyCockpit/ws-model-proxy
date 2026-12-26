import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  locks: new Set<string>(),
  fences: new Set<string>(),
  fenceWaiters: [] as Array<() => void>,
  verification: { findFirst: vi.fn(), findMany: vi.fn() },
  sessionFindFirst: vi.fn(),
  $transaction: vi.fn(),
}));

const quarantine = vi.hoisted(() => vi.fn(async (_userId: string) => {}));

vi.mock("@ws-model-proxy/db", () => ({ default: db }));
vi.mock("./credential-revocation", () => ({ quarantineUntrustedPasswordWrite: quarantine }));
// Pool of 3 → two lock slots: exactly one password write (its lock plus the
// revocation it runs) at a time.
vi.mock("@ws-model-proxy/env/shared", () => ({ env: { DATABASE_POOL_MAX: 3 } }));

const { withLockSlot: withCliCredentialLockSlot } = await import("./lock-slots");
const { releaseSlots, tryAcquireSlots } = await import("./lock-slots");
const { passwordWriteLockHeld, passwordWriteLockKey, withPasswordWriteLock } = await import(
  "./password-write-lock"
);

const { configureLockSlots } = await import("./lock-slots");
configureLockSlots(3);

const ok = () => new Response("ok");
const noSession = async () => null;
const post = (path: string, body: unknown, query = "") =>
  new Request(`https://app.example.test/api/auth${path}${query}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  db.locks.clear();
  db.fences.clear();
  db.fenceWaiters.length = 0;
  db.verification.findMany.mockResolvedValue([]);
  db.$transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
    const held: string[] = [];
    const heldFences: string[] = [];
    try {
      return await work({
        $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (sql.includes("wsmp_acquire_fences")) {
            const requested = values[0] as string[];
            for (const fence of requested) {
              if (heldFences.includes(fence)) continue;
              while (db.fences.has(fence)) {
                await new Promise<void>((resolve) => {
                  db.fenceWaiters.push(resolve);
                });
              }
              db.fences.add(fence);
              heldFences.push(fence);
            }
            return [{ acquired: true }];
          }
          const key = String(values[0]);
          if (held.includes(key)) return [{ locked: true }]; // re-entrant
          if (db.locks.has(key)) return [{ locked: false }];
          db.locks.add(key);
          held.push(key);
          return [{ locked: true }];
        },
        session: { findFirst: db.sessionFindFirst },
        verification: { findMany: db.verification.findMany },
      });
    } finally {
      for (const key of held) db.locks.delete(key);
      if (heldFences.length > 0) {
        for (const fence of heldFences) db.fences.delete(fence);
        for (const wake of db.fenceWaiters.splice(0)) wake();
      }
    }
  });
});

describe("guardPasswordAccountCreate", () => {
  it.each([
    undefined,
    null,
    {},
    { path: "/set-password" },
    { path: "/anything" },
    { path: "/admin/create-user" },
  ])("refuses an unlocked password-bearing create with context %j", async (context) => {
    const { guardPasswordAccountCreate } = await import("./password-write-lock");
    expect(() => guardPasswordAccountCreate({ password: "hash" }, context)).toThrow(
      /password-write lock/,
    );
  });

  it("allows only sign-up and the server-granted admin invite to create first credentials unlocked", async () => {
    const { guardPasswordAccountCreate } = await import("./password-write-lock");
    const { runWithAdminInviteLocale } = await import("./admin-invite-locale");
    expect(() =>
      guardPasswordAccountCreate({ password: "hash" }, { path: "/sign-up/email" }),
    ).not.toThrow();
    await runWithAdminInviteLocale("en-US", async () => {
      expect(() =>
        guardPasswordAccountCreate({ password: "hash" }, { path: "/admin/create-user" }),
      ).not.toThrow();
      // The invite grant alone cannot exempt a server-only password write.
      expect(() => guardPasswordAccountCreate({ password: "hash" }, undefined)).toThrow(
        /password-write lock/,
      );
    });
  });

  it.each([undefined, null, {}, { path: "/callback/sso" }, { path: "/sign-in/social" }])(
    "allows a passwordless IdP account with context %j",
    async (context) => {
      const { guardPasswordAccountCreate } = await import("./password-write-lock");
      for (const account of [{}, { password: null }, { password: undefined }]) {
        expect(() => guardPasswordAccountCreate(account, context)).not.toThrow();
      }
    },
  );

  it("confirms a locked password-bearing create without endpoint context", async () => {
    const { guardPasswordAccountCreate, confirmPasswordWriteLocked } = await import(
      "./password-write-lock"
    );
    const response = await withPasswordWriteLock(
      "/admin/set-user-password",
      post("/admin/set-user-password", { userId: "u1" }),
      async () => {
        guardPasswordAccountCreate({ password: "hash" }, undefined);
        await confirmPasswordWriteLocked();
        return ok();
      },
      { getSession: noSession },
    );
    expect(response.status).toBe(200);
    expect(quarantine).not.toHaveBeenCalled();
  });
});

describe("withPasswordWriteLock", () => {
  it("locks the user a reset token belongs to (body or query), and the user an admin sets", async () => {
    db.verification.findFirst.mockResolvedValue({ value: "u1" });
    const seen: string[] = [];
    const run = async () => {
      seen.push(`${[...db.locks].join(",")}:${passwordWriteLockHeld()}`);
      return ok();
    };
    await withPasswordWriteLock("/reset-password", post("/reset-password", { token: "tk" }), run, {
      getSession: noSession,
    });
    await withPasswordWriteLock("/reset-password", post("/reset-password", {}, "?token=tq"), run, {
      getSession: noSession,
    });
    await withPasswordWriteLock(
      "/admin/set-user-password",
      post("/admin/set-user-password", { userId: "u2", newPassword: "x" }),
      run,
      { getSession: noSession },
    );
    expect(db.verification.findFirst.mock.calls.map(([q]) => q.where.identifier)).toEqual([
      "reset-password:tk",
      "reset-password:tq",
    ]);
    expect(seen).toEqual([
      `${passwordWriteLockKey("u1")}:true`,
      `${passwordWriteLockKey("u1")}:true`,
      `${passwordWriteLockKey("u2")}:true`,
    ]);
    expect(passwordWriteLockHeld()).toBe(false);
  });

  it("runs unlocked when there is no target (unknown token, no session)", async () => {
    db.verification.findFirst.mockResolvedValue(null);
    const run = vi.fn(async () => {
      expect(passwordWriteLockHeld()).toBe(false);
      return ok();
    });
    await withPasswordWriteLock("/reset-password", post("/reset-password", { token: "x" }), run, {
      getSession: noSession,
    });
    await withPasswordWriteLock("/change-password", post("/change-password", {}), run, {
      getSession: noSession,
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("re-checks a change's session inside the lock and answers 401 without running when it is gone", async () => {
    db.sessionFindFirst.mockResolvedValue(null);
    const run = vi.fn(async () => ok());
    const res = await withPasswordWriteLock("/change-password", post("/change-password", {}), run, {
      getSession: async () => ({ user: { id: "u1" }, session: { id: "s1" } }),
    });
    expect(res.status).toBe(401);
    expect(run).not.toHaveBeenCalled();
    expect(db.sessionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "s1",
          userId: "u1",
          expiresAt: { gt: expect.any(Date) },
        }),
      }),
    );
  });

  it("two concurrent password writes that each run a revocation both finish (slots reserved up front)", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const write = (userId: string) =>
      withPasswordWriteLock(
        "/admin/set-user-password",
        post("/admin/set-user-password", { userId }),
        async () => {
          await gate;
          // The credential revocation the reset/change handler runs.
          await withCliCredentialLockSlot(async () => undefined);
          return ok();
        },
        { getSession: noSession },
      );
    const both = Promise.all([write("u1"), write("u2")]);
    open();
    const results = await Promise.race([
      both,
      new Promise<"deadlock">((resolve) => setTimeout(() => resolve("deadlock"), 2_000)),
    ]);
    expect(results).not.toBe("deadlock");
  });

  it("answers 503 when every lock slot stays taken past the wait, and leaves no waiter behind", async () => {
    expect(tryAcquireSlots(2)).toBe(true);
    const run = vi.fn(async () => ok());
    const res = await withPasswordWriteLock(
      "/admin/set-user-password",
      post("/admin/set-user-password", { userId: "u1" }),
      run,
      { getSession: noSession, waitMs: 60 },
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "PASSWORD_WRITE_BUSY" });
    expect(run).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    releaseSlots(2);
    // The expired waiter left the queue: the slots are free again.
    expect(tryAcquireSlots(2)).toBe(true);
    releaseSlots(2);
  });

  it("one deadline covers the slot wait and the lock wait", async () => {
    expect(tryAcquireSlots(2)).toBe(true);
    db.locks.add(passwordWriteLockKey("u1"));
    setTimeout(() => releaseSlots(2), 150);
    const started = performance.now();
    const res = await withPasswordWriteLock(
      "/admin/set-user-password",
      post("/admin/set-user-password", { userId: "u1" }),
      async () => ok(),
      { getSession: noSession, waitMs: 250 },
    );
    const took = performance.now() - started;
    expect(res.status).toBe(503);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // 250 ms in total, not 150 ms of slot wait plus a fresh 250 ms of polling.
    expect(took).toBeLessThan(380);
    expect(took).toBeGreaterThanOrEqual(240);
  });

  it("confirms a password write only while the lock transaction is open and the flag holds", async () => {
    const { confirmPasswordWriteLocked, guardPasswordAccountUpdate } = await import(
      "./password-write-lock"
    );
    // Outside any lock: nothing to confirm, and the guard refuses the write.
    await expect(confirmPasswordWriteLocked()).resolves.toBeUndefined();
    expect(() => guardPasswordAccountUpdate({ password: "h" })).toThrow(/password-write lock/);
    // A non-password update is not a password write.
    expect(() => guardPasswordAccountUpdate({ accessToken: "t" })).not.toThrow();
    const res = await withPasswordWriteLock(
      "/admin/set-user-password",
      post("/admin/set-user-password", { userId: "u1" }),
      async () => {
        guardPasswordAccountUpdate({ password: "h" });
        await confirmPasswordWriteLocked();
        return ok();
      },
      { getSession: noSession },
    );
    expect(res.status).toBe(200);
  });

  describe("a lock transaction whose commit rejects", () => {
    /** Runs the callback like the real client, then rejects at commit once `closed`. */
    const expiringTransaction = () => {
      const state = { closed: false };
      db.$transaction.mockImplementationOnce(async (work: (tx: unknown) => Promise<unknown>) => {
        const result = await work({
          $queryRaw: async () => {
            if (state.closed) throw new Error("Transaction already closed");
            return [{ locked: true }];
          },
          session: { findFirst: db.sessionFindFirst },
        });
        if (state.closed) throw new Error("Transaction already closed");
        return result;
      });
      return state;
    };
    const target = () => post("/admin/set-user-password", { userId: "u1" });

    it("keeps the quarantine's 409 answer when the expired transaction then fails", async () => {
      const { confirmPasswordWriteLocked, guardPasswordAccountUpdate } = await import(
        "./password-write-lock"
      );
      const state = expiringTransaction();
      const res = await withPasswordWriteLock(
        "/admin/set-user-password",
        target(),
        async () => {
          guardPasswordAccountUpdate({ password: "h" });
          state.closed = true;
          // Better-Auth turns the hook's APIError into the response.
          const error = await confirmPasswordWriteLocked().catch((e: unknown) => e);
          return new Response(
            JSON.stringify({ code: (error as { body?: { code?: string } }).body?.code }),
            {
              status: 409,
            },
          );
        },
        { getSession: noSession },
      );
      expect(quarantine.mock.calls[0]?.[0]).toBe("u1");
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ code: "PASSWORD_WRITE_UNCONFIRMED" });
    });

    it("does not mask a commit failure when nothing was quarantined", async () => {
      const state = expiringTransaction();
      await expect(
        withPasswordWriteLock(
          "/admin/set-user-password",
          target(),
          async () => {
            state.closed = true;
            return ok();
          },
          { getSession: noSession },
        ),
      ).rejects.toThrow("Transaction already closed");
      expect(quarantine).not.toHaveBeenCalled();
    });

    it("does not mask a commit failure when the quarantine itself failed", async () => {
      const { confirmPasswordWriteLocked, guardPasswordAccountUpdate } = await import(
        "./password-write-lock"
      );
      quarantine.mockRejectedValueOnce(new Error("quarantine failed"));
      const state = expiringTransaction();
      await expect(
        withPasswordWriteLock(
          "/admin/set-user-password",
          target(),
          async () => {
            guardPasswordAccountUpdate({ password: "h" });
            state.closed = true;
            await confirmPasswordWriteLocked().catch(() => {});
            return new Response("error", { status: 500 });
          },
          { getSession: noSession },
        ),
      ).rejects.toThrow("Transaction already closed");
    });
  });
});

describe("password-write lock pre-acquisition reset-link snapshot", () => {
  beforeEach(() => {
    // The change's session re-check inside the lock must pass.
    db.sessionFindFirst.mockResolvedValue({ id: "s1" });
  });

  it("snapshots pre-existing reset-link IDs once when the lock is granted, before the handler runs", async () => {
    const { passwordChangePreExistingResetLinkIds } = await import("./password-write-lock");
    db.verification.findMany.mockResolvedValueOnce([{ id: "v-pre-1" }, { id: "v-pre-2" }]);
    const seen: { ids?: readonly string[]; held: boolean }[] = [];
    await withPasswordWriteLock(
      "/change-password",
      post("/change-password", {}),
      async () => {
        seen.push({
          ids: passwordChangePreExistingResetLinkIds(),
          held: passwordWriteLockHeld(),
        });
        return ok();
      },
      { getSession: async () => ({ user: { id: "u1" }, session: { id: "s1" } }) },
    );
    expect(seen).toEqual([{ ids: ["v-pre-1", "v-pre-2"], held: true }]);
    // The setup fence was released before the handler ran (and stays clear after).
    expect(db.fences.size).toBe(0);
    // Outside the request there is no snapshot at all.
    expect(passwordChangePreExistingResetLinkIds()).toBeUndefined();
  });

  it("snapshots BEFORE the awaited session recheck, so a link minted during a delayed recheck is NOT captured", async () => {
    const { passwordChangePreExistingResetLinkIds } = await import("./password-write-lock");
    const rows = [{ id: "v-before-fence" }];
    const order: string[] = [];
    db.verification.findMany.mockImplementation(async () => {
      order.push("snapshot");
      // Nothing observes the lock as held until after the snapshot fence completes.
      expect(passwordWriteLockHeld()).toBe(false);
      expect(passwordChangePreExistingResetLinkIds()).toBeUndefined();
      return rows.map((row) => ({ id: row.id }));
    });
    db.sessionFindFirst.mockImplementation(async () => {
      order.push("session-recheck-start");
      // The setup fence MUST already be released while session recheck runs,
      // the lock is still not exposed as held, and a link minted during this
      // delay (after the shared `00:owner:u1` fence) must NOT enter the snapshot.
      expect(db.fences.has("00:owner:u1")).toBe(false);
      expect(passwordWriteLockHeld()).toBe(false);
      rows.push({ id: "v-minted-during-recheck" });
      order.push("session-recheck-end");
      return { id: "s1" };
    });
    let captured: readonly string[] | undefined;
    await withPasswordWriteLock(
      "/change-password",
      post("/change-password", {}),
      async () => {
        expect(passwordWriteLockHeld()).toBe(true);
        captured = passwordChangePreExistingResetLinkIds();
        return ok();
      },
      { getSession: async () => ({ user: { id: "u1" }, session: { id: "s1" } }) },
    );
    expect(order).toEqual(["snapshot", "session-recheck-start", "session-recheck-end"]);
    expect(captured).toEqual(["v-before-fence"]);
    expect(Object.isFrozen(captured)).toBe(true);
  });

  it("linearizes at the shared 00:owner fence: captures inserts committed before the fence even after password-write is taken, and spares inserts after", async () => {
    const { passwordChangePreExistingResetLinkIds } = await import("./password-write-lock");
    const rows: Array<{ id: string }> = [];
    db.verification.findMany.mockImplementation(async () => rows.map((row) => ({ id: row.id })));
    // Simulate an in-flight forgot-password insert already holding 00:owner:u1
    // when `/change-password` acquires `password-write:u1`.
    db.fences.add("00:owner:u1");
    let captured: readonly string[] | undefined;
    const changing = withPasswordWriteLock(
      "/change-password",
      post("/change-password", {}),
      async () => {
        // Insert after the snapshot fence released: must NOT be in the snapshot.
        rows.push({ id: "v-after-fence" });
        captured = passwordChangePreExistingResetLinkIds();
        return ok();
      },
      { getSession: async () => ({ user: { id: "u1" }, session: { id: "s1" } }) },
    );
    // Let the change acquire password-write:u1 and block waiting on 00:owner:u1.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(db.locks.has(passwordWriteLockKey("u1"))).toBe(true);
    expect(passwordWriteLockHeld()).toBe(false);
    rows.push({ id: "v-before-fence-commit" });
    db.fences.delete("00:owner:u1");
    for (const wake of db.fenceWaiters.splice(0)) wake();
    await changing;
    expect(captured).toEqual(["v-before-fence-commit"]);
  });

  it("retains preExistingResetLinkIds after the lock lapsed, so a retrying write keeps its exact snapshot", async () => {
    const { passwordChangePreExistingResetLinkIds, passwordWriteLockHeld } = await import(
      "./password-write-lock"
    );
    db.verification.findMany.mockResolvedValueOnce([{ id: "v-stale" }]);
    // The lapse timer (25 s hold) must actually fire while the handler runs.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      const seen: { ids?: readonly string[]; held: boolean }[] = [];
      await withPasswordWriteLock(
        "/change-password",
        post("/change-password", {}),
        async () => {
          // The real path: a write still running after its hold expired.
          vi.advanceTimersByTime(30_000);
          seen.push({
            ids: passwordChangePreExistingResetLinkIds(),
            held: passwordWriteLockHeld(),
          });
          return ok();
        },
        { getSession: async () => ({ user: { id: "u1" }, session: { id: "s1" } }) },
      );
      // The held flag lapsed; the snapshot did not.
      expect(seen).toEqual([{ ids: ["v-stale"], held: false }]);
      // And once the request is over, there is no snapshot at all.
      expect(passwordChangePreExistingResetLinkIds()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes the snapshot to the change context with and without revokeOtherSessions", async () => {
    const { passwordChangeWriteContext, markChangePasswordRevokeOtherSessions } = await import(
      "./password-write-lock"
    );
    db.verification.findMany
      .mockResolvedValueOnce([{ id: "v-1" }])
      .mockResolvedValueOnce([{ id: "v-2" }]);
    const seen: unknown[] = [];
    await withPasswordWriteLock(
      "/change-password",
      post("/change-password", { revokeOtherSessions: true }),
      async () => {
        markChangePasswordRevokeOtherSessions();
        seen.push(passwordChangeWriteContext());
        return ok();
      },
      { getSession: async () => ({ user: { id: "u1" }, session: { id: "s1" } }) },
    );
    expect(seen[0]).toEqual({
      userId: "u1",
      sessionId: "s1",
      revokeOtherSessions: true,
      preExistingResetLinkIds: ["v-1"],
    });
    // Same shape without the sign-out mark (the plain change still revokes its links).
    await withPasswordWriteLock(
      "/change-password",
      post("/change-password", {}),
      async () => {
        seen.push(passwordChangeWriteContext());
        return ok();
      },
      { getSession: async () => ({ user: { id: "u1" }, session: { id: "s1" } }) },
    );
    expect(seen[1]).toEqual({
      userId: "u1",
      sessionId: "s1",
      revokeOtherSessions: false,
      preExistingResetLinkIds: ["v-2"],
    });
    // Not a change: no context (a reset must never delete links this way).
    await withPasswordWriteLock(
      "/reset-password",
      post("/reset-password", { token: "tk" }),
      async () => {
        seen.push(passwordChangeWriteContext());
        return ok();
      },
      { getSession: noSession },
    );
    expect(seen[2]).toBeNull();
    expect(passwordChangeWriteContext()).toBeNull();
  });
});
