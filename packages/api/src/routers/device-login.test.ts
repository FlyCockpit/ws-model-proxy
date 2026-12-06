import { createRouterClient } from "@orpc/server";
import type { Session } from "@ws-model-proxy/auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";

vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    WMP_MCP_ENABLED: true,
    BETTER_AUTH_URL: "https://proxy.example.test",
    BETTER_AUTH_SECRET: "test-test-test-test-test-test-test-test",
  },
}));
vi.mock("@ws-model-proxy/auth", () => ({ auth: { api: {} } }));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: async () => false,
}));
vi.mock("@ws-model-proxy/db", async () => {
  const actual = await vi.importActual<typeof import("../../../db/prisma/generated/client")>(
    "../../../db/prisma/generated/client",
  );
  return { default: mockDeep<PrismaClient>(), Prisma: actual.Prisma };
});

import prisma from "@ws-model-proxy/db";
import type { Context } from "../context";
import { deviceLoginRouter } from "./device-login";

const db = prisma as unknown as ReturnType<typeof mockDeep<PrismaClient>>;
let row = device();
let granted = false;
let serial = Promise.resolve();
function device() {
  return {
    id: "device1",
    deviceCode: "d".repeat(48),
    userCode: "BCDFGHJK",
    userId: null as string | null,
    expiresAt: new Date(Date.now() + 600000),
    status: "pending",
    lastPolledAt: null,
    pollingInterval: 5000,
    clientId: "cockpit-code",
    oauthClientId: "cockpit-code",
    resources: ["https://proxy.example.test/v1"],
    scope: "models:invoke offline_access",
    machineName: "SSH host",
  };
}
function client(userId = "user", auth?: Context["auth"], limiter = vi.fn(async () => true)) {
  const session = {
    user: { id: userId, role: "user", twoFactorEnabled: false },
    session: { id: "s", userId, expiresAt: new Date(Date.now() + 60000) },
  } as unknown as Session;
  return {
    api: createRouterClient(deviceLoginRouter, {
      context: {
        session,
        auth: auth ?? { kind: "cookie_session", userId, sessionId: "s", csrfVerified: true },
        services: { limitDeviceLogin: limiter },
      } satisfies Context,
    }),
    limiter,
  };
}
// Evaluate predicates by their database meaning: omitted filters match all rows.
// Removing a security predicate must weaken this fake, not throw or fail closed.
function matches(value: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === "OR" && Array.isArray(expected))
      return expected.some((condition: Record<string, unknown>) => matches(value, condition));
    if (expected && typeof expected === "object" && "gt" in expected)
      return value[key] instanceof Date && expected.gt instanceof Date && value[key] > expected.gt;
    return value[key] === expected;
  });
}
beforeEach(() => {
  mockReset(db);
  row = device();
  granted = false;
  serial = Promise.resolve();
  db.appSetting.findUnique.mockResolvedValue(null);
  db.session.findFirst.mockResolvedValue({ id: "s" } as never);
  db.user.findUnique.mockResolvedValue({
    banned: false,
    banExpires: null,
    deletionRequestedAt: null,
  } as never);
  db.$queryRaw.mockResolvedValue([{ acquired: true }]);
  db.pool.findMany.mockResolvedValue([]);
  db.$transaction.mockImplementation((async (work: unknown) => {
    const previous = serial;
    let release = () => {};
    serial = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    const snapshot = { ...row };
    const oldGrant = granted;
    try {
      return await (work as (tx: typeof db) => Promise<unknown>)(db);
    } catch (error) {
      row = snapshot;
      granted = oldGrant;
      throw error;
    } finally {
      release();
    }
  }) as never);
  db.deviceCode.updateMany.mockImplementation(async ({ where, data }) => {
    if (!matches(row, where ?? {})) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  });
  db.deviceCode.findFirst.mockImplementation(async ({ where }) =>
    matches(row, where ?? {}) ? { ...row } : null,
  );
  db.apiKey.create.mockImplementation(async ({ data }) => {
    granted = true;
    return { id: "model-grant", ...data } as never;
  });
});
describe("human device-code approval", () => {
  it("normalizes code input and binds the request to the first reviewer", async () => {
    const first = client();
    const value = await first.api.lookup({ userCode: "bcdf-ghjk" });
    expect(value).toMatchObject({
      userCode: "BCDF-GHJK",
      clientId: "cockpit-code",
      clientName: "Cockpit Code",
      machineName: "SSH host",
      scopes: ["models:invoke", "offline_access"],
    });
    expect(row.userId).toBe("user");
    await expect(client("other").api.lookup({ userCode: "BCDFGHJK" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
  it("a second reviewer cannot look up or rebind the first reviewer's code", async () => {
    await client("first").api.lookup({ userCode: row.userCode });
    expect(row.userId).toBe("first");
    await expect(client("second").api.lookup({ userCode: row.userCode })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(row.userId).toBe("first");
    expect(db.apiKey.create).not.toHaveBeenCalled();
  });
  it("two approvals reading pending concurrently create exactly one grant and one success", async () => {
    row.userId = "user";
    // Let both transactions read pending before either conditional update runs.
    db.$transaction.mockImplementation((async (work: (tx: typeof db) => Promise<unknown>) =>
      work(db)) as never);
    let release = () => {};
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    db.deviceCode.findFirst.mockImplementation(async ({ where }) => {
      const snapshot = matches(row, where ?? {}) ? { ...row } : null;
      if (++reads === 2) release();
      await bothRead;
      return snapshot;
    });
    const { api } = client();
    const input = { userCode: row.userCode, poolIds: null, expiresInDays: 90 as const };
    const outcomes = await Promise.allSettled([api.approve(input), api.approve(input)]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
      reason: { code: "CONFLICT" },
    });
    expect(db.apiKey.create).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("approved");
  });
  it.each(["approved", "denied"])(
    "approval refuses a %s code without creating a grant",
    async (status) => {
      row.userId = "user";
      row.status = status;
      await expect(
        client().api.approve({ userCode: row.userCode, poolIds: null, expiresInDays: 90 }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(row.status).toBe(status);
      expect(db.apiKey.create).not.toHaveBeenCalled();
    },
  );
  it.each(["status", "lookup", "approve", "deny"])(
    "%s is never reachable with an agent",
    async (method) => {
      const api = client("user", {
        kind: "oauth_access_token",
        userId: "user",
        grantId: "g",
        access: { scopes: ["read"], nodeIds: null },
      }).api;
      const call =
        method === "status"
          ? api.status()
          : method === "lookup"
            ? api.lookup({ userCode: row.userCode })
            : method === "approve"
              ? api.approve({ userCode: row.userCode, poolIds: null, expiresInDays: 90 })
              : api.deny({ userCode: row.userCode });
      await expect(call).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );
  it("reports the toggle and refuses lookup/approval while disabled", async () => {
    db.appSetting.findUnique.mockResolvedValue({ value: "false" } as never);
    const { api } = client();
    expect(await api.status()).toEqual({ enabled: false });
    await expect(api.lookup({ userCode: row.userCode })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "device_login_disabled",
    });
    await expect(
      api.approve({ userCode: row.userCode, poolIds: null, expiresInDays: 90 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "device_login_disabled" });
  });
  it.each(["wrong", "12345678"])(
    "unknown/malformed code %s is NOT_FOUND and spends guessing budget",
    async (userCode) => {
      const { api, limiter } = client();
      await expect(api.lookup({ userCode })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(limiter).toHaveBeenLastCalledWith("user", userCode.toUpperCase(), true);
    },
  );
  it("refuses an exhausted per-IP or per-user code-entry budget", async () => {
    const { api } = client(
      "user",
      undefined,
      vi.fn(async () => false),
    );
    await expect(api.lookup({ userCode: row.userCode })).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(db.deviceCode.updateMany).not.toHaveBeenCalled();
  });
  it("expires codes and refuses already-decided codes", async () => {
    row.expiresAt = new Date(1);
    await expect(client().api.lookup({ userCode: row.userCode })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "expired",
    });
    row = { ...device(), userId: "user", status: "approved" };
    await expect(client().api.lookup({ userCode: row.userCode })).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });
  it.each(["models:invoke", "offline_access", "", "models:invoke offline_access mcp:read"])(
    "refuses approval of a stored device request with scopes %j",
    async (scope) => {
      row.userId = "user";
      row.scope = scope;
      await expect(
        client().api.approve({ userCode: row.userCode, poolIds: null, expiresInDays: 90 }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(row.status).toBe("pending");
      expect(db.apiKey.create).not.toHaveBeenCalled();
    },
  );
  it("creates the grant atomically, rolls back a failed insert, and approves only once", async () => {
    const { api } = client();
    await api.lookup({ userCode: row.userCode });
    db.apiKey.create.mockRejectedValueOnce(new Error("insert failed"));
    const input = { userCode: row.userCode, poolIds: null, expiresInDays: 90 as const };
    await expect(api.approve(input)).rejects.toThrow("insert failed");
    expect(row.status).toBe("pending");
    expect(granted).toBe(false);
    const outcomes = await Promise.allSettled([api.approve(input), api.approve(input)]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(row.status).toBe("approved");
    expect(granted).toBe(true);
    expect(db.apiKey.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "OAUTH",
          oauthBinding: "device:device1",
          scope: "ALL_POOLS",
          oauthScopes: ["models:invoke", "offline_access"],
        }),
      }),
    );
  });
  it("denies only the reviewer's pending code", async () => {
    const { api } = client();
    await api.lookup({ userCode: row.userCode });
    await expect(client("other").api.deny({ userCode: row.userCode })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await api.deny({ userCode: row.userCode })).toEqual({ ok: true });
    expect(row.status).toBe("denied");
    expect(db.apiKey.create).not.toHaveBeenCalled();
    await expect(
      api.approve({ userCode: row.userCode, poolIds: null, expiresInDays: 90 }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("cannot approve without the original live session or a pool it may call", async () => {
    const { api } = client();
    await api.lookup({ userCode: row.userCode });
    db.session.findFirst.mockResolvedValue(null);
    await expect(
      api.approve({ userCode: row.userCode, poolIds: null, expiresInDays: 90 }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(row.status).toBe("pending");
    db.session.findFirst.mockResolvedValue({ id: "s" } as never);
    await expect(
      api.approve({ userCode: row.userCode, poolIds: ["foreign"], expiresInDays: 90 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(row.status).toBe("pending");
  });

  it("refuses device-code approval when force2fa is enabled and the user lacks 2FA (agy SM-02)", async () => {
    const { api } = client();
    await api.lookup({ userCode: row.userCode });
    db.appSetting.findUnique.mockImplementation(async (args) =>
      args?.where?.key === "force2fa" ? ({ value: "true" } as never) : null,
    );
    db.user.findUnique.mockResolvedValue({
      banned: false,
      banExpires: null,
      deletionRequestedAt: null,
      twoFactorEnabled: false,
    } as never);
    await expect(
      api.approve({ userCode: row.userCode, poolIds: null, expiresInDays: 90 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(row.status).toBe("pending");
    expect(granted).toBe(false);

    // Enrolling in 2FA allows approval to proceed cleanly.
    db.user.findUnique.mockResolvedValue({
      banned: false,
      banExpires: null,
      deletionRequestedAt: null,
      twoFactorEnabled: true,
    } as never);
    await expect(
      api.approve({ userCode: row.userCode, poolIds: null, expiresInDays: 90 }),
    ).resolves.toMatchObject({ ok: true });
    expect(row.status).toBe("approved");
    expect(granted).toBe(true);
  });
});
