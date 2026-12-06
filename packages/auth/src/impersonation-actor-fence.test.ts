import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
}));
vi.mock("@ws-model-proxy/db", () => ({ default: db }));
const { fenceImpersonationInsert, refuseImpersonationByInactiveAdmin } = await import(
  "./impersonation-actor-fence"
);

const liveAdmin = {
  role: "admin",
  emailVerified: true,
  banned: null,
  banExpires: null,
  deletionRequestedAt: null,
};
const liveSubject = {
  banned: null,
  banExpires: null,
  deletionRequestedAt: null,
};
const sql = (call: unknown[]) => (call[0] as TemplateStringsArray).join("?");
const refusedActors = [
  { ...liveAdmin, role: "user" },
  { ...liveAdmin, role: "superadmin" },
  { ...liveAdmin, emailVerified: false },
  { ...liveAdmin, banned: true },
  { ...liveAdmin, banned: true, banExpires: new Date(Date.now() + 60_000) },
  { ...liveAdmin, deletionRequestedAt: new Date() },
];
const refusedSubjects = [
  { ...liveSubject, banned: true },
  { ...liveSubject, banned: true, banExpires: new Date(Date.now() + 60_000) },
  { ...liveSubject, deletionRequestedAt: new Date() },
];

/** `$queryRaw`: id-order read answers `order`, FOR SHARE read answers `subject`, actor rewrite answers `actor`. */
function answer(
  order: string[],
  actor: unknown[] = [liveAdmin],
  subject: unknown[] = [liveSubject],
) {
  db.$queryRaw.mockImplementation(async (...call: unknown[]) => {
    const text = sql(call);
    if (text.includes("ORDER BY id")) return order.map((id) => ({ id }));
    if (text.includes("FOR SHARE")) return subject;
    return actor;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findUnique.mockResolvedValue(liveAdmin);
  db.$executeRaw.mockResolvedValue(1);
  answer(["t", "a"]);
});

describe("fenceImpersonationInsert", () => {
  it.each([
    { order: ["Target", "actor"], steps: ["order", "share", "write"] },
    { order: ["actor", "Target"], steps: ["order", "write", "share"] },
  ])("locks both user rows in the database's id order $order", async ({ order, steps }) => {
    const session = { userId: "Target", impersonatedBy: "actor" };
    const seen: string[] = [];
    db.$queryRaw.mockImplementation(async (...call: unknown[]) => {
      const text = sql(call);
      if (text.includes("ORDER BY id")) {
        expect(call.slice(1)).toEqual([session.userId, session.impersonatedBy]);
        seen.push("order");
        return order.map((id) => ({ id }));
      }
      if (text.includes("FOR SHARE")) {
        expect(text).toContain(
          'SELECT banned, "banExpires", "deletionRequestedAt" FROM "user" WHERE id = ? FOR SHARE',
        );
        expect(call[1]).toBe(session.userId);
        seen.push("share");
        return [liveSubject];
      }
      expect(text).toContain('UPDATE "user" SET role = role WHERE id = ?');
      expect(text).toContain('RETURNING role, "emailVerified", banned, "banExpires"');
      expect(call[1]).toBe(session.impersonatedBy);
      seen.push("write");
      return [liveAdmin];
    });
    await fenceImpersonationInsert(db, session);
    expect(seen).toEqual(steps);
  });

  it("accepts a multi-role admin and an expired ban", async () => {
    answer(
      ["t", "a"],
      [{ ...liveAdmin, role: "user, Admin", banned: true, banExpires: new Date(0) }],
    );
    await expect(
      fenceImpersonationInsert(db, { userId: "t", impersonatedBy: "a" }),
    ).resolves.toBeUndefined();
  });

  it("refuses a deleted actor before taking any lock", async () => {
    answer(["t"]);
    await expect(
      fenceImpersonationInsert(db, { userId: "t", impersonatedBy: "a" }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "IMPERSONATOR_NOT_ADMIN" } });
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(db.$queryRaw).toHaveBeenCalledOnce();
  });

  it.each([...refusedActors.map((actor) => [actor]), []])(
    "refuses an actor that is no longer a live verified admin: %j",
    async (...rows) => {
      answer(["t", "a"], rows);
      await expect(
        fenceImpersonationInsert(db, { userId: "t", impersonatedBy: "a" }),
      ).rejects.toMatchObject({ statusCode: 403, body: { code: "IMPERSONATOR_NOT_ADMIN" } });
    },
  );

  it.each([...refusedSubjects.map((subject) => [subject]), []])(
    "refuses an actively banned or deleting impersonation subject: %j",
    async (...rows) => {
      answer(["t", "a"], [liveAdmin], rows);
      await expect(
        fenceImpersonationInsert(db, { userId: "t", impersonatedBy: "a" }),
      ).rejects.toMatchObject({ statusCode: 403, body: { code: "IMPERSONATION_SUBJECT_BLOCKED" } });
    },
  );
});

describe("refuseImpersonationByInactiveAdmin", () => {
  it("ignores sessions that impersonate nobody", async () => {
    await refuseImpersonationByInactiveAdmin({ userId: "u", impersonatedBy: null });
    await refuseImpersonationByInactiveAdmin({ userId: "u" });
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });

  it("passes a live verified admin impersonating an active subject", async () => {
    db.user.findUnique.mockResolvedValueOnce(liveAdmin).mockResolvedValueOnce(liveSubject);
    await refuseImpersonationByInactiveAdmin({ userId: "u", impersonatedBy: "a" });
    expect(db.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "a" } }),
    );
    expect(db.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "u" } }),
    );
  });

  it.each([...refusedActors, null])("refuses inactive actor %j with 403", async (actor) => {
    db.user.findUnique.mockResolvedValueOnce(actor);
    await expect(
      refuseImpersonationByInactiveAdmin({ userId: "u", impersonatedBy: "a" }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "IMPERSONATOR_NOT_ADMIN" } });
  });

  it.each([...refusedSubjects, null])("refuses blocked subject %j with 403", async (subject) => {
    db.user.findUnique.mockResolvedValueOnce(liveAdmin).mockResolvedValueOnce(subject);
    await expect(
      refuseImpersonationByInactiveAdmin({ userId: "u", impersonatedBy: "a" }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "IMPERSONATION_SUBJECT_BLOCKED" } });
  });
});
