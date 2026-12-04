import { expect, it, vi } from "vitest";

vi.mock("@ws-model-proxy/db", () => ({ default: {} }));
vi.mock("@ws-model-proxy/env/shared", () => ({ env: { NODE_ENV: "test" } }));

import { requestUserDeletion } from "@ws-model-proxy/db/parent-deletion";

it("tombstones model grants and deletes their tokens/codes inside the deletion-mark transaction", async () => {
  const tx = {
    $queryRaw: vi.fn(async (query: TemplateStringsArray) =>
      query.join("").includes('UPDATE "user"')
        ? [{ generation: "deletion" }]
        : [{ acquired: true }],
    ),
    session: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    apiKey: { updateMany: vi.fn(async () => ({ count: 1 })) },
    oauthAccessToken: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    oauthRefreshToken: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    oauthConsent: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    deviceCode: { deleteMany: vi.fn(async () => ({ count: 1 })) },
  };
  const db = {
    $transaction: vi.fn(async (work: (transaction: typeof tx) => Promise<unknown>) => work(tx)),
  };
  expect(
    await requestUserDeletion(db as unknown as Parameters<typeof requestUserDeletion>[0], "user"),
  ).toMatchObject({ generation: "deletion" });
  expect(tx.apiKey.updateMany).toHaveBeenCalledWith({
    where: { userId: "user", kind: "OAUTH", revokedAt: null },
    data: { revokedAt: expect.any(Date) },
  });
  for (const table of [tx.oauthAccessToken, tx.oauthRefreshToken, tx.oauthConsent])
    expect(table.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user", clientId: "cockpit-code" },
    });
  expect(tx.deviceCode.deleteMany).toHaveBeenCalledWith({ where: { userId: "user" } });
  expect(db.$transaction).toHaveBeenCalledOnce();
});
