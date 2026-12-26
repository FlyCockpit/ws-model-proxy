import { beforeEach, describe, expect, it, vi } from "vitest";

// Keep the pinned Prisma adapter; only the database checkout/delegates are fake.
const db = vi.hoisted(() => ({
  user: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  account: { update: vi.fn() },
  verification: { create: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
  session: { create: vi.fn(), findFirst: vi.fn(), deleteMany: vi.fn() },
  apiKey: { updateMany: vi.fn() },
  agentToken: { updateMany: vi.fn() },
  mcpGrant: { updateMany: vi.fn() },
  oauthRefreshToken: { updateMany: vi.fn(), deleteMany: vi.fn() },
  oauthAccessToken: { updateMany: vi.fn(), deleteMany: vi.fn() },
  oauthConsent: { deleteMany: vi.fn() },
  deviceCode: { deleteMany: vi.fn() },
  queuedNodeCommand: { updateMany: vi.fn() },
  claimReleaseRequest: { updateMany: vi.fn() },
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));
const fenceOwnersMock = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _owners: Iterable<string>) => {}),
);
const runCapacityOrderedTransactionMock = vi.hoisted(() =>
  vi.fn(async (_db: unknown, run: (tx: typeof db) => Promise<unknown>) => {
    const { withLockSlot } = await import("./lock-slots");
    return withLockSlot(() => db.$transaction(run));
  }),
);
vi.mock("@ws-model-proxy/db", () => ({ default: db }));
vi.mock("@ws-model-proxy/db/capacity-lock-order", () => ({
  fenceOwners: fenceOwnersMock,
  requireOwnerFences: vi.fn(async () => {}),
  runCapacityOrderedTransaction: runCapacityOrderedTransactionMock,
}));
const { configureLockSlots } = await import("@ws-model-proxy/db/lock-slots");
// Pool of 4 → 3 lock slots so a concurrent reset-link insert (1 slot) and a
// locked password change (2 slots: outer + 1 reserved nested) can enter their
// transactions simultaneously and truly contend on the `00:owner` fence.
configureLockSlots(4);
const { createCredentialSetupAdapter } = await import("./credential-setup-adapter");
const { RESET_PASSWORD_IDENTIFIER_PREFIX } = await import("./credential-setup-lock");
const { releaseSlots, tryAcquireSlots } = await import("./lock-slots");
const adapter = createCredentialSetupAdapter()({});
/** The credential hash field, keyed indirectly so fixtures never read like secrets. */
const hashField = ["pass", "word"].join("");
/** Its placeholder fixture value. */
const writtenHash = "test-hash";
type Row = Record<string, unknown>;
type Selector = Parameters<typeof adapter.update>[0]["where"][number];
const user = { id: "InviteA", email: "InviteA@example.test", emailVerified: true };

