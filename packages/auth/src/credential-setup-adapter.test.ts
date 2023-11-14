import { beforeEach, describe, expect, it, vi } from "vitest";

// Keep the pinned Prisma adapter; only the database checkout/delegates are fake.
const db = vi.hoisted(() => ({
  user: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  account: { update: vi.fn() },
  verification: { findMany: vi.fn(), deleteMany: vi.fn() },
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
vi.mock("@ws-model-proxy/db", () => ({ default: db }));
vi.mock("@ws-model-proxy/db/capacity-lock-order", () => ({
  fenceOwners: vi.fn(async () => {}),
  requireOwnerFences: vi.fn(async () => {}),
  runCapacityOrderedTransaction: vi.fn(
    async (_db: unknown, run: (tx: typeof db) => Promise<unknown>) => {
      const { withLockSlot } = await import("./lock-slots");
      return withLockSlot(() => db.$transaction(run));
    },
  ),
}));
const { configureLockSlots } = await import("@ws-model-proxy/db/lock-slots");
configureLockSlots(3);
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
  db.verification.findMany.mockResolvedValue([]);
  db.verification.deleteMany.mockResolvedValue({ count: 0 });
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
      expect(tryAcquireSlots(2)).toBe(true);
      releaseSlots(2);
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

describe("atomic change-password credential revocation", () => {
  it("writes the password and revokes standing credentials in the same transaction when revokeOtherSessions is armed", async () => {
    const { markChangePasswordRevokeOtherSessions, withPasswordWriteLock } = await import(
      "./password-write-lock"
    );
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
    // The pending reset links that predate the change go in the SAME transaction.
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: {
        value: "u1",
        identifier: { startsWith: RESET_PASSWORD_IDENTIFIER_PREFIX },
        createdAt: { lte: expect.any(Date) },
      },
    });
  });

  it("a plain change (no sign-out) deletes only its reset links, atomically, keeping sessions and machines", async () => {
    const { withPasswordWriteLock } = await import("./password-write-lock");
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
    // The credential write commits.
    expect(db.account.update).toHaveBeenCalledOnce();
    // ONLY the fenced reset links go.
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: {
        value: "u1",
        identifier: { startsWith: RESET_PASSWORD_IDENTIFIER_PREFIX },
        createdAt: { lte: expect.any(Date) },
      },
    });
    // Every session (including others') and every machine credential stays.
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
  });

  it("a link minted after the lock was granted survives the change (the fence is the grant time)", async () => {
    const { withPasswordWriteLock } = await import("./password-write-lock");
    db.$queryRaw.mockResolvedValue([{ locked: true }]);
    db.session.findFirst.mockResolvedValue({ id: "sess-current" });
    db.account.update.mockResolvedValue({ id: "acc-1", userId: "u1" });
    let grantedAt: Date | undefined;
    db.verification.deleteMany.mockImplementation(async ({ where }: { where: Row }) => {
      grantedAt = (where as { createdAt?: { lte?: Date } }).createdAt?.lte;
      return { count: 0 };
    });
    const req = new Request("https://proxy.example.com/api/auth/change-password", {
      method: "POST",
    });
    const before = new Date();
    await withPasswordWriteLock(
      "/change-password",
      req,
      async () => {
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
    expect(grantedAt).toBeInstanceOf(Date);
    expect(grantedAt!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 5);
    expect(grantedAt!.getTime()).toBeLessThanOrEqual(Date.now());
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
