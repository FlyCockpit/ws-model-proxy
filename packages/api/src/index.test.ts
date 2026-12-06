import type { Session } from "@ws-model-proxy/auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "./context";
import type { ProcedureAccess } from "./contracts/procedure";

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
}));

vi.mock("@ws-model-proxy/db", () => ({ default: db }));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: vi.fn(async () => false),
}));

import { isForceTwoFactorRequired } from "@ws-model-proxy/auth/force-two-factor-policy";
import { assertAccess, checkAdminAuthority, isHumanCaller } from "./index";

function context(): Context {
  return {
    session: {
      user: { id: "user", role: "admin", emailVerified: true, twoFactorEnabled: false },
      session: { id: "session", userId: "user", impersonatedBy: null },
    } as Session,
    auth: { kind: "cookie_session", userId: "user", sessionId: "session", csrfVerified: true },
  };
}

beforeEach(() => {
  vi.mocked(isForceTwoFactorRequired).mockResolvedValue(false);
  db.user.findUnique.mockReset();
});

describe("contract access after retiring procedure builders", () => {
  it.each(["session", "agent", "human", "admin", "human_admin"] satisfies ProcedureAccess[])(
    "preserves the signed-in session for %s access",
    async (access) => {
      const ctx = context();
      expect(await assertAccess(access, ctx)).toBe(ctx.session);
      expect(isHumanCaller(ctx.auth)).toBe(true);
    },
  );

  it("preserves hidden admin denial and human CSRF checks", async () => {
    const ctx = context();
    ctx.session!.user.role = "user";
    await expect(assertAccess("admin", ctx)).rejects.toMatchObject({ code: "NOT_FOUND" });
    ctx.auth = {
      kind: "cookie_session",
      userId: "user",
      sessionId: "session",
      csrfVerified: false,
    };
    expect(isHumanCaller(ctx.auth)).toBe(false);
    await expect(assertAccess("human", ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("preserves forced 2FA and identity checks", async () => {
    const ctx = context();
    vi.mocked(isForceTwoFactorRequired).mockResolvedValue(true);
    await expect(assertAccess("agent", ctx)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Two-factor authentication setup is required.",
    });
    ctx.auth = {
      kind: "cookie_session",
      userId: "other",
      sessionId: "session",
      csrfVerified: true,
    };
    await expect(assertAccess("session", ctx)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("evaluates forced 2FA against the impersonating actor rather than the target", async () => {
    vi.mocked(isForceTwoFactorRequired).mockResolvedValue(true);
    const ctx = context();
    // Target has 2FA enabled, but impersonating actor does not -> refused.
    ctx.session = {
      user: { id: "target", role: "user", emailVerified: true, twoFactorEnabled: true },
      session: { id: "imp-session", userId: "target", impersonatedBy: "admin-no-2fa" },
    } as Session;
    ctx.auth = {
      kind: "cookie_session",
      userId: "target",
      sessionId: "imp-session",
      csrfVerified: true,
    };
    db.user.findUnique.mockResolvedValueOnce({ twoFactorEnabled: false });
    await expect(assertAccess("session", ctx)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Two-factor authentication setup is required.",
    });

    // Target lacks 2FA, but impersonating actor has 2FA enabled -> allowed.
    ctx.session = {
      user: { id: "target", role: "user", emailVerified: true, twoFactorEnabled: false },
      session: { id: "imp-session", userId: "target", impersonatedBy: "admin-with-2fa" },
    } as Session;
    db.user.findUnique.mockResolvedValueOnce({ twoFactorEnabled: true });
    await expect(assertAccess("session", ctx)).resolves.toBe(ctx.session);
  });

  it("allows checkAdminAuthority to skip forced 2FA only when explicitly requested", async () => {
    vi.mocked(isForceTwoFactorRequired).mockResolvedValue(true);
    const non2faAdmin = { user: { role: "admin", emailVerified: true, twoFactorEnabled: false } };
    await expect(checkAdminAuthority(non2faAdmin)).resolves.toEqual({
      ok: false,
      reason: "two-factor",
    });
    await expect(checkAdminAuthority(non2faAdmin, { skipTwoFactor: true })).resolves.toEqual({
      ok: true,
    });
  });
});
