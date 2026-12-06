/** Real Better Auth + the server gate; only the owned disposable PostgreSQL runner enables it. */
import { randomBytes, randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.SCHEMA_VALIDATION_DATABASE_URL;
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "1" && !databaseUrl)
  throw new Error("SCHEMA_VALIDATION_DATABASE_URL is required for PostgreSQL integration tests");
const integration = databaseUrl ? describe : describe.skip;
const origin = "https://impersonation.example.test";
type Jar = Map<string, string>;

integration("saved admin restoration (Better Auth + PostgreSQL)", () => {
  let auth: typeof import("@ws-model-proxy/auth")["auth"];
  let prisma: typeof import("@ws-model-proxy/db")["default"];
  let fixtures: ReturnType<
    typeof import("@ws-model-proxy/db/test-fixture-client")["createFixturePrismaClient"]
  >;
  const app = new Hono();
  let server: Awaited<ReturnType<typeof import("./app")["createApp"]>>["app"];
  const userIds: string[] = [];
  const password = `Disposable-${randomUUID()}`;
  let passwordHash: string;
  beforeAll(async () => {
    if (!databaseUrl) return;
    process.env.DATABASE_URL = databaseUrl;
    process.env.NODE_ENV = "development";
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
    process.env.BETTER_AUTH_URL = origin;
    process.env.WMP_MCP_ENABLED = "false";
    const { createFixturePrismaClient } = await import("@ws-model-proxy/db/test-fixture-client");
    fixtures = createFixturePrismaClient(databaseUrl);
    prisma = (await import("@ws-model-proxy/db")).default;
    auth = (await import("@ws-model-proxy/auth")).auth;
    // Better Auth caches its test-mode detection when the dependency loads.
    // Enable the production origin check in this Vitest harness; no guard is disabled.
    const context = await auth.$context;
    expect(context.skipCSRFCheck).toBe(false);
    context.skipOriginCheck = false;
    const { betterAuthAdminGate } = await import("./better-auth-admin-gate");
    const { handlePasswordAuthRequest } = await import(
      "@ws-model-proxy/auth/password-auth-handler"
    );
    app.use("/api/auth/admin/*", betterAuthAdminGate);
    app.on(["GET", "POST"], "/api/auth/*", (c) => {
      const headers = new Headers(c.req.raw.headers);
      headers.delete("authorization");
      return handlePasswordAuthRequest(auth, new Request(c.req.raw, { headers }));
    });
    passwordHash = await (await auth.$context).password.hash(password);
    server = (await (await import("./app")).createApp()).app;
  });
  afterAll(async () => {
    if (!fixtures) return;
    try {
      await fixtures.user.deleteMany({ where: { id: { in: userIds } } });
    } finally {
      await Promise.all([fixtures.$disconnect(), prisma.$disconnect()]);
    }
  });

  const cookies = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const request = (path: string, jar: Jar, body = {}, extraHeaders = {}) =>
    app.request(`${origin}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        cookie: cookies(jar),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
  const apply = (jar: Jar, response: Response) => {
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0] ?? "";
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (!value || /max-age=0(?:;|$)/i.test(cookie)) jar.delete(name);
      else jar.set(name, value);
    }
  };
  const session = async (jar: Jar) => {
    const current = await auth.api.getSession({ headers: new Headers({ cookie: cookies(jar) }) });
    if (!current) throw new Error("fixture session unavailable");
    return current;
  };
  async function fixture(role = "user") {
    const id = `imp-${randomUUID()}`;
    userIds.push(id);
    return fixtures.user.create({
      data: {
        id,
        name: "Impersonation fixture",
        email: `${id}@example.test`,
        emailVerified: true,
        role,
        accounts: { create: { accountId: id, providerId: "credential", password: passwordHash } },
      },
    });
  }
  async function begin() {
    const actor = await fixture("admin");
    const target = await fixture();
    const jar: Jar = new Map();
    const signin = await request("/sign-in/email", jar, { email: actor.email, password });
    expect(signin.status).toBe(200);
    apply(jar, signin);
    const original = await session(jar);
    const impersonate = await request("/admin/impersonate-user", jar, { userId: target.id });
    expect(impersonate.status).toBe(200);
    apply(jar, impersonate);
    const impersonated = await session(jar);
    expect(impersonated.user.id).toBe(target.id);
    expect(impersonated.session.impersonatedBy).toBe(actor.id);
    return { actor, target, original, impersonated, jar };
  }
  type Flow = Awaited<ReturnType<typeof begin>>;
  async function refused(flow: Flow) {
    const response = await request("/admin/stop-impersonating", flow.jar);
    expect([401, 403]).toContain(response.status);
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(
      await fixtures.session.findUnique({ where: { id: flow.impersonated.session.id } }),
    ).not.toBeNull();
    expect((await session(flow.jar)).user.id).toBe(flow.target.id);
  }

  it("blocks every parallel management endpoint and arbitrary update field without writing", async () => {
    const actor = await fixture("admin");
    const target = await fixture();
    const jar: Jar = new Map();
    const signin = await request("/sign-in/email", jar, { email: actor.email, password });
    expect(signin.status).toBe(200);
    apply(jar, signin);
    const before = await fixtures.user.findUniqueOrThrow({ where: { id: target.id } });
    const beforeAccounts = await fixtures.account.findMany({ where: { userId: target.id } });
    const beforeSessions = await fixtures.session.findMany({ where: { userId: actor.id } });
    const fields = [
      { createdAt: "2099-01-01T00:00:00Z" },
      { updatedAt: "2099-01-01T00:00:00Z" },
      { twoFactorEnabled: true },
      { banReason: "Injected reason" },
      { locale: "es-MX" },
      { unknownColumn: "injected" },
      { id: "injected" },
      { email: "injected@example.test" },
      { emailVerified: true },
      { role: "admin" },
      { banned: true },
      { banExpires: "2099-01-01T00:00:00Z" },
      { name: "Even profile changes use oRPC" },
    ];
    const paths = [
      "set-role",
      "ban-user",
      "unban-user",
      "remove-user",
      "create-user",
      "set-user-password",
      "revoke-user-session",
      "revoke-user-sessions",
      "list-users",
      "get-user",
      "list-user-sessions",
      "has-permission",
      "future-endpoint",
    ];
    for (const [path, body] of [
      ...paths.map((path) => [path, { userId: target.id }] as const),
      ...fields.map((data) => ["update-user", { userId: target.id, data }] as const),
    ]) {
      const response = await request(`/admin/${path}`, jar, body);
      expect(response.status, `${path}: ${JSON.stringify(body)}`).toBe(403);
      expect(await response.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
      expect(await fixtures.user.findUniqueOrThrow({ where: { id: target.id } })).toEqual(before);
    }
    expect(await fixtures.account.findMany({ where: { userId: target.id } })).toEqual(
      beforeAccounts,
    );
    expect(await fixtures.session.findMany({ where: { userId: actor.id } })).toEqual(
      beforeSessions,
    );
    for (const [method, path] of [
      ["POST", "impersonate-user/"],
      ["POST", "Impersonate-user"],
      ["POST", "/impersonate-user"],
      ["POST", "%69mpersonate-user"],
      ["POST", "stop-impersonating/"],
      ["POST", "STOP-IMPERSONATING"],
      ["POST", "stop-impersonating//"],
      ["POST", "update-user/"],
      ["GET", "impersonate-user"],
      ["HEAD", "impersonate-user"],
      ["PUT", "impersonate-user"],
      ["DELETE", "impersonate-user"],
      ["OPTIONS", "stop-impersonating"],
      ["HEAD", "stop-impersonating"],
    ]) {
      const response = await app.request(`${origin}/api/auth/admin/${path}`, {
        method,
        headers: { origin, cookie: cookies(jar) },
      });
      expect(response.status, `${method} ${path}`).toBe(403);
      if (method !== "HEAD")
        expect(await response.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
      expect(await fixtures.user.findUniqueOrThrow({ where: { id: target.id } })).toEqual(before);
    }
  });

  const openApiSettings = (jar: Jar) =>
    server.request(
      `${origin}/api-reference/settings/get`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": "orpc",
          cookie: cookies(jar),
        },
        body: "{}",
      },
      {
        incoming: {
          socket: { remoteAddress: "127.0.0.1", remotePort: 49152, remoteFamily: "IPv4" },
        },
      },
    );

  it.each(["archive", "remove", "setRole"] as const)(
    "users.%s revokes sessions created by the affected admin",
    async (operation) => {
      const flow = await begin();
      const manager = await fixture("admin");
      const managerJar: Jar = new Map();
      const signin = await request("/sign-in/email", managerJar, {
        email: manager.email,
        password,
      });
      expect(signin.status).toBe(200);
      apply(managerJar, signin);
      const managerSession = await session(managerJar);
      const { usersRouter } = await import("../../../packages/api/src/routers/users");
      const client = createRouterClient(usersRouter, {
        context: {
          session: managerSession,
          auth: {
            kind: "cookie_session",
            userId: manager.id,
            sessionId: managerSession.session.id,
            csrfVerified: true,
          },
        },
      });
      expect((await openApiSettings(flow.jar)).status).toBe(200);
      if (operation === "setRole") await client.setRole({ userId: flow.actor.id, role: "user" });
      else await client[operation]({ userId: flow.actor.id });
      expect(
        await fixtures.session.findUnique({ where: { id: flow.impersonated.session.id } }),
      ).toBeNull();
      expect(
        await auth.api.getSession({ headers: new Headers({ cookie: cookies(flow.jar) }) }),
      ).toBeNull();
      expect((await openApiSettings(flow.jar)).status).toBe(401);
      expect(await fixtures.user.findUnique({ where: { id: flow.target.id } })).not.toBeNull();
    },
  );

  async function signedIn(user: { email: string }) {
    const jar: Jar = new Map();
    const signin = await request("/sign-in/email", jar, { email: user.email, password });
    expect(signin.status).toBe(200);
    apply(jar, signin);
    return { jar, current: await session(jar) };
  }
  async function managerClient() {
    const manager = await fixture("admin");
    const { current } = await signedIn(manager);
    const { usersRouter } = await import("../../../packages/api/src/routers/users");
    return createRouterClient(usersRouter, {
      context: {
        session: current,
        auth: {
          kind: "cookie_session",
          userId: manager.id,
          sessionId: current.session.id,
          csrfVerified: true,
        },
      },
    });
  }
  type Client = Awaited<ReturnType<typeof managerClient>>;
  const revokeActor = (client: Client, operation: "archive" | "remove" | "setRole", id: string) =>
    operation === "setRole"
      ? client.setRole({ userId: id, role: "user" })
      : client[operation]({ userId: id });
  const lockWaiters = async () =>
    (
      await fixtures.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
    )[0]?.n ?? 0;
  async function until(condition: () => Promise<boolean>, what: string) {
    const deadline = Date.now() + 10_000;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  async function unchangedActor(id: string) {
    expect(
      await fixtures.user.findUniqueOrThrow({
        where: { id },
        select: { role: true, banned: true, deletionRequestedAt: true },
      }),
    ).toEqual({ role: "admin", banned: null, deletionRequestedAt: null });
  }
  /** The impersonation the actor started is gone and its cookie is anonymous. */
  async function noImpersonationLeft(actorId: string, jar: Jar) {
    expect(await fixtures.session.count({ where: { impersonatedBy: actorId } })).toBe(0);
    const current = await auth.api.getSession({ headers: new Headers({ cookie: cookies(jar) }) });
    expect(current?.session.impersonatedBy ?? null).toBeNull();
  }

  // Better Auth has authorized the actor but not yet inserted the session when
  // the revocation commits: the insertion must see the actor's new state.
  it.each(["archive", "remove", "setRole"] as const)(
    "users.%s refuses an impersonation authorized before it but inserted after",
    async (operation) => {
      const actor = await fixture("admin");
      const target = await fixture();
      const { jar } = await signedIn(actor);
      const client = await managerClient();
      const adapter = (await auth.$context).internalAdapter;
      const createSession = adapter.createSession;
      let paused!: () => void;
      const reachedInsert = new Promise<void>((resolve) => {
        paused = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let pending: Promise<Response> | undefined;
      try {
        adapter.createSession = async function (...args) {
          if (args[2]?.impersonatedBy === actor.id) {
            paused();
            await released;
          }
          return Reflect.apply(createSession, this, args);
        };
        pending = Promise.resolve(request("/admin/impersonate-user", jar, { userId: target.id }));
        await Promise.race([
          reachedInsert,
          pending.then(() => {
            throw new Error("impersonation ended before its session insertion");
          }),
        ]);
        await revokeActor(client, operation, actor.id);
        release();
        const response = await pending;
        expect([401, 403]).toContain(response.status);
        apply(jar, response);
        await noImpersonationLeft(actor.id, jar);
      } finally {
        release();
        adapter.createSession = createSession;
        await pending;
      }
    },
  );

  // The insertion commits after the revocation took its snapshot but before
  // it writes the actor row (held here FOR SHARE to open that window): the
  // revocation must not commit while missing the new session.
  it.each(["archive", "remove", "setRole"] as const)(
    "users.%s does not miss an impersonation committed inside its snapshot window",
    async (operation) => {
      const actor = await fixture("admin");
      const target = await fixture();
      const { jar } = await signedIn(actor);
      const client = await managerClient();
      const baseline = await lockWaiters();
      let held!: () => void;
      const holding = new Promise<void>((resolve) => {
        held = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = fixtures.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT id FROM "user" WHERE id = ${actor.id} FOR SHARE`;
          held();
          await released;
        },
        { timeout: 30_000 },
      );
      let revocation: Promise<unknown> | undefined;
      let impersonation: Promise<Response> | undefined;
      try {
        await holding;
        revocation = revokeActor(client, operation, actor.id).then(
          () => "revoked",
          (error: unknown) => error,
        );
        await until(async () => (await lockWaiters()) > baseline, "the revocation to wait");
        let settled = false;
        impersonation = Promise.resolve(
          request("/admin/impersonate-user", jar, { userId: target.id }),
        );
        void impersonation.finally(() => {
          settled = true;
        });
        await until(
          async () => settled || (await lockWaiters()) > baseline + 1,
          "the impersonation to finish or wait",
        );
        release();
        await holder;
        const outcome = await revocation;
        const response = await impersonation;
        apply(jar, response);
        // The revocation queued on the actor row first, so it commits and the
        // insertion's fence then reads the revoked actor.
        expect(outcome).toBe("revoked");
        expect(response.status).toBe(403);
        await noImpersonationLeft(actor.id, jar);
      } finally {
        release();
        await Promise.allSettled([holder, revocation, impersonation].filter(Boolean));
      }
    },
  );

  // The insertion took its fence first and commits after the revocation's
  // snapshot (its INSERT waits here on an uncommitted row with the same
  // token): the revocation must refuse (CONFLICT) rather than miss it.
  it.each(["archive", "remove", "setRole"] as const)(
    "users.%s refuses when a fenced impersonation commits after its snapshot",
    async (operation) => {
      const actor = await fixture("admin");
      const target = await fixture();
      const { current } = await signedIn(actor);
      const client = await managerClient();
      const baseline = await lockWaiters();
      const token = randomUUID();
      const expiresAt = new Date(Date.now() + 600_000);
      let held!: () => void;
      const holding = new Promise<void>((resolve) => {
        held = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = fixtures
        .$transaction(
          async (tx) => {
            await tx.session.create({
              data: { userId: target.id, token, expiresAt },
              select: { id: true },
            });
            held();
            await released;
            throw new Error("roll back the placeholder");
          },
          { timeout: 30_000 },
        )
        .catch(() => undefined);
      const { createCredentialSetupAdapter } = await import(
        "../../../packages/auth/src/credential-setup-adapter"
      );
      const adapter = createCredentialSetupAdapter()({});
      let insertion: Promise<{ id: string }> | undefined;
      let revocation: Promise<unknown> | undefined;
      try {
        await holding;
        insertion = adapter.create<Record<string, unknown>, { id: string }>({
          model: "session",
          data: { userId: target.id, impersonatedBy: actor.id, token, expiresAt },
        });
        void insertion.catch(() => undefined);
        await until(async () => (await lockWaiters()) > baseline, "the insertion to wait");
        revocation = revokeActor(client, operation, actor.id).then(
          () => "revoked",
          (error: unknown) => error,
        );
        await until(async () => (await lockWaiters()) > baseline + 1, "the revocation to wait");
        release();
        await holder;
        const inserted = await insertion;
        expect(await revocation).toMatchObject({ code: "CONFLICT" });
        await unchangedActor(actor.id);
        // Nothing was revoked, so the actor's sessions stand.
        expect(await fixtures.session.findUnique({ where: { id: inserted.id } })).not.toBeNull();
        expect(
          await fixtures.session.findUnique({ where: { id: current.session.id } }),
        ).not.toBeNull();
      } finally {
        release();
        await Promise.allSettled([holder, insertion, revocation].filter(Boolean));
      }
    },
  );

  it("filters a still-valid archived cookie on OpenAPI and charges active callers by user", async () => {
    const user = await fixture();
    const jar: Jar = new Map();
    const signin = await request("/sign-in/email", jar, { email: user.email, password });
    expect(signin.status).toBe(200);
    apply(jar, signin);
    const original = await session(jar);
    const { rpcLimiter } = await import("./rate-limit");
    expect(await rpcLimiter.get(`uid:${user.id}`)).toBeNull();
    expect((await openApiSettings(jar)).status).toBe(200);
    expect((await rpcLimiter.get(`uid:${user.id}`))?.consumedPoints).toBe(1);
    await fixtures.user.update({
      where: { id: user.id },
      data: { banned: true, banExpires: null },
    });
    // The cookie and its row remain valid in Better Auth; app policy must filter it.
    expect((await session(jar)).session.id).toBe(original.session.id);
    expect(
      await fixtures.session.findUnique({ where: { id: original.session.id } }),
    ).not.toBeNull();
    const anonymousBefore = (await rpcLimiter.get("127.0.0.1"))?.consumedPoints ?? 0;
    expect((await openApiSettings(jar)).status).toBe(401);
    expect((await rpcLimiter.get(`uid:${user.id}`))?.consumedPoints).toBe(1);
    expect((await rpcLimiter.get("127.0.0.1"))?.consumedPoints).toBe(anonymousBefore + 1);
  });

  it("restores the live original admin and keeps every other management path strict", async () => {
    const flow = await begin();
    expect((await request("/admin/list-users", flow.jar)).status).toBe(403);
    const response = await request(
      "/admin/stop-impersonating",
      flow.jar,
      {},
      { "x-expected-user": flow.target.id },
    );
    expect(response.status).toBe(200);
    apply(flow.jar, response);
    const restored = await session(flow.jar);
    expect(restored.user.id).toBe(flow.actor.id);
    expect(restored.user.role).toBe("admin");
    expect(restored.session.id).toBe(flow.original.session.id);
    expect(restored.session.impersonatedBy).toBeNull();
    expect(
      await fixtures.session.findUnique({ where: { id: flow.impersonated.session.id } }),
    ).toBeNull();
    expect([...flow.jar.keys()].some((key) => key.endsWith(".admin_session"))).toBe(false);
  });

  it.each(["expired", "derived", "revoked", "mismatched-binding"])(
    "refuses a %s saved admin session",
    async (state) => {
      const flow = await begin();
      if (state === "revoked")
        await fixtures.session.delete({ where: { id: flow.original.session.id } });
      else if (state === "mismatched-binding") {
        const other = await fixture("admin");
        await fixtures.session.update({
          where: { id: flow.impersonated.session.id },
          data: { impersonatedBy: other.id },
        });
      } else
        await fixtures.session.update({
          where: { id: flow.original.session.id },
          data:
            state === "expired" ? { expiresAt: new Date(0) } : { impersonatedBy: flow.target.id },
        });
      await refused(flow);
    },
  );

  it.each(["demoted", "unverified", "banned", "deletion-pending"])(
    "refuses a %s actor even with a live saved session",
    async (state) => {
      const flow = await begin();
      await fixtures.user.update({
        where: { id: flow.actor.id },
        data:
          state === "demoted"
            ? { role: "user" }
            : state === "unverified"
              ? { emailVerified: false }
              : state === "banned"
                ? { banned: true }
                : { deletionRequestedAt: new Date() },
      });
      await refused(flow);
    },
  );

  it.each(["missing", "tampered", "unrelated", "duplicate", "quoted-duplicate"])(
    "refuses %s saved cookies",
    async (state) => {
      const flow = await begin();
      const savedName = (await auth.$context).createAuthCookie("admin_session").name;
      const saved = flow.jar.get(savedName);
      expect(saved).toBeTruthy();
      if (state === "missing") flow.jar.delete(savedName);
      else if (state === "tampered") flow.jar.set(savedName, `${saved}tampered`);
      else if (state === "unrelated")
        flow.jar.set(savedName, (await begin()).jar.get(savedName) ?? "");
      else {
        const prefix = state === "duplicate" ? `${savedName}=${saved}` : `${savedName}="${saved}X`;
        const response = await request(
          "/admin/stop-impersonating",
          flow.jar,
          {},
          { cookie: `${prefix}; ${cookies(flow.jar)}` },
        );
        expect(response.status).toBe(401);
        expect(response.headers.getSetCookie()).toHaveLength(0);
        expect(
          await fixtures.session.findUnique({ where: { id: flow.impersonated.session.id } }),
        ).not.toBeNull();
        return;
      }
      await refused(flow);
    },
  );
  it("preserves Better Auth's foreign-origin refusal", async () => {
    const flow = await begin();
    const response = await request(
      "/admin/stop-impersonating",
      flow.jar,
      {},
      { origin: "https://untrusted.example.test" },
    );
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(
      await fixtures.session.findUnique({ where: { id: flow.impersonated.session.id } }),
    ).not.toBeNull();
  });

  it("refuses a revoked target session", async () => {
    const flow = await begin();
    await fixtures.session.delete({ where: { id: flow.impersonated.session.id } });
    const response = await request("/admin/stop-impersonating", flow.jar);
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(
      await fixtures.session.findUnique({ where: { id: flow.impersonated.session.id } }),
    ).toBeNull();
  });

  it("lets a live verified admin exit impersonation under forced 2FA and enforces 2FA on restored session", async () => {
    const flow = await begin();
    const previous = await fixtures.appSetting.findUnique({ where: { key: "force2fa" } });
    const { invalidateForceTwoFactorPolicyCache } = await import(
      "@ws-model-proxy/auth/force-two-factor-policy"
    );
    try {
      await fixtures.appSetting.upsert({
        where: { key: "force2fa" },
        create: { key: "force2fa", value: "true" },
        update: { value: "true" },
      });
      invalidateForceTwoFactorPolicyCache();
      // Stopping impersonation restores the admin's own session so they can complete 2FA setup.
      const stopped = await request("/admin/stop-impersonating", flow.jar);
      expect(stopped.status).toBe(200);
      apply(flow.jar, stopped);
      // Once back on their own session without 2FA, admin endpoints remain gated by forced 2FA.
      const reImpersonate = await request("/admin/impersonate-user", flow.jar, {
        userId: flow.target.id,
      });
      expect(reImpersonate.status).toBe(403);
    } finally {
      if (previous)
        await fixtures.appSetting.update({
          where: { key: "force2fa" },
          data: { value: previous.value },
        });
      else await fixtures.appSetting.deleteMany({ where: { key: "force2fa" } });
      invalidateForceTwoFactorPolicyCache();
    }
  });
});
