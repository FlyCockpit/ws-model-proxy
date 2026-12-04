import { createRouterClient } from "@orpc/server";
import type { Session } from "@ws-model-proxy/auth";
import { beforeEach, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";

vi.mock("@ws-model-proxy/auth", () => ({ auth: { api: {} } }));
vi.mock("@ws-model-proxy/auth/signup-policy", () => ({
  getRuntimeSignupEnabled: async () => true,
}));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: async () => false,
  invalidateForceTwoFactorPolicyCache: vi.fn(),
}));
vi.mock("@ws-model-proxy/db", () => ({ default: mockDeep<PrismaClient>() }));

import prisma from "@ws-model-proxy/db";
import type { Context } from "../context";
import { adminSettingsRouter } from "./admin-settings";

const db = prisma as unknown as ReturnType<typeof mockDeep<PrismaClient>>;
const session = {
  user: { id: "admin", role: "admin", emailVerified: true, twoFactorEnabled: false },
  session: { id: "s", userId: "admin" },
} as unknown as Session;
const api = createRouterClient(adminSettingsRouter, {
  context: {
    session,
    auth: { kind: "cookie_session", userId: "admin", sessionId: "s", csrfVerified: true },
  } satisfies Context,
});
beforeEach(() => {
  mockReset(db);
  db.appSetting.findMany.mockResolvedValue([]);
  db.appSetting.findUnique.mockResolvedValue(null);
});
it("defaults device login on and persists the admin toggle through the existing settings interface", async () => {
  expect((await api.get()).deviceLoginEnabled).toBe(true);
  db.appSetting.upsert.mockImplementation(async () => {
    db.appSetting.findUnique.mockResolvedValue({ value: "false" } as never);
    return {} as never;
  });
  expect((await api.update({ deviceLoginEnabled: false })).deviceLoginEnabled).toBe(false);
  expect(db.appSetting.upsert).toHaveBeenCalledWith({
    where: { key: "deviceLoginEnabled" },
    create: { key: "deviceLoginEnabled", value: "false" },
    update: { value: "false" },
  });
});
