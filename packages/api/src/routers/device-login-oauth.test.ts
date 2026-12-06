import { createRouterClient } from "@orpc/server";
import type { Session } from "@ws-model-proxy/auth";
import { describe, expect, it, vi } from "vitest";
import {
  BASE,
  DEVICE_GRANT_TYPE,
  fixture,
  MODEL_CLIENT_ID,
  MODEL_SCOPES,
  state,
} from "../../../auth/src/model-login.test-helper";
import type { Context } from "../context";

vi.mock("@ws-model-proxy/auth", () => ({ auth: { api: {} } }));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: async () => false,
  invalidateForceTwoFactorPolicyCache: () => undefined,
}));

// Load after the shared fixture has registered its memory database mock.
const { default: prisma } = await import("@ws-model-proxy/db");
const { deviceLoginRouter } = await import("./device-login");

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("device approval and provider exchange binding", () => {
  it("withholds redemption until the approval and grant commit, then concurrent redemptions issue once for that grant", async () => {
    const f = await fixture();
    const user = state.memory.user![0]!;
    const session = state.memory.session![0]!;
    const context = {
      session: { user, session } as unknown as Session,
      auth: {
        kind: "cookie_session",
        userId: String(user.id),
        sessionId: String(session.id),
        csrfVerified: true,
      },
      services: { limitDeviceLogin: async () => true },
    } satisfies Context;
    const api = createRouterClient(deviceLoginRouter, { context });
    const codeResponse = await f.form("device/code", {
      client_id: MODEL_CLIENT_ID,
      scope: MODEL_SCOPES.join(" "),
      resource: `${BASE}/v1`,
      machine_name: "device-machine",
    });
    const code = (await codeResponse.json()) as { device_code: string; user_code: string };
    expect(codeResponse.status).toBe(200);
    await api.lookup({ userCode: code.user_code });
    const row = state.memory.deviceCode![0]!;
    expect(row.userId).toBe(user.id);
    const ready = deferred();
    const commit = deferred();
    vi.mocked(prisma.$transaction).mockImplementationOnce((async (
      work: (tx: unknown) => Promise<unknown>,
    ) => {
      const pending = { ...row };
      const grants: Record<string, unknown>[] = [];
      const tx = {
        ...prisma,
        deviceCode: {
          ...prisma.deviceCode,
          findFirst: async () => ({ ...pending }),
          updateMany: async () => {
            pending.status = "approved";
            return { count: 1 };
          },
        },
        apiKey: {
          ...prisma.apiKey,
          create: async ({ data }: { data: Record<string, unknown> }) => {
            const grant = {
              id: "approved-device-grant",
              oauthIssuedAt: null,
              revokedAt: null,
              ...data,
            };
            grants.push(grant);
            return grant;
          },
        },
      };
      const result = await work(tx);
      ready.resolve();
      await commit.promise;
      Object.assign(row, pending);
      state.grants.push(...grants);
      return result;
    }) as never);
    const approval = api.approve({ userCode: code.user_code, poolIds: null, expiresInDays: 90 });
    await ready.promise;
    const body = {
      client_id: MODEL_CLIENT_ID,
      grant_type: DEVICE_GRANT_TYPE,
      device_code: code.device_code,
    };
    expect(await (await f.form("oauth2/token", body)).json()).toMatchObject({
      error: "authorization_pending",
    });
    expect(state.grants).toHaveLength(0);
    expect(state.memory.oauthRefreshToken).toHaveLength(0);
    commit.resolve();
    await approval;
    row.lastPolledAt = new Date(Date.now() - 6000);
    const attempts = await Promise.all([
      f.form("oauth2/token", body),
      f.form("oauth2/token", body),
    ]);
    expect(attempts.filter((response) => response.status === 200)).toHaveLength(1);
    const issued = (await attempts.find((response) => response.status === 200)!.json()) as {
      access_token: string;
    };
    const payload = JSON.parse(
      Buffer.from(issued.access_token.split(".")[1]!, "base64url").toString(),
    );
    expect(payload).toMatchObject({
      sub: user.id,
      wsmp_model_grant: "approved-device-grant",
      aud: `${BASE}/v1`,
    });
    expect(state.grants).toHaveLength(1);
    expect(state.grants[0]).toMatchObject({
      oauthBinding: `device:${row.id}`,
      machineName: "device-machine",
    });
    expect(state.memory.oauthRefreshToken).toHaveLength(1);
    expect(state.memory.oauthRefreshToken![0]?.referenceId).toBe(`device:${row.id}`);
  });
});
