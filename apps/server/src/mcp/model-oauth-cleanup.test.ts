import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  fixture,
  MODEL_CLIENT_ID,
  REDIRECT,
  state,
  VERIFIER,
} from "../../../../packages/auth/src/model-login.test-helper";

const { default: prisma } = await import("@ws-model-proxy/db");
const { modelRevocationMarkerId, onModelGrantRevoked, requestModelGrantRevocation } = await import(
  "@ws-model-proxy/auth/model-grant"
);
const { OAUTH_CLEANUP_AUDIT_GRACE_MS, sweepExpiredOAuthArtifacts } = await import(
  "./oauth-cleanup"
);

afterEach(() => vi.restoreAllMocks());

it("durably marks a failed replay tombstone and sweeps it even with a live refresh token", async () => {
  const f = await fixture();
  const tokens = await f.login();
  const grant = state.grants[0]!;
  const context = await f.auth.$context;
  const logged = vi.spyOn(context.logger, "error");
  const failure = new Error("secret-database-detail");
  const transaction = vi.mocked(prisma.$transaction);
  transaction
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(failure);
  transaction.mockClear();
  const ended = vi.fn();
  const unsubscribe = onModelGrantRevoked(ended);
  try {
    const replay = await f.form("oauth2/token", {
      grant_type: "authorization_code",
      client_id: MODEL_CLIENT_ID,
      code: tokens.authorizationCode!,
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT,
    });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });
    expect(transaction).toHaveBeenCalledTimes(3);
    expect(grant.revokedAt).toBeNull();
    expect(ended).not.toHaveBeenCalled();
    expect(state.memory.oauthRefreshToken).toHaveLength(1);
    expect(state.memory.oauthRefreshToken![0]).toMatchObject({
      authorizationCodeId: createHash("sha256")
        .update(tokens.authorizationCode!)
        .digest("base64url"),
    });
    expect(logged).toHaveBeenCalledWith("Model authorization code replay revocation failed");
    // Upstream also logs the thrown Error: neither log may contain DB details.
    expect(JSON.stringify(logged.mock.calls)).not.toContain("secret-database-detail");
    for (const call of logged.mock.calls)
      for (const value of call)
        if (value instanceof Error) expect(value.message).not.toContain("secret-database-detail");
    expect(
      state.memory.verification!.filter(
        (row) => row.id === modelRevocationMarkerId(String(grant.oauthBinding)),
      ),
    ).toHaveLength(1);
    expect(state.memory.verification).toContainEqual(
      expect.objectContaining({
        id: modelRevocationMarkerId(String(grant.oauthBinding)),
        expiresAt: grant.expiresAt,
      }),
    );
    expect(
      logged.mock.calls.find(
        ([message]) => message === "Model authorization code replay revocation failed",
      ),
    ).toEqual(["Model authorization code replay revocation failed"]);
    // Still recent, with a refresh token that could live another 30 days.
    await sweepExpiredOAuthArtifacts();
    expect(grant.revokedAt).toBeInstanceOf(Date);
    expect(state.memory.oauthRefreshToken).toHaveLength(0);
    expect(
      state.memory.verification!.some(
        (row) => row.id === modelRevocationMarkerId(String(grant.oauthBinding)),
      ),
    ).toBe(false);
    expect(ended).toHaveBeenCalledExactlyOnceWith({ userId: grant.userId, apiKeyId: grant.id });
  } finally {
    unsubscribe();
  }
});

it("sweeps issued grants with missing, expired or revoked refresh tokens and preserves live, retryable, unissued and recent grants", async () => {
  const f = await fixture();
  const cases = ["missing", "expired", "revoked", "live", "retryable", "unissued", "recent", "key"];
  const now = new Date();
  for (const kind of cases) {
    await f.login();
    const grant = state.grants.at(-1)!;
    grant.id = kind;
    grant.oauthIssuedAt = new Date(now.getTime() - OAUTH_CLEANUP_AUDIT_GRACE_MS - 1000);
    const refresh = state.memory.oauthRefreshToken!.at(-1)!;
    if (kind === "missing") state.memory.oauthRefreshToken!.pop();
    if (kind === "expired") refresh.expiresAt = new Date(now.getTime() - 1000);
    if (kind === "revoked" || kind === "retryable") refresh.revoked = new Date();
    if (kind === "retryable") refresh.rotationReplayExpiresAt = new Date(now.getTime() + 30_000);
    if (kind === "unissued") grant.oauthIssuedAt = null;
    if (kind === "recent") {
      grant.oauthIssuedAt = now;
      state.memory.oauthRefreshToken!.pop();
    }
    if (kind === "key") {
      grant.kind = "KEY";
      state.memory.oauthRefreshToken!.pop();
    }
  }
  const ended = vi.fn();
  const unsubscribe = onModelGrantRevoked(ended);
  try {
    vi.mocked(prisma.$transaction).mockClear();
    await sweepExpiredOAuthArtifacts({ now });
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    expect(state.grants.filter((grant) => grant.revokedAt).map((grant) => grant.id)).toEqual([
      "missing",
      "expired",
      "revoked",
    ]);
    expect(ended).toHaveBeenCalledTimes(3);
    await sweepExpiredOAuthArtifacts({ now });
    expect(ended).toHaveBeenCalledTimes(3);
  } finally {
    unsubscribe();
  }
});

it("logs one failed grant without stopping other revocations or later cleanup phases", async () => {
  const f = await fixture();
  await f.login();
  await f.login();
  for (const grant of state.grants)
    await requestModelGrantRevocation({
      oauthBinding: String(grant.oauthBinding),
      expiresAt: grant.expiresAt as Date,
    });
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.mocked(prisma.$transaction).mockRejectedValueOnce(new Error("secret-database-detail"));
  vi.mocked(prisma.oauthClientAssertion.findMany).mockClear();
  vi.mocked(prisma.verification.findMany).mockClear();
  await sweepExpiredOAuthArtifacts();
  expect(state.grants[0]!.revokedAt).toBeNull();
  expect(state.grants[1]!.revokedAt).toBeInstanceOf(Date);
  expect(logged).toHaveBeenCalledExactlyOnceWith("[oauth-cleanup] model grant revocation failed");
  expect(prisma.oauthClientAssertion.findMany).toHaveBeenCalled();
  expect(prisma.verification.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        identifier: expect.objectContaining({ startsWith: "dpop-proof:" }),
      }),
    }),
  );
  expect(prisma.verification.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        value: expect.objectContaining({ contains: '"type":"authorization_code"' }),
      }),
    }),
  );
  await sweepExpiredOAuthArtifacts();
  expect(state.grants[0]!.revokedAt).toBeInstanceOf(Date);
});

it("retains the refresh family if the durable revocation marker cannot be written", async () => {
  const f = await fixture();
  const tokens = await f.login();
  const write = vi.mocked(prisma.verification.upsert);
  for (let attempt = 0; attempt < 3; attempt++)
    write.mockRejectedValueOnce(new Error("secret-database-detail"));
  vi.mocked(prisma.$transaction).mockClear();
  const response = await f.form("oauth2/token", {
    grant_type: "authorization_code",
    client_id: MODEL_CLIENT_ID,
    code: tokens.authorizationCode!,
    code_verifier: VERIFIER,
    redirect_uri: REDIRECT,
  });
  expect(response.status).toBe(400);
  expect(state.memory.oauthRefreshToken).toHaveLength(1);
  expect(state.grants[0]!.revokedAt).toBeNull();
  expect(prisma.$transaction).not.toHaveBeenCalled();
});
