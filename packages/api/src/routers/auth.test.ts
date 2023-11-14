import { createRouterClient, ORPCError } from "@orpc/server";
import type { Session } from "@ws-model-proxy/auth";
import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Context } from "../context";
import { resetEmailTransportHealthForTest } from "../lib/email-transport-health";
import { authRouter } from "./auth";

vi.mock("@ws-model-proxy/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

vi.mock("@ws-model-proxy/env/server", () => ({
  env: {},
  ADMIN_EMAIL: undefined,
}));

// authRouter imports verifyTransport for the email-OTP delivery preflight.
const verifyTransportMock = vi.fn<() => Promise<boolean>>();
vi.mock("@ws-model-proxy/mailer", () => ({
  verifyTransport: () => verifyTransportMock(),
}));

const { default: prisma } = await import("@ws-model-proxy/db");

const db = prisma as unknown as {
  user: { update: MockInstance };
};

function buildContext(
  sessionOverride?: Partial<{
    user: Partial<Session["user"]>;
    session: Partial<Session["session"]>;
  }> | null,
): Context {
  if (sessionOverride === null) return { session: null, auth: { kind: "anonymous" } };
  const userId = sessionOverride?.user?.id ?? "test-user-id";
  return {
    auth: { kind: "cookie_session", userId, sessionId: "test-session-id", csrfVerified: true },
    session: {
      user: {
        id: "test-user-id",
        email: "test@example.com",
        name: "Test User",
        emailVerified: true,
        role: "user",
        twoFactorEnabled: false,
        image: null,
        banned: false,
        banReason: null,
        banExpires: null,
        createdAt: new Date("2025-01-01"),
        updatedAt: new Date("2025-01-01"),
        ...sessionOverride?.user,
      },
      session: {
        id: "test-session-id",
        userId: sessionOverride?.user?.id ?? "test-user-id",
        token: "test-token",
        expiresAt: new Date(Date.now() + 86_400_000),
        ipAddress: "127.0.0.1",
        userAgent: "vitest",
        createdAt: new Date("2025-01-01"),
        updatedAt: new Date("2025-01-01"),
        ...sessionOverride?.session,
      },
    } as Session,
  };
}

describe("authRouter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const mock of [db.user.update]) mock.mockClear();
  });

  describe("updateLocale", () => {
    it("requires authentication (unauthenticated → UNAUTHORIZED)", async () => {
      const ctx = buildContext(null);
      const client = createRouterClient(authRouter, { context: ctx });

      await expect(client.updateLocale({ locale: "es-MX" })).rejects.toSatisfy((err: ORPCError) => {
        expect(err).toBeInstanceOf(ORPCError);
        expect(err.code).toBe("UNAUTHORIZED");
        return true;
      });
      expect(db.user.update).not.toHaveBeenCalled();
    });

    it("updates the calling user's locale on a valid input", async () => {
      db.user.update.mockResolvedValue({});

      const ctx = buildContext();
      const client = createRouterClient(authRouter, { context: ctx });

      const result = await client.updateLocale({ locale: "es-MX" });

      expect(result).toEqual({ success: true });
      expect(db.user.update).toHaveBeenCalledWith({
        where: { id: "test-user-id" },
        data: { locale: "es-MX" },
      });
    });

    it("rejects an unsupported locale at Zod input validation (no Prisma write)", async () => {
      const ctx = buildContext();
      const client = createRouterClient(authRouter, { context: ctx });

      await expect(
        // @ts-expect-error — exercising input validation against an unsupported locale.
        client.updateLocale({ locale: "fr-FR" }),
      ).rejects.toBeInstanceOf(Error);
      expect(db.user.update).not.toHaveBeenCalled();
    });
  });

  describe("verifyEmailTransport", () => {
    // The procedure serves the shared 60s health cache; reset it between tests
    // or the second test would see the first test's cached verdict.
    beforeEach(resetEmailTransportHealthForTest);

    const call = (services?: Context["services"]) =>
      createRouterClient(authRouter, { context: { ...buildContext(null), services } });

    it("is public — callable without a session, serving the cached health verdict", async () => {
      verifyTransportMock.mockResolvedValue(true);
      const client = call({ limitVerifyEmailTransport: async () => true });

      await expect(client.verifyEmailTransport()).resolves.toEqual({ ok: true });
      expect(verifyTransportMock).toHaveBeenCalledOnce();
    });

    it("reports ok=false when the SMTP transport is unreachable", async () => {
      verifyTransportMock.mockResolvedValue(false);
      const client = call({ limitVerifyEmailTransport: async () => true });

      await expect(client.verifyEmailTransport()).resolves.toEqual({ ok: false });
      expect(verifyTransportMock).toHaveBeenCalledOnce();
    });

    it("serves the shared cache: a second call inside the window re-probes nothing", async () => {
      verifyTransportMock.mockResolvedValue(true);
      const client = call({ limitVerifyEmailTransport: async () => true });

      await client.verifyEmailTransport();
      await client.verifyEmailTransport();

      expect(verifyTransportMock).toHaveBeenCalledOnce();
    });

    it("refuses fail-closed (SERVICE_UNAVAILABLE) when the limiter service is unwired", async () => {
      verifyTransportMock.mockResolvedValue(true);
      const client = call();

      await expect(client.verifyEmailTransport()).rejects.toSatisfy((err: ORPCError) => {
        expect(err).toBeInstanceOf(ORPCError);
        expect(err.code).toBe("SERVICE_UNAVAILABLE");
        return true;
      });
      // Unwired means no probe, no SMTP handshake at all.
      expect(verifyTransportMock).not.toHaveBeenCalled();
    });

    it("rejects with TOO_MANY_REQUESTS when the caller is over its budget (no SMTP call)", async () => {
      verifyTransportMock.mockResolvedValue(true);
      const client = call({ limitVerifyEmailTransport: async () => false });

      await expect(client.verifyEmailTransport()).rejects.toSatisfy((err: ORPCError) => {
        expect(err).toBeInstanceOf(ORPCError);
        expect(err.code).toBe("TOO_MANY_REQUESTS");
        return true;
      });
      expect(verifyTransportMock).not.toHaveBeenCalled();
    });
  });
});
