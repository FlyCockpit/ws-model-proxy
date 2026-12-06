import { betterAuth } from "better-auth";
import { admin } from "better-auth/plugins";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAdminInviteLocale, runWithAdminInviteLocale } from "./admin-invite-locale";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({ db: {} as Record<string, Row[]> }));
const revokeUserCredentials = vi.hoisted(() => vi.fn(async (_userId: string) => {}));
vi.mock("./credential-revocation", async (original) => ({
  ...(await original<typeof import("./credential-revocation")>()),
  revokeUserCredentials,
}));
vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    NODE_ENV: "test",
    WMP_MCP_ENABLED: false,
    BETTER_AUTH_URL: "https://proxy.example.test",
    BETTER_AUTH_SECRET: "admin-invite-test-secret-at-least-32-characters",
  },
  SIGNUP_ENABLED: true,
}));
vi.mock("./signup-policy", async (original) => ({
  ...(await original<typeof import("./signup-policy")>()),
  getSignupAccessState: async () => ({ signupEnabled: true, userCount: 2 }),
}));
vi.mock("@ws-model-proxy/db", () => {
  type Transaction = { staged?: Record<string, Row[]>; xid: boolean; owners: string[] };
  const make = (transaction?: Transaction) => {
    const table = (name: string) => {
      const store = transaction?.staged ?? state.db;
      store[name] ??= [];
      return store[name]!;
    };
    const write = () => {
      if (transaction) {
        transaction.xid = true;
        transaction.staged ??= structuredClone(state.db);
      }
    };
    const matches = (row: Row, where: Row = {}): boolean =>
      Object.entries(where).every(([key, wanted]) => {
        if (key === "AND") return (wanted as Row[]).every((part) => matches(row, part));
        if (key === "OR") return (wanted as Row[]).some((part) => matches(row, part));
        if (wanted && typeof wanted === "object" && !(wanted instanceof Date)) {
          const filter = wanted as Row;
          if ("equals" in filter && row[key] !== filter.equals) return false;
          if ("startsWith" in filter && !String(row[key]).startsWith(String(filter.startsWith)))
            return false;
          if ("not" in filter && matches(row, { [key]: filter.not })) return false;
          if (
            "gt" in filter &&
            !(row[key] instanceof Date && filter.gt instanceof Date && row[key] > filter.gt)
          )
            return false;
          if (
            "gte" in filter &&
            !(row[key] instanceof Date && filter.gte instanceof Date && row[key] >= filter.gte)
          )
            return false;
          if (
            "lt" in filter &&
            !(row[key] instanceof Date && filter.lt instanceof Date && row[key] < filter.lt)
          )
            return false;
          if (
            "lte" in filter &&
            !(row[key] instanceof Date && filter.lte instanceof Date && row[key] <= filter.lte)
          )
            return false;
          if ("in" in filter && !(filter.in as unknown[]).includes(row[key])) return false;
          return true;
        }
        return row[key] === wanted;
      });
    const project = (row: Row, select?: Row): Row => {
      if (!select) return { ...row };
      const result: Row = {};
      for (const [key, spec] of Object.entries(select)) {
        if (key === "accounts" || key === "sessions") {
          const relation = spec as { where?: Row; select?: Row; take?: number };
          result[key] = table(key === "accounts" ? "account" : "session")
            .filter((child) => child.userId === row.id && matches(child, relation.where))
            .slice(0, relation.take)
            .map((child) => project(child, relation.select));
        } else result[key] = row[key] ?? null;
      }
      return result;
    };
    const model = (name: string) => {
      const findMany = async ({
        where,
        select,
        take,
      }: {
        where?: Row;
        select?: Row;
        take?: number;
      }) =>
        table(name)
          .filter((row) => matches(row, where))
          .slice(0, take)
          .map((row) => project(row, select));
      return {
        findMany,
        findFirst: async (args: Parameters<typeof findMany>[0]) =>
          (await findMany(args))[0] ?? null,
        findUnique: async (args: Parameters<typeof findMany>[0]) =>
          (await findMany(args))[0] ?? null,
        count: async (args: Parameters<typeof findMany>[0]) => (await findMany(args)).length,
        create: async ({ data, select }: { data: Row; select?: Row }) => {
          write();
          const row = {
            id: crypto.randomUUID(),
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          };
          table(name).push(row);
          return project(row, select);
        },
        update: async ({ where, data }: { where: Row; data: Row }) => {
          write();
          const row = table(name).find((row) => matches(row, where));
          if (!row) throw Object.assign(new Error("missing row"), { code: "P2025" });
          Object.assign(row, data);
          return { ...row };
        },
        updateMany: async ({ where, data }: { where: Row; data: Row }) => {
          write();
          const rows = table(name).filter((row) => matches(row, where));
          for (const row of rows) Object.assign(row, data);
          return { count: rows.length };
        },
        deleteMany: async ({ where }: { where: Row }) => {
          write();
          const rows = table(name);
          const store = transaction?.staged ?? state.db;
          store[name] = rows.filter((row) => !matches(row, where));
          return { count: rows.length - store[name].length };
        },
        delete: async ({ where }: { where: Row }) => {
          write();
          const rows = table(name);
          const row = rows.find((row) => matches(row, where));
          if (!row) throw Object.assign(new Error("missing row"), { code: "P2025" });
          const store = transaction?.staged ?? state.db;
          store[name] = rows.filter((item) => item !== row);
          return { ...row };
        },
      };
    };
    return {
      $executeRaw: async () => 1,
      $queryRaw: async (sql: TemplateStringsArray, owners: string[]) => {
        if (sql.join("").includes("wsmp_acquire_fences") && transaction) {
          if (transaction.xid) throw new Error("WMPF1: owner fence after write");
          transaction.owners.push(...owners);
        }
        return [{ acquired: true, locked: true, held: `,${transaction?.owners.join(",") ?? ""},` }];
      },
      user: model("user"),
      account: model("account"),
      session: model("session"),
      verification: model("verification"),
      apiKey: model("apiKey"),
      agentToken: model("agentToken"),
      mcpGrant: model("mcpGrant"),
      nodeCredential: model("nodeCredential"),
      nodeEnrollmentCode: model("nodeEnrollmentCode"),
      oauthRefreshToken: model("oauthRefreshToken"),
      oauthAccessToken: model("oauthAccessToken"),
      oauthConsent: model("oauthConsent"),
      deviceCode: model("deviceCode"),
      queuedNodeCommand: model("queuedNodeCommand"),
      claimReleaseRequest: model("claimReleaseRequest"),
    };
  };
  return {
    default: {
      ...make(),
      $transaction: async (operation: (tx: ReturnType<typeof make>) => Promise<unknown>) => {
        const slots = await import("./lock-slots");
        return slots.withTransactionSlot(async () => {
          const transaction: Transaction = { xid: false, owners: [] };
          const result = await operation(make(transaction));
          if (transaction.staged) {
            for (const key of Object.keys(state.db)) delete state.db[key];
            Object.assign(state.db, transaction.staged);
          }
          return result;
        });
      },
    },
  };
});
const mail = vi.hoisted(() => ({ sendEmail: vi.fn(async (_mail: unknown) => {}) }));
vi.mock("@ws-model-proxy/mailer", () => ({
  isEmailConfigured: () => true,
  sendEmail: mail.sendEmail,
  renderVerifyEmail: vi.fn(() => ({ subject: "verify", html: "verify" })),
  renderResetPassword: vi.fn(({ url }: { url: string }) => ({ subject: "reset", html: url })),
  renderTwoFactorOtp: vi.fn(() => ({ subject: "otp", html: "otp" })),
}));
const proof = vi.hoisted(() => ({ recordProvedEmail: vi.fn(), acceptInvites: vi.fn() }));
vi.mock("./proved-email", async (original) => ({
  ...(await original<typeof import("./proved-email")>()),
  recordProvedEmail: proof.recordProvedEmail,
}));
vi.mock("./share-invite-acceptance", async (original) => ({
  ...(await original<typeof import("./share-invite-acceptance")>()),
  acceptShareInvitesForProvenEmail: proof.acceptInvites,
}));
const { auth: production } = await import("./index");
const { recordResetLinkMailed } = await import("./password-reset-links");
const { withPasswordWriteLock } = await import("./password-write-lock");
const { configureLockSlots } = await import("./lock-slots");