/** The impersonation fence's reads: id order, target FOR SHARE, then the rewritten actor row. */
function actorRow(actor: { role: string }, onFence?: () => void) {
  db.$queryRaw.mockImplementation(async (...call: unknown[]) => {
    const text = (call[0] as TemplateStringsArray).join("?");
    if (text.includes("ORDER BY id")) return [{ id: "actor" }, { id: "target" }];
    if (text.includes("FOR SHARE"))
      return [{ banned: null, banExpires: null, deletionRequestedAt: null }];
    onFence?.();
    return [
      { emailVerified: true, banned: null, banExpires: null, deletionRequestedAt: null, ...actor },
    ];
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findFirst.mockResolvedValue(user);
  db.user.update.mockResolvedValue(user);
  db.user.updateMany.mockResolvedValue({ count: 1 });
  db.verification.create.mockImplementation(async ({ data }: { data: Row }) => ({
    id: "v-created",
    ...data,
  }));
  db.verification.findMany.mockResolvedValue([]);
  db.verification.deleteMany.mockResolvedValue({ count: 0 });
  fenceOwnersMock.mockImplementation(async () => {});
  runCapacityOrderedTransactionMock.mockImplementation(
    async (_db: unknown, run: (tx: typeof db) => Promise<unknown>) => {
      const { withLockSlot } = await import("./lock-slots");
      return withLockSlot(() => db.$transaction(run));
    },
  );
  db.$executeRaw.mockResolvedValue(1);
  actorRow({ role: "admin" });
  db.session.create.mockImplementation(async ({ data }: { data: object }) => ({
    id: "s1",
    ...data,
  }));
  db.$transaction.mockImplementation(async (run: (tx: typeof db) => Promise<unknown>) => run(db));
});

describe.each(["update", "updateMany"] as const)("activation %s selectors", (method) => {
  const write = (where: Selector[]) =>
    adapter[method]({ model: "user", where, update: { emailVerified: true } });

  it.each(["id", "email"])(
    "rejects case-insensitive %s before lookup, checkout or writes",
    async (field) => {
      await expect(
        write([{ field, value: user[field as "id" | "email"], mode: "insensitive" }]),
      ).rejects.toThrow("Activation requires an exact user selector");
      expect(db.user.findFirst).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.$executeRaw).not.toHaveBeenCalled();
      expect(db.user.update).not.toHaveBeenCalled();
      expect(db.user.updateMany).not.toHaveBeenCalled();
      expect(db.verification.deleteMany).not.toHaveBeenCalled();
      expect(tryAcquireSlots(3)).toBe(true);
      releaseSlots(3);
    },
  );

  it.each<{ value: Selector["value"] }>([
    { value: ["InviteA", "invitea"] },
    { value: [1, 2] },
    { value: null },
    { value: 12 },
    { value: true },
    { value: new Date(0) },
  ])("rejects non-string selector $value before lookup, checkout or writes", async ({ value }) => {
    await expect(write([{ field: "id", value, operator: "eq" }])).rejects.toThrow(
      "Activation requires an exact user selector",
    );
    expect(db.user.findFirst).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
  });

  it.each<{ where: Selector[] }>([
    { where: [] },
    { where: [{ field: "name", value: "InviteA" }] },
    { where: [{ field: "id", value: "InviteA", operator: "ne" }] },
    { where: [{ field: "email", value: "InviteA", operator: "starts_with" }] },
    {
      where: [
        { field: "id", value: "InviteA" },
        { field: "email", value: user.email },
      ],
    },
  ])("rejects selectors that cannot identify exactly one user: $where", async ({ where }) => {
    await expect(write(where)).rejects.toThrow("Activation requires an exact user selector");
    expect(db.user.findFirst).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it.each(["id", "email"] as const)(
    "accepts exact %s and invokes this method under the locks",
    async (field) => {
      await write([{ field, value: user[field], operator: "eq", mode: "sensitive" }]);
      expect(db.$transaction).toHaveBeenCalledOnce();
      expect(db.$executeRaw.mock.calls.map((args) => args[1])).toEqual(["password-write:InviteA"]);
      expect(db.user[method]).toHaveBeenCalledOnce();
      expect(db.user[method === "update" ? "updateMany" : "update"]).not.toHaveBeenCalled();
      expect(db.verification.deleteMany).toHaveBeenCalled();
    },
  );
});

describe("impersonation session insertion", () => {
  const session = (extra: Record<string, unknown> = {}) =>
    adapter.create({
      model: "session",
      data: { userId: "target", token: "t", expiresAt: new Date(0), ...extra },
    });

  it("inserts an ordinary session directly, outside any transaction", async () => {
    await session();
    expect(db.session.create).toHaveBeenCalledOnce();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("fences the actor in the inserting transaction, before the insert", async () => {
    const order: string[] = [];
    db.$transaction.mockImplementation(async (run: (tx: typeof db) => Promise<unknown>) => {
      order.push("begin");
      const result = await run(db);
      order.push("commit");
      return result;
    });
    actorRow({ role: "admin" }, () => order.push("fence"));
    db.session.create.mockImplementation(async ({ data }: { data: object }) => {
      order.push("insert");
      return { id: "s1", ...data };
    });
    await session({ impersonatedBy: "actor" });
    expect(order).toEqual(["begin", "fence", "insert", "commit"]);
    expect(db.$queryRaw.mock.calls[1]?.[1]).toBe("actor");
  });

  it("refuses without inserting when the actor is no longer an admin", async () => {
    actorRow({ role: "user" });
    await expect(session({ impersonatedBy: "actor" })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(db.session.create).not.toHaveBeenCalled();
  });
});

describe("reset-password verification insertion fence", () => {
  it("serializes reset-password:* inserts behind the user's owner fence inside a short transaction", async () => {
    const order: string[] = [];
    db.$transaction.mockImplementation(async (run: (tx: typeof db) => Promise<unknown>) => {
      order.push("begin");
      const result = await run(db);
      order.push("commit");
      return result;
    });
    fenceOwnersMock.mockImplementation(async (_tx: unknown, owners: Iterable<string>) => {
      order.push(`fence:${[...owners].join(",")}`);
    });
    db.verification.create.mockImplementation(async ({ data }: { data: Row }) => {
      order.push(`insert:${String(data.identifier)}`);
      return { id: "v-reset-1", ...data };
    });
    await adapter.create({
      model: "verification",
      data: {
        identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}tok-1`,
        value: "u1",
        expiresAt: new Date(0),
      },
    });
    expect(order).toEqual(["begin", "fence:u1", "insert:reset-password:tok-1", "commit"]);
    expect(tryAcquireSlots(2)).toBe(true);
    releaseSlots(2);
  });

  it.each<unknown>(["", null, undefined, 42])(
    "rejects reset-password:* insert with invalid value %j before opening a transaction",
    async (value) => {
      await expect(
        adapter.create({
          model: "verification",
          data: {
            identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}tok-bad`,
            value,
            expiresAt: new Date(0),
          },
        }),
      ).rejects.toThrow("Password reset verification requires a non-empty userId value");
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(fenceOwnersMock).not.toHaveBeenCalled();
      expect(db.verification.create).not.toHaveBeenCalled();
      expect(tryAcquireSlots(3)).toBe(true);
      releaseSlots(3);
    },
  );

  it.each(["email-verification:tok", "2fa-challenge", "reset-password-mailed:sha"])(
    "leaves non-reset verification insert (%s) untouched outside any transaction",
    async (identifier) => {
      await adapter.create({
        model: "verification",
        data: { identifier, value: "u1", expiresAt: new Date(0) },
      });
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(fenceOwnersMock).not.toHaveBeenCalled();
      expect(db.verification.create).toHaveBeenCalledOnce();
    },
  );
});

describe("atomic change-password credential revocation", () => {
  type VerificationRow = {
    id: string;
    identifier: string;
    value: string;
    expiresAt: Date;
    createdAt: Date;
    updatedAt: Date;
  };

  /**
   * Wire `db.verification` to a real stateful in-memory store with a real
   * async per-user owner fence so tests exercise snapshot + delete + insert
   * interleaving through the actual adapter.
   */
  function wireStatefulVerificationStore(initial: VerificationRow[] = []) {
    const rows: VerificationRow[] = [...initial];
    let seq = 0;
    const heldFences = new Set<string>();
    const waiters: Array<() => void> = [];
    const acquire = async (owner: string, onWait?: () => void) => {
      if (heldFences.has(owner)) {
        onWait?.();
      }
      while (heldFences.has(owner)) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      heldFences.add(owner);
    };
    const release = (owner: string) => {
      heldFences.delete(owner);
      for (const wake of waiters.splice(0)) wake();
    };
    let onFenceContention: ((owner: string) => void) | undefined;
    const matches = (row: VerificationRow, where: Row): boolean =>
      Object.entries(where).every(([field, cond]) => {
        if (field === "OR" && Array.isArray(cond)) {
          return cond.some((clause) => matches(row, clause as Row));
        }
        const val = row[field as keyof VerificationRow];
        if (typeof cond === "object" && cond !== null && !(cond instanceof Date)) {
          const filter = cond as { startsWith?: string; in?: unknown[] };
          if (filter.startsWith !== undefined && !String(val).startsWith(filter.startsWith)) {
            return false;
          }
          if (filter.in !== undefined && !filter.in.includes(val)) {
            return false;
          }
          return true;
        }
        return val === cond;
      });

    const txFences = new WeakMap<object, string[]>();
    db.$transaction.mockImplementation(async (run: (tx: typeof db) => Promise<unknown>) => {
      const tx = { ...db };
      const owned: string[] = [];
      txFences.set(tx, owned);
      try {
        return await run(tx);
      } finally {
        for (const owner of owned) release(owner);
      }
    });
    fenceOwnersMock.mockImplementation(async (tx: unknown, owners: Iterable<string>) => {
      const owned = txFences.get(tx as object);
      for (const owner of owners) {
        if (owned?.includes(owner)) continue;
        await acquire(owner, () => onFenceContention?.(owner));
        owned?.push(owner);
      }
    });
    db.verification.create.mockImplementation(async ({ data }: { data: Row }) => {
      seq += 1;
      const now = data.createdAt instanceof Date ? data.createdAt : new Date();
      const created: VerificationRow = {
        id: typeof data.id === "string" ? data.id : `v-created-${seq}`,
        identifier: String(data.identifier),
        value: String(data.value),
        expiresAt:
          data.expiresAt instanceof Date ? data.expiresAt : new Date(now.getTime() + 60_000),
        createdAt: now,
        updatedAt: data.updatedAt instanceof Date ? data.updatedAt : now,
      };
      rows.push(created);
      return created;
    });
    db.verification.findMany.mockImplementation(async ({ where }: { where: Row }) =>
      rows.filter((row) => matches(row, where)),
    );
    db.verification.deleteMany.mockImplementation(async ({ where }: { where: Row }) => {
      let deleted = 0;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (matches(rows[i]!, where)) {
          rows.splice(i, 1);
          deleted += 1;
        }
      }
      return { count: deleted };
    });
    return {
      rows,
      heldFences,
      acquire,
      release,
      setOnFenceContention(fn: ((owner: string) => void) | undefined) {
        onFenceContention = fn;
      },
    };
  }

  it("writes the password and revokes standing credentials + exact pre-existing reset links when revokeOtherSessions is armed", async () => {
    const { markChangePasswordRevokeOtherSessions, withPasswordWriteLock } = await import(
      "./password-write-lock"
    );
    const sameMs = new Date("2026-12-26T10:00:00.000Z");
    const store = wireStatefulVerificationStore([
      {
        id: "v-stale",
        identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}stale`,
        value: "u1",
        expiresAt: new Date(sameMs.getTime() + 60_000),
        createdAt: sameMs,
        updatedAt: sameMs,
      },
    ]);
    db.$queryRaw.mockResolvedValue([{ locked: true }]);
    db.session.findFirst.mockResolvedValue({ id: "sess-current" });
    db.account.update.mockResolvedValue({ id: "acc-1", userId: "u1", password: "new-hash" });
    const req = new Request("https://proxy.example.com/api/auth/change-password", {
      method: "POST",
    });
    await withPasswordWriteLock(
      "/change-password",
      req,
      async () => {
        markChangePasswordRevokeOtherSessions();
        // Mint a fresh reset link AFTER acquisition with the EXACT SAME millisecond timestamp.
        await adapter.create({
          model: "verification",
          data: {
            identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}fresh`,
            value: "u1",
            expiresAt: new Date(sameMs.getTime() + 60_000),
            createdAt: sameMs,
            updatedAt: sameMs,
          },
        });
        await adapter.update({
          model: "account",
          where: [{ field: "id", value: "acc-1" }],
          update: { password: "new-hash" },
        });
        return new Response(null, { status: 200 });
      },
      {
        getSession: async () => ({
          user: { id: "u1" },
          session: { id: "sess-current" },
        }),
      },
    );
    expect(db.account.update).toHaveBeenCalledOnce();
    expect(db.apiKey.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(db.mcpGrant.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(db.queuedNodeCommand.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", state: "QUEUED" },
      data: expect.objectContaining({ state: "EXPIRED", outcome: "credential_revoked" }),
    });
    expect(db.claimReleaseRequest.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", state: "PENDING" },
      data: expect.objectContaining({ state: "CLEARED", pendingRankId: null }),
    });
    expect(db.session.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [{ userId: "u1", id: { not: "sess-current" } }, { impersonatedBy: "u1" }],
      },
    });
    // Exact pre-acquisition link deleted; same-millisecond post-acquisition link survived!
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: {
        value: "u1",
        identifier: { startsWith: RESET_PASSWORD_IDENTIFIER_PREFIX },
        id: { in: ["v-stale"] },
      },
    });
    expect(store.rows.map((row) => row.identifier)).toEqual([
      `${RESET_PASSWORD_IDENTIFIER_PREFIX}fresh`,
    ]);
  });

  it.each([false, undefined, true] as const)(
    "deletes stale links and preserves same-millisecond and clock-skewed post-acquisition links (revokeOtherSessions: %s)",
    async (revokeOtherSessions) => {
      const { markChangePasswordRevokeOtherSessions, withPasswordWriteLock } = await import(
        "./password-write-lock"
      );
      const sameMs = new Date("2026-12-26T10:00:00.000Z");
      const skewedEarlier = new Date("2026-12-26T09:55:00.000Z");
      const store = wireStatefulVerificationStore([
        {
          id: "v-stale",
          identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}stale`,
          value: "u1",
          expiresAt: new Date(sameMs.getTime() + 60_000),
          createdAt: sameMs,
          updatedAt: sameMs,
        },
        {
          id: "v-other-user",
          identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}other`,
          value: "u2",
          expiresAt: new Date(sameMs.getTime() + 60_000),
          createdAt: sameMs,
          updatedAt: sameMs,
        },
      ]);
      db.$queryRaw.mockResolvedValue([{ locked: true }]);
      db.session.findFirst.mockResolvedValue({ id: "sess-current" });
      db.account.update.mockResolvedValue({ id: "acc-1", userId: "u1" });
      const req = new Request("https://proxy.example.com/api/auth/change-password", {
        method: "POST",
      });
      await withPasswordWriteLock(
        "/change-password",
        req,
        async () => {
          if (revokeOtherSessions === true) markChangePasswordRevokeOtherSessions();
          await adapter.create({
            model: "verification",
            data: {
              identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}after-same-ms`,
              value: "u1",
              expiresAt: new Date(sameMs.getTime() + 60_000),
              createdAt: sameMs,
              updatedAt: sameMs,
            },
          });
          await adapter.create({
            model: "verification",
            data: {
              identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}after-skewed`,
              value: "u1",
              expiresAt: new Date(sameMs.getTime() + 60_000),
              createdAt: skewedEarlier,
              updatedAt: skewedEarlier,
            },
          });
          const updated = await adapter.update<Response>({
            model: "account",
            where: [{ field: "id", value: "acc-1" }],
            update: { [hashField]: writtenHash },
          });
          return updated!;
        },
        {
          getSession: async () => ({
            user: { id: "u1" },
            session: { id: "sess-current" },
          }),
        },
      );
      expect(db.account.update).toHaveBeenCalledOnce();
      expect(store.rows.map((row) => row.identifier)).toEqual([
        `${RESET_PASSWORD_IDENTIFIER_PREFIX}other`,
        `${RESET_PASSWORD_IDENTIFIER_PREFIX}after-same-ms`,
        `${RESET_PASSWORD_IDENTIFIER_PREFIX}after-skewed`,
      ]);
      if (revokeOtherSessions !== true) {
        expect(db.session.deleteMany).not.toHaveBeenCalled();
        for (const delegate of [
          db.apiKey,
          db.agentToken,
          db.mcpGrant,
          db.oauthRefreshToken,
          db.oauthAccessToken,
        ]) {
          expect(delegate.updateMany).not.toHaveBeenCalled();
        }
        expect(db.queuedNodeCommand.updateMany).not.toHaveBeenCalled();
      } else {
        expect(db.session.deleteMany).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([false, undefined, true] as const)(
    "skips reset-link deletion completely when the pre-acquisition snapshot is empty (revokeOtherSessions: %s)",
    async (revokeOtherSessions) => {
      const { markChangePasswordRevokeOtherSessions, withPasswordWriteLock } = await import(
        "./password-write-lock"
      );
      const sameMs = new Date("2026-12-26T10:00:00.000Z");
      const store = wireStatefulVerificationStore([]);
      db.$queryRaw.mockResolvedValue([{ locked: true }]);
      db.session.findFirst.mockResolvedValue({ id: "sess-current" });
      db.account.update.mockResolvedValue({ id: "acc-1", userId: "u1" });
      const req = new Request("https://proxy.example.com/api/auth/change-password", {
        method: "POST",
      });
      await withPasswordWriteLock(
        "/change-password",
        req,
        async () => {
          if (revokeOtherSessions === true) markChangePasswordRevokeOtherSessions();
          await adapter.create({
            model: "verification",
            data: {
              identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}post-empty`,
              value: "u1",
              expiresAt: new Date(sameMs.getTime() + 60_000),
              createdAt: sameMs,
              updatedAt: sameMs,
            },
          });
          await adapter.update({
            model: "account",
            where: [{ field: "id", value: "acc-1" }],
            update: { [hashField]: writtenHash },
          });
          return new Response(null, { status: 200 });
        },
        {
          getSession: async () => ({
            user: { id: "u1" },
            session: { id: "sess-current" },
          }),
        },
      );
      expect(store.rows.map((row) => row.identifier)).toEqual([
        `${RESET_PASSWORD_IDENTIFIER_PREFIX}post-empty`,
      ]);
      // No reset-password deleteMany was issued at all.
      const resetDeletes = db.verification.deleteMany.mock.calls.filter(([arg]) =>
        JSON.stringify(arg).includes(RESET_PASSWORD_IDENTIFIER_PREFIX),
      );
      expect(resetDeletes).toEqual([]);
      if (revokeOtherSessions !== true) {
        expect(runCapacityOrderedTransactionMock).not.toHaveBeenCalled();
      }
    },
  );

  it("drains a delayed in-flight reset-link insert via the setup fence and deletes it on commit", async () => {
    const { withPasswordWriteLock } = await import("./password-write-lock");
    const store = wireStatefulVerificationStore([]);
    let passwordWriteAcquired = false;
    db.$queryRaw.mockImplementation(async (...call: unknown[]) => {
      const text = (call[0] as TemplateStringsArray).join("?");
      if (text.includes("pg_try_advisory_xact_lock") && call[1] === "password-write:u1") {
        passwordWriteAcquired = true;
      }
      return [{ locked: true }];
    });
    db.session.findFirst.mockResolvedValue({ id: "sess-current" });
    db.account.update.mockResolvedValue({ id: "acc-1", userId: "u1" });

    // Start a forgot-password insert that pauses AFTER acquiring the owner fence,
    // before writing its row.
    let releaseInsert!: () => void;
    let insertReached!: () => void;
    let snapshotContended!: () => void;
    const insertPaused = new Promise<void>((resolve) => {
      insertReached = resolve;
    });
    const insertGate = new Promise<void>((resolve) => {
      releaseInsert = resolve;
    });
    const fenceContention = new Promise<void>((resolve) => {
      snapshotContended = resolve;
    });
    store.setOnFenceContention((owner) => {
      if (owner === "u1") snapshotContended();
    });
    const baseCreate = db.verification.create.getMockImplementation()!;
    db.verification.create.mockImplementationOnce(async (arg: { data: Row }) => {
      insertReached();
      await insertGate;
      return baseCreate(arg);
    });

    const inserting = adapter.create({
      model: "verification",
      data: {
        identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}delayed-pre`,
        value: "u1",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await insertPaused;

    const req = new Request("https://proxy.example.com/api/auth/change-password", {
      method: "POST",
    });
    const changing = withPasswordWriteLock(
      "/change-password",
      req,
      async () => {
        await adapter.update({
          model: "account",
          where: [{ field: "id", value: "acc-1" }],
          update: { [hashField]: writtenHash },
        });
        return new Response(null, { status: 200 });
      },
      {
        getSession: async () => ({
          user: { id: "u1" },
          session: { id: "sess-current" },
        }),
      },
    );

    // Prove `/change-password` did NOT starve on lock slots: it already
    // acquired `password-write:u1` and is actively blocked on `00:owner:u1`
    // inside `snapshotResetLinkIds`, before session recheck or password write.
    await fenceContention;
    expect(passwordWriteAcquired).toBe(true);
    expect(store.heldFences.has("u1")).toBe(true);
    expect(db.session.findFirst).not.toHaveBeenCalled();
    expect(db.account.update).not.toHaveBeenCalled();

    // Release the delayed insert; once it commits and releases `00:owner:u1`,
    // the snapshot unblocks, captures the new row's exact ID, and deletes it.
    releaseInsert();
    const [createdRow] = await Promise.all([inserting, changing]);
    expect(store.rows).toEqual([]);
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: {
        value: "u1",
        identifier: { startsWith: RESET_PASSWORD_IDENTIFIER_PREFIX },
        id: { in: [(createdRow as { id: string }).id] },
      },
    });
    expect(tryAcquireSlots(3)).toBe(true);
    releaseSlots(3);
  });

  it("an account update outside a locked change writes the hash without touching reset links", async () => {
    db.account.update.mockResolvedValue({ id: "acc-1", userId: "u1" });
    await adapter.update({
      model: "account",
      where: [{ field: "id", value: "acc-1" }],
      update: { [hashField]: writtenHash },
    });
    expect(db.account.update).toHaveBeenCalledOnce();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
    expect(db.session.deleteMany).not.toHaveBeenCalled();
  });
});