const INVITED_MARK_EXPIRES = new Date("9999-12-31T00:00:00.000Z");

function setup() {
  const db: Record<string, Row[]> = { user: [], account: [], session: [], verification: [] };
  state.db = db;
  const verificationMail = vi.fn(async (_data: { token: string }) => {});
  const auth = betterAuth({
    database: production.options.database,
    baseURL: "https://proxy.example.test",
    secret: "admin-invite-test-secret-at-least-32-characters",
    user: production.options.user,
    emailAndPassword: production.options.emailAndPassword,
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      sendVerificationEmail: verificationMail,
    },
    hooks: production.options.hooks,
    databaseHooks: {
      user: {
        create: production.options.databaseHooks?.user?.create,
        update: production.options.databaseHooks?.user?.update,
      },
    },
    plugins: [admin()],
    rateLimit: { enabled: false },
  });
  const verifications = () => state.db.verification ?? [];
  const user = (email: string) => {
    const row = (state.db.user ?? []).find((candidate) => candidate.email === email);
    if (!row) throw new Error(`no user ${email}`);
    return row;
  };
  /** A set-password link row, exactly as packages/api createSetPasswordLink writes it. */
  const link = async (userId: string, token: string) => {
    const context = await auth.$context;
    await context.internalAdapter.createVerificationValue({
      identifier: `reset-password:${token}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
  };
  /** users.invite: the account under the invite scope, then the permanent admin-invited mark. */
  const invite = async (email: string) => {
    const created = await runWithAdminInviteLocale("es-MX", () =>
      auth.api.createUser({
        body: { name: "Invitee", email, password: "discarded-random-password", role: "user" },
      }),
    );
    const context = await auth.$context;
    await context.internalAdapter.createVerificationValue({
      identifier: `admin-invited:${created.user.id}`,
      value: created.user.id,
      expiresAt: INVITED_MARK_EXPIRES,
    });
    return created.user.id;
  };
  const reset = async (token: string, newPassword: string) => {
    let result: unknown;
    const request = new Request("https://proxy.example.test/api/auth/reset-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, newPassword }),
    });
    await withPasswordWriteLock(
      "/reset-password",
      request,
      async () => {
        result = await auth.api.resetPassword({ body: { token, newPassword } });
        return new Response();
      },
      { getSession: async () => null },
    );
    return result;
  };
  const signIn = (email: string, password: string) =>
    auth.api.signInEmail({ body: { email, password } });
  /** Forgot-password through Better Auth; resolves the token once it is recorded as mailed. */
  const forgot = async (email: string) => {
    const before = new Set(verifications().map((row) => row.identifier));
    await auth.api.requestPasswordReset({ body: { email } });
    let token = "";
    await vi.waitFor(() => {
      const row = verifications().find(
        (candidate) =>
          String(candidate.identifier).startsWith("reset-password:") &&
          !before.has(candidate.identifier),
      );
      expect(row).toBeTruthy();
      token = String(row?.identifier).slice("reset-password:".length);
      expect(mail.sendEmail).toHaveBeenCalled();
    });
    return token;
  };
  return { db, auth, verificationMail, verifications, user, link, invite, reset, signIn, forgot };
}

const isMailedRow = (row: Row) => String(row.identifier).startsWith("reset-password-mailed:");
const isResetRow = (row: Row) => String(row.identifier).startsWith("reset-password:");

describe("admin invite on real Better Auth with production hooks", { timeout: 30_000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configureLockSlots(3);
  });

  it("a mailed invite link verifies and proves the address, accepts its share invites, and kills a raced resend link", async () => {
    const t = setup();
    const userId = await t.invite("invitee@example.test");
    expect(t.user("invitee@example.test")).toMatchObject({
      locale: "es-MX",
      emailVerified: false,
    });
    expect(t.verificationMail).not.toHaveBeenCalled();
    expect(getAdminInviteLocale()).toBeUndefined();
    await t.link(userId, "one-time-invite");
    // users.invite records the link as mailed once the mail was accepted.
    expect(
      await recordResetLinkMailed({
        token: "one-time-invite",
        userId,
        email: "invitee@example.test",
      }),
    ).toBe(true);
    // The mailed record never stores the token itself.
    expect(t.verifications().filter(isMailedRow)).toHaveLength(1);
    expect(JSON.stringify(t.verifications().filter(isMailedRow))).not.toContain("one-time-invite");
    // A resend that raced the setup minted a second link before the reset finished.
    await t.link(userId, "raced-resend");

    await t.reset("one-time-invite", "chosen-password-1");
    expect(revokeUserCredentials).toHaveBeenNthCalledWith(1, userId);
    expect(revokeUserCredentials).toHaveBeenNthCalledWith(2, userId);
    expect(revokeUserCredentials).toHaveBeenCalledTimes(2);
    expect(t.user("invitee@example.test")).toMatchObject({
      emailVerified: true,
      provedEmail: "invitee@example.test",
    });
    expect(proof.acceptInvites).toHaveBeenCalledWith({
      id: userId,
      email: "invitee@example.test",
      emailVerified: true,
    });
    expect(t.verifications().filter(isMailedRow)).toHaveLength(0);
    // Finishing the setup deleted it: no working link to the activated account is left.
    await expect(t.reset("raced-resend", "attacker-pass-1")).rejects.toMatchObject({
      body: { code: "INVALID_TOKEN" },
    });
    // The mark stays for good.
    expect(t.verifications().some((row) => row.identifier === `admin-invited:${userId}`)).toBe(
      true,
    );
    await expect(t.signIn("invitee@example.test", "chosen-password-1")).resolves.toBeTruthy();
    expect(t.verificationMail).not.toHaveBeenCalled();
  });

  it("a link shown to the admin sets the password and verifies nothing; verify-email at sign-in does, and kills the leftover links", async () => {
    const t = setup();
    const userId = await t.invite("shown@example.test");
    await t.link(userId, "shown-1");
    await t.reset("shown-1", "chosen-password-1");
    expect(t.user("shown@example.test")).toMatchObject({ emailVerified: false });
    expect(t.user("shown@example.test").provedEmail ?? null).toBeNull();
    expect(proof.acceptInvites).not.toHaveBeenCalled();
    // Still a pending invite: the admin's resend (SMTP still failing) shows another link.
    await t.link(userId, "shown-2");

    // Sign-in is refused until the address is confirmed, and mails the verification link.
    await expect(t.signIn("shown@example.test", "chosen-password-1")).rejects.toMatchObject({
      body: { code: "EMAIL_NOT_VERIFIED" },
    });
    expect(t.verificationMail).toHaveBeenCalledTimes(1);
    const { token } = t.verificationMail.mock.calls[0]?.[0] ?? { token: "" };
    const response = await t.auth.handler(
      new Request(
        `https://proxy.example.test/api/auth/verify-email?token=${encodeURIComponent(token)}`,
      ),
    );
    expect(response.status).toBe(200);
    expect(t.user("shown@example.test")).toMatchObject({ emailVerified: true });
    expect(proof.recordProvedEmail).toHaveBeenCalledTimes(1);
    // The activation deleted the leftover shown link.
    expect(t.verifications().filter(isResetRow)).toHaveLength(0);
    await expect(t.reset("shown-2", "attacker-pass-1")).rejects.toMatchObject({
      body: { code: "INVALID_TOKEN" },
    });
    await expect(t.signIn("shown@example.test", "chosen-password-1")).resolves.toBeTruthy();
  });

  it("refuses a shown link once the account is active even if the cleanup missed it, and a mailed reset still works", async () => {
    const t = setup();
    const userId = await t.invite("active@example.test");
    await t.link(userId, "first");
    await recordResetLinkMailed({ token: "first", userId, email: "active@example.test" });
    await t.reset("first", "chosen-password-1");
    expect(t.user("active@example.test")).toMatchObject({ emailVerified: true });
    // A shown link the activation's tidy-up never deleted (as if it had failed).
    await t.link(userId, "leftover");
    const revocationsBeforeRefusal = revokeUserCredentials.mock.calls.length;
    await expect(t.reset("leftover", "attacker-pass-1")).rejects.toMatchObject({
      body: { code: "INVALID_TOKEN" },
    });
    expect(t.verifications().filter(isResetRow)).toHaveLength(0);
    await expect(t.signIn("active@example.test", "chosen-password-1")).resolves.toBeTruthy();

    expect(revokeUserCredentials).toHaveBeenCalledTimes(revocationsBeforeRefusal);

    // Forgot-password mails a link and records it before the send: it works for the active
    // account.
    const token = await t.forgot("active@example.test");
    expect(t.verifications().filter(isMailedRow)).toHaveLength(1);
    await t.reset(token, "chosen-password-2");
    await expect(t.signIn("active@example.test", "chosen-password-2")).resolves.toBeTruthy();
  });

  it("a public sign-up's mailed forgot-password reset verifies and proves it; an unmailed link is refused", async () => {
    const t = setup();
    await t.auth.api.signUpEmail({
      body: { name: "Signup", email: "signup@example.test", password: "chosen-password-1" },
    });
    const userId = String(t.user("signup@example.test").id);
    // Not an invite: a link nobody mailed is no way in.
    await t.link(userId, "unmailed");
    await expect(t.reset("unmailed", "attacker-pass-1")).rejects.toMatchObject({
      body: { code: "INVALID_TOKEN" },
    });
    expect(t.user("signup@example.test")).toMatchObject({ emailVerified: false });

    const token = await t.forgot("signup@example.test");
    await t.reset(token, "chosen-password-2");
    expect(t.user("signup@example.test")).toMatchObject({
      emailVerified: true,
      provedEmail: "signup@example.test",
    });
    expect(proof.acceptInvites).toHaveBeenCalledWith({
      id: userId,
      email: "signup@example.test",
      emailVerified: true,
    });
  });

  it("refuses /admin/create-user outside users.invite, and any caller-verified new user", async () => {
    const t = setup();
    // An HTTP call never carries the invite scope; a sessionless server call without it is the
    // same request to the hook.
    await expect(
      t.auth.api.createUser({
        body: {
          name: "Chosen",
          email: "chosen@example.test",
          password: "admin-chosen-password",
          role: "user",
        },
      }),
    ).rejects.toMatchObject({ body: { code: "ADMIN_CREATE_USER_UNSUPPORTED" } });
    await expect(
      runWithAdminInviteLocale("en-US", () =>
        t.auth.api.createUser({
          body: {
            name: "Chosen",
            email: "chosen@example.test",
            password: "admin-chosen-password",
            role: "user",
            data: { emailVerified: true },
          },
        }),
      ),
    ).rejects.toMatchObject({ body: { code: "EMAIL_VERIFICATION_BY_MAIL_ONLY" } });
    expect(t.db.user ?? []).toHaveLength(0);
  });

  it("keeps public signup's verification mail and header-selected locale", async () => {
    const t = setup();
    await t.auth.api.signUpEmail({
      body: { name: "Signup", email: "signup@example.test", password: "chosen-password-1" },
      headers: new Headers({ "x-app-locale": "es-MX" }),
    });
    expect(t.user("signup@example.test")).toMatchObject({ locale: "es-MX", emailVerified: false });
    expect(t.verificationMail).toHaveBeenCalledTimes(1);
  });

  it("refuses revoked sessions on the next request after reset", async () => {
    const t = setup();
    const { db, auth } = t;
    await auth.api.signUpEmail({
      body: { name: "Person", email: "person@example.test", password: "old-password-1" },
    });

    const userId = String(t.user("person@example.test").id);
    const context = await auth.$context;
    await context.internalAdapter.updateUser(userId, { emailVerified: true });
    const cookies: Headers[] = [];
    for (let i = 0; i < 2; i++) {
      const response = await auth.api.signInEmail({
        body: { email: "person@example.test", password: "old-password-1" },
        asResponse: true,
      });
      const headers = new Headers({
        cookie: response.headers
          .getSetCookie()
          .map((cookie) => cookie.split(";")[0])
          .join("; "),
      });
      expect(await auth.api.getSession({ headers })).toBeTruthy();
      cookies.push(headers);
    }
    await context.internalAdapter.createVerificationValue({
      identifier: "reset-password:recover",
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await recordResetLinkMailed({
      token: "recover",
      userId,
      email: "person@example.test",
    });
    await t.reset("recover", "new-password-1");
    expect(revokeUserCredentials).toHaveBeenNthCalledWith(1, userId);
    expect(revokeUserCredentials).toHaveBeenNthCalledWith(2, userId);
    expect(revokeUserCredentials).toHaveBeenCalledTimes(2);
    expect(db.session).toHaveLength(0);
    for (const headers of cookies) expect(await auth.api.getSession({ headers })).toBeNull();
  });

  it("refuses reset before any password/session/token mutation when preflight revocation fails; the same link succeeds on retry", async () => {
    const t = setup();
    const { auth, db } = t;
    await auth.api.signUpEmail({
      body: { name: "Person", email: "retry@example.test", password: "old-password-1" },
    });

    const userId = String(t.user("retry@example.test").id);
    const context = await auth.$context;
    await context.internalAdapter.createVerificationValue({
      identifier: "reset-password:retry",
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await recordResetLinkMailed({
      token: "retry",
      userId,
      email: "retry@example.test",
    });
    await context.internalAdapter.createSession(userId);
    const password = db.account?.[0]?.password;
    const sessions = [...(db.session ?? [])];
    revokeUserCredentials.mockRejectedValueOnce(new TypeError("private database details"));
    const { handlePasswordAuthRequest } = await import("./password-auth-handler");
    const response = await handlePasswordAuthRequest(
      auth,
      new Request("https://proxy.example.test/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://proxy.example.test" },
        body: JSON.stringify({ token: "retry", newPassword: "new-password-1" }),
      }),
    );
    expect(db.account?.[0]?.password).toBe(password);
    expect(db.session).toEqual(sessions);
    expect(
      await context.internalAdapter.findVerificationValue("reset-password:retry"),
    ).toBeTruthy();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      message:
        "We couldn't finish securing your account. Nothing was changed — try the link again.",
    });
    await t.reset("retry", "new-password-1");
    expect(db.account?.[0]?.password).not.toBe(password);
    expect(db.session).toHaveLength(0);
    expect(await context.internalAdapter.findVerificationValue("reset-password:retry")).toBeNull();
    expect(revokeUserCredentials).toHaveBeenCalledTimes(3);
  });

  it.each(["missing", "expired"])(
    "leaves a %s reset token to Better Auth without revoking credentials",
    async (kind) => {
      const { auth } = setup();
      const context = await auth.$context;
      if (kind === "expired")
        await context.internalAdapter.createVerificationValue({
          identifier: "reset-password:invalid",
          value: "u1",
          expiresAt: new Date(Date.now() - 60_000),
        });
      const response = await auth.api.resetPassword({
        body: { token: "invalid", newPassword: "new-password-1" },
        asResponse: true,
      });
      expect(response.status).toBe(400);
      expect(revokeUserCredentials).not.toHaveBeenCalled();
    },
  );

  it("uses the same credential revocation for a successful password change with sign-out", async () => {
    const t = setup();
    const { auth } = t;
    await auth.api.signUpEmail({
      body: { name: "Person", email: "person@example.test", password: "old-password-1" },
    });

    const userId = String(t.user("person@example.test").id);
    const context = await auth.$context;
    await context.internalAdapter.updateUser(userId, { emailVerified: true });
    const response = await auth.api.signInEmail({
      body: { email: "person@example.test", password: "old-password-1" },
      asResponse: true,
    });
    const headers = new Headers({
      cookie: response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; "),
    });
    await auth.api.changePassword({
      headers,
      body: {
        currentPassword: "old-password-1",
        newPassword: "new-password-1",
        revokeOtherSessions: true,
      },
    });
    expect(revokeUserCredentials).toHaveBeenCalledExactlyOnceWith(userId, {
      keepSessionToken: expect.any(String),
    });
  });
});
