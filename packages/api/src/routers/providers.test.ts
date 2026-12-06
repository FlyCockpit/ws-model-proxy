import { createRouterClient, ORPCError } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type DeepMockProxy, mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";

vi.mock("@ws-model-proxy/db", async () => {
  const actual = await vi.importActual<typeof import("../../../db/prisma/generated/client")>(
    "../../../db/prisma/generated/client",
  );
  return { default: mockDeep<PrismaClient>(), Prisma: actual.Prisma };
});
const fenceLog = vi.hoisted(() => ({ held: [] as string[] }));
vi.mock("@ws-model-proxy/db/capacity-lock-order", async (importOriginal) => {
  const real = await importOriginal<typeof import("@ws-model-proxy/db/capacity-lock-order")>();
  return {
    ...real,
    acquireFences: vi.fn(async (_tx: unknown, requested: Iterable<string>) => {
      fenceLog.held.push(...requested);
      return true;
    }),
    runCapacityOrderedTransaction: vi.fn(
      (db: { $transaction: (work: unknown) => unknown }, work: (tx: unknown) => unknown) =>
        db.$transaction(work),
    ),
  };
});
// The revision-correct spend reads (their SQL runs on real Postgres in
// integration/spend-flows.postgres.integration.test.ts).
const spend = vi.hoisted(() => ({
  providerAccountSpend: vi.fn(),
  providerAccountSpendCurrencies: vi.fn(),
}));
vi.mock("@ws-model-proxy/db/spend", () => spend);
// The OpenRouter catalog (a keyless outbound fetch): disabled unless a test lists models.
const catalog = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../lib/provider-catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/provider-catalog")>()),
  createProviderCatalog: () => ({ get: catalog.get, reset: () => undefined }),
}));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: vi.fn(async () => false),
}));
vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    WMP_PUBLIC_PROVIDER_EGRESS_ENABLED: false,
    WMP_PROVIDER_ALLOW_PRIVATE_NETWORKS: false,
    // v1 is active; v0 is a retired key that stored keys may still be sealed with.
    WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS: `v1:${Buffer.alloc(32, 7).toString("base64")},v0:${Buffer.alloc(32, 3).toString("base64")}`,
  },
}));

import prisma, { Prisma } from "@ws-model-proxy/db";
import type { CallerAuth } from "../contracts/auth-context";
import {
  encryptProviderCredential,
  parseProviderCredentialKeyring,
} from "../lib/provider-credential-crypto";
import { CALLERS, contextFor, OWNER } from "./lane-c-test-helpers";
import { providersRouter } from "./providers";

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
const SECRET = "sk-or-v1-supersecretvalue-WXYZ";

function client(auth: CallerAuth = CALLERS.person()) {
  return createRouterClient(providersRouter, { context: contextFor(auth) });
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ORPCError) return error.code;
    throw error;
  }
  return undefined;
}

function accountRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "acc-1",
    providerType: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    authType: "BEARER",
    enabled: false,
    allowDataCollection: false,
    health: "UNKNOWN",
    healthCheckedAt: null,
    createdAt: new Date("2026-10-01T00:00:00Z"),
    CurrentCredential: { id: "cred-1", status: "ACTIVE", displaySuffix: "WXYZ", lastUsedAt: null },
    SpendCap: null,
    ...overrides,
  };
}

function usage(spentThisMonth: string, reservedNow: string) {
  return {
    spentThisMonth: new Prisma.Decimal(spentThisMonth),
    reservedNow: new Prisma.Decimal(reservedNow),
  };
}

beforeEach(() => {
  mockReset(db);
  fenceLog.held.length = 0;
  db.$transaction.mockImplementation(((work: (tx: PrismaClient) => unknown) => work(db)) as never);
  spend.providerAccountSpend.mockResolvedValue(usage("0", "0"));
  spend.providerAccountSpendCurrencies.mockResolvedValue([]);
  catalog.get.mockResolvedValue({ status: "disabled", reason: "EXTERNAL_PROVIDERS_DISABLED" });
  db.providerAccount.findUniqueOrThrow.mockResolvedValue({
    currentCredentialId: "cred-1",
    baseUrl: "https://openrouter.ai/api/v1",
    endpointVersion: 1,
    label: "OpenRouter",
  } as never);
  db.spendCap.findUnique.mockResolvedValue(null);
  // Live and unchanged under the owner fence.
  db.providerAccount.count.mockResolvedValue(1);
  db.providerModel.count.mockResolvedValue(1);
  db.providerCredential.count.mockResolvedValue(1);
  db.providerPricingVersion.count.mockResolvedValue(1);
});

const READ_AGENT: CallerAuth = {
  kind: "agent_token",
  userId: OWNER,
  agentTokenId: "tok-r",
  access: { scopes: ["read"], nodeIds: null },
};
const API_KEY: CallerAuth = { kind: "api_key", userId: OWNER, apiKeyId: "key-1" };

/** Every write: provider keys and cloud spend are human-only. */
const HUMAN_ONLY: ReadonlyArray<[string, (c: ReturnType<typeof client>) => Promise<unknown>]> = [
  [
    "accounts.create",
    (c) =>
      c.accounts.create({
        providerType: "openrouter",
        label: "x",
        baseUrl: "https://openrouter.ai/api/v1",
        authType: "BEARER",
        secret: SECRET,
      }),
  ],
  ["accounts.update", (c) => c.accounts.update({ accountId: "acc-1", label: "y" })],
  ["accounts.delete", (c) => c.accounts.delete({ accountId: "acc-1" })],
  ["accounts.setEnabled", (c) => c.accounts.setEnabled({ accountId: "acc-1", enabled: true })],
  [
    "accounts.setDataCollection",
    (c) => c.accounts.setDataCollection({ accountId: "acc-1", allow: true }),
  ],
  ["credentials.replace", (c) => c.credentials.replace({ accountId: "acc-1", secret: SECRET })],
  ["credentials.revoke", (c) => c.credentials.revoke({ credentialId: "cred-1" })],
  ["credentials.test", (c) => c.credentials.test({ accountId: "acc-1" })],
  ["credentials.reencrypt", (c) => c.credentials.reencrypt({})],
  [
    "models.create",
    (c) => c.models.create({ accountId: "acc-1", upstreamModelId: "m", type: "LLM" }),
  ],
  ["models.update", (c) => c.models.update({ modelId: "pm-1", enabled: true })],
  ["models.delete", (c) => c.models.delete({ modelId: "pm-1" })],
  ["pricing.create", (c) => c.pricing.create({ modelId: "pm-1", currency: "USD", pricing: {} })],
  ["pricing.activate", (c) => c.pricing.activate({ versionId: "pv-1" })],
  ["pricing.retire", (c) => c.pricing.retire({ versionId: "pv-1" })],
  ["pricing.delete", (c) => c.pricing.delete({ versionId: "pv-1" })],
  ["spendCaps.set", (c) => c.spendCaps.set({ accountId: "acc-1", monthlyLimit: "25" })],
  ["spendCaps.clear", (c) => c.spendCaps.clear({ accountId: "acc-1" })],
];

describe("provider keys and cloud spend are human-only", () => {
  for (const [label, auth] of [
    ["a Full agent token", CALLERS.fullAgent()],
    ["a Read-only agent token", READ_AGENT],
    ["an OAuth access token", CALLERS.oauthAgent()],
    ["an API key", API_KEY],
    ["a cookie without the CSRF header", CALLERS.cookieWithoutCsrf()],
  ] as const)
    it(`refuses ${label} on every write, before touching the database`, async () => {
      for (const [name, call] of HUMAN_ONLY)
        expect(await codeOf(call(client(auth))), name).toBe("FORBIDDEN");
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.providerAccount.findFirst).not.toHaveBeenCalled();
      expect(db.providerCredential.findFirst).not.toHaveBeenCalled();
      expect(db.spendCap.create).not.toHaveBeenCalled();
      expect(fenceLog.held).toEqual([]);
    });

  it("lets agents read accounts and models without any secret", async () => {
    db.providerAccount.findMany.mockResolvedValue([accountRow()] as never);
    const { accounts } = await client(CALLERS.fullAgent()).accounts.list();
    expect(accounts[0]?.credential).toEqual({
      id: "cred-1",
      status: "ACTIVE",
      displaySuffix: "WXYZ",
      lastUsedAt: null,
    });
    expect(JSON.stringify(accounts)).not.toContain("supersecret");
    const select = db.providerAccount.findMany.mock.calls[0]?.[0]?.select as Record<
      string,
      unknown
    >;
    expect(JSON.stringify(select)).not.toMatch(/ciphertext|nonce|authTag/);
  });
});

describe("providers (a person)", () => {
  it("creates a disabled account with an encrypted key and its endpoint identity", async () => {
    db.providerAccount.create.mockResolvedValue({ id: "acc-1", authType: "BEARER" } as never);
    db.providerCredential.create.mockResolvedValue({ id: "cred-1" } as never);
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    const view = await client().accounts.create({
      providerType: "openrouter",
      label: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1/",
      authType: "BEARER",
      secret: SECRET,
    });
    expect(db.providerAccount.create.mock.calls[0]?.[0]?.data).toMatchObject({
      enabled: false,
      baseUrl: "https://openrouter.ai/api/v1",
      endpointIdentity: "https://openrouter.ai/api/v1",
      endpointVersion: 1,
    });
    const sealed = db.providerCredential.create.mock.calls[0]?.[0]?.data as {
      ciphertext: Uint8Array;
      displaySuffix: string;
    };
    expect(Buffer.from(sealed.ciphertext).toString("utf8")).not.toContain("supersecret");
    expect(sealed.displaySuffix).toBe("WXYZ");
    expect(fenceLog.held).toEqual(["00:owner:owner-1"]);
    expect(view.enabled).toBe(false);
  });

  it("refuses a private base URL", async () => {
    expect(
      await codeOf(
        client().accounts.create({
          providerType: "generic",
          label: "local",
          baseUrl: "https://127.0.0.1/v1",
          authType: "API_KEY",
          secret: SECRET,
        }),
      ),
    ).toBe("BAD_REQUEST");
    expect(db.providerAccount.create).not.toHaveBeenCalled();
  });

  it("will not turn on an account without a key", async () => {
    db.providerAccount.findFirst.mockResolvedValue(
      accountRow({ CurrentCredential: null }) as never,
    );
    db.providerAccount.findUniqueOrThrow.mockResolvedValue({ currentCredentialId: null } as never);
    expect(await codeOf(client().accounts.setEnabled({ accountId: "acc-1", enabled: true }))).toBe(
      "BAD_REQUEST",
    );
  });

  it("a cap change bumps its version under the account's spend fence", async () => {
    db.providerAccount.findFirst.mockResolvedValue(
      accountRow({ SpendCap: { id: "cap-1", monthlyLimit: "10", currency: "USD" } }) as never,
    );
    db.spendCap.findUnique.mockResolvedValue({ id: "cap-1", version: 3, currency: "USD" } as never);
    spend.providerAccountSpend.mockResolvedValue(usage("1.5", "0.25"));
    const view = await client().spendCaps.set({ accountId: "acc-1", monthlyLimit: "25" });
    expect(db.spendCap.update.mock.calls[0]?.[0]?.data).toEqual({
      monthlyLimit: "25",
      currency: "USD",
      version: 4,
    });
    // The cap subject's fence: every cloud admission on the account holds it.
    expect(fenceLog.held).toEqual([
      "00:owner:owner-1",
      "04:spend-account:acc-1",
      "04:spend-cap:cap-1",
    ]);
    // The view reads the revision-correct month (settled and reserved apart).
    expect(spend.providerAccountSpend).toHaveBeenLastCalledWith(prisma, {
      providerAccountId: "acc-1",
      currency: "USD",
    });
    expect(view).toEqual({
      monthlyLimit: "10",
      currency: "USD",
      spentThisMonth: "1.5",
      reservedNow: "0.25",
    });
  });

  it("a cap names only the currency the account has spent in this month", async () => {
    db.providerAccount.findFirst.mockResolvedValue(
      accountRow({ SpendCap: { id: "cap-1", monthlyLimit: "10", currency: "USD" } }) as never,
    );
    db.spendCap.findUnique.mockResolvedValue({ id: "cap-1", version: 3, currency: "USD" } as never);
    spend.providerAccountSpendCurrencies.mockResolvedValue(["USD"]);
    const refused = await client()
      .spendCaps.set({ accountId: "acc-1", monthlyLimit: "25", currency: "EUR" })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ORPCError);
    expect((refused as ORPCError<string, { reason: string }>).data).toMatchObject({
      reason: "cap_currency_has_spend",
    });
    // Read inside the fenced transaction.
    expect(spend.providerAccountSpendCurrencies).toHaveBeenLastCalledWith(db, {
      providerAccountId: "acc-1",
    });
    expect(db.spendCap.update).not.toHaveBeenCalled();

    // No spend this month: the currency changes.
    spend.providerAccountSpendCurrencies.mockResolvedValue([]);
    await client().spendCaps.set({ accountId: "acc-1", monthlyLimit: "25", currency: "EUR" });
    expect(db.spendCap.update.mock.calls[0]?.[0]?.data).toMatchObject({ currency: "EUR" });
  });

  it("a first cap (or one set again after a clear) is refused in another currency", async () => {
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    db.spendCap.findUnique.mockResolvedValue(null);
    spend.providerAccountSpendCurrencies.mockResolvedValue(["EUR"]);
    // Omitted currency on a new cap is USD.
    await expect(
      client().spendCaps.set({ accountId: "acc-1", monthlyLimit: "25" }),
    ).rejects.toMatchObject({ data: { reason: "cap_currency_has_spend" } });
    expect(db.spendCap.create).not.toHaveBeenCalled();
    await client().spendCaps.set({ accountId: "acc-1", monthlyLimit: "25", currency: "EUR" });
    expect(db.spendCap.create.mock.calls[0]?.[0]?.data).toMatchObject({ currency: "EUR" });
  });

  it("a limit-only edit keeps the cap's currency", async () => {
    db.providerAccount.findFirst.mockResolvedValue(
      accountRow({ SpendCap: { id: "cap-1", monthlyLimit: "10", currency: "EUR" } }) as never,
    );
    db.spendCap.findUnique.mockResolvedValue({ id: "cap-1", version: 3, currency: "EUR" } as never);
    spend.providerAccountSpendCurrencies.mockResolvedValue(["EUR"]);
    await client().spendCaps.set({ accountId: "acc-1", monthlyLimit: "25" });
    expect(db.spendCap.update.mock.calls[0]?.[0]?.data).toEqual({
      monthlyLimit: "25",
      currency: "EUR",
      version: 4,
    });
  });

  it("clearing a cap takes the account's spend fence", async () => {
    db.providerAccount.findFirst.mockResolvedValue(
      accountRow({ SpendCap: { id: "cap-1", monthlyLimit: "10", currency: "USD" } }) as never,
    );
    db.spendCap.deleteMany.mockResolvedValue({ count: 1 });
    await client().spendCaps.clear({ accountId: "acc-1" });
    expect(db.spendCap.deleteMany).toHaveBeenCalledWith({ where: { id: "cap-1" } });
    expect(fenceLog.held).toEqual([
      "00:owner:owner-1",
      "04:spend-account:acc-1",
      "04:spend-cap:cap-1",
    ]);
  });

  it("replacing a key revokes, creates, then marks the old one replaced", async () => {
    db.providerAccount.findFirst.mockResolvedValueOnce({
      id: "acc-1",
      authType: "BEARER",
      currentCredentialId: "cred-1",
    } as never);
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    await client().credentials.replace({ accountId: "acc-1", secret: SECRET });
    const created = db.providerCredential.create.mock.calls[0]?.[0]?.data as
      | { id: string }
      | undefined;
    const newId = created?.id;
    expect(db.providerCredential.updateMany.mock.calls[0]?.[0]?.data).toMatchObject({
      status: "REVOKED",
    });
    expect(db.providerCredential.update.mock.calls[0]?.[0]?.data).toMatchObject({
      status: "REPLACED",
      replacedById: newId,
      revokedAt: null,
    });
    expect(db.providerAccount.update.mock.calls[0]?.[0]?.data).toEqual({
      currentCredentialId: newId,
    });
  });

  it("another person's account is not found", async () => {
    db.providerAccount.findFirst.mockResolvedValue(null);
    expect(await codeOf(client().accounts.get({ accountId: "acc-x" }))).toBe("NOT_FOUND");
    expect(db.providerAccount.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      id: "acc-x",
      userId: OWNER,
      deletedAt: null,
    });
  });
});

describe("provider review follow-ups", () => {
  it("deleting an account reads its models under the owner fence", async () => {
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    // A model added (and put in a pool) after the request began is in the fenced read.
    db.providerModel.findMany.mockImplementation((async () => {
      expect(fenceLog.held).toEqual(["00:owner:owner-1"]);
      return [{ id: "pm-1" }, { id: "pm-new" }];
    }) as never);
    db.executionTarget.findMany.mockResolvedValue([{ id: "t-new" }] as never);
    // Renamed meanwhile: the deleted label is built from the label under the fence.
    db.providerAccount.findUniqueOrThrow.mockResolvedValue({ label: "Renamed" } as never);
    await client().accounts.delete({ accountId: "acc-1" });
    expect(db.poolMember.deleteMany).toHaveBeenCalledWith({
      where: { providerModelId: { in: ["pm-1", "pm-new"] } },
    });
    expect(db.providerAccount.update.mock.calls[0]?.[0]?.data).toMatchObject({
      label: "Renamed (deleted acc-1)",
    });
    expect(fenceLog.held).toEqual(["00:owner:owner-1", "06:capacity-policy:t-new"]);
  });

  it("refuses a negative cap and negative prices", async () => {
    expect(await codeOf(client().spendCaps.set({ accountId: "acc-1", monthlyLimit: "-1" }))).toBe(
      "BAD_REQUEST",
    );
    expect(
      await codeOf(
        client().pricing.create({
          modelId: "pm-1",
          currency: "USD",
          pricing: { input: "-1", output: "2" },
        }),
      ),
    ).toBe("BAD_REQUEST");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("stores prices in the shape billing reads and never reuses a version name", async () => {
    db.providerModel.findFirst.mockResolvedValue({
      id: "pm-1",
      providerAccountId: "acc-1",
    } as never);
    db.providerPricingVersion.findMany.mockResolvedValue([{ version: "v2" }] as never);
    db.providerPricingVersion.create.mockResolvedValue({
      id: "pv-3",
      providerModelId: "pm-1",
      version: "v3",
      status: "DRAFT",
      currency: "USD",
      confidence: "CALCULATED",
      pricing: { ratesPerMillion: { input: "0.5", output: "1.5" } },
      effectiveAt: new Date("2026-10-01T00:00:00Z"),
      activatedAt: null,
      retiredAt: null,
    } as never);
    const view = await client().pricing.create({
      modelId: "pm-1",
      currency: "USD",
      pricing: { input: "0.5", output: "1.5" },
    });
    expect(db.providerPricingVersion.create.mock.calls[0]?.[0]?.data).toMatchObject({
      version: "v3",
      pricing: { ratesPerMillion: { input: "0.5", output: "1.5" } },
      chargeRules: expect.objectContaining({ unknownCategories: "FAIL_CLOSED" }),
    });
    expect(view.pricing).toEqual({ input: "0.5", output: "1.5" });
  });

  it("a future price retires the current one only when it starts", async () => {
    const start = new Date(Date.now() + 86_400_000);
    db.providerPricingVersion.findFirst
      .mockResolvedValueOnce({
        id: "pv-2",
        providerModelId: "pm-1",
        effectiveAt: start,
      } as never)
      .mockResolvedValueOnce(null);
    db.providerPricingVersion.update.mockResolvedValue({
      id: "pv-2",
      providerModelId: "pm-1",
      version: "v2",
      status: "ACTIVE",
      currency: "USD",
      confidence: "CALCULATED",
      pricing: {},
      effectiveAt: start,
      activatedAt: new Date(),
      retiredAt: null,
    } as never);
    await client().pricing.activate({ versionId: "pv-2" });
    expect(db.providerPricingVersion.updateMany.mock.calls[0]?.[0]?.data).toEqual({
      status: "RETIRED",
      retiredAt: start,
    });
    expect(fenceLog.held).toEqual(["00:owner:owner-1", "05:provider-pricing:owner-1:pm-1"]);
  });

  it("a duplicate label on rename is a conflict, not a crash", async () => {
    db.providerAccount.findFirst.mockResolvedValue({
      id: "acc-1",
      baseUrl: "https://openrouter.ai/api/v1",
      endpointVersion: 1,
    } as never);
    db.$transaction.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
    expect(await codeOf(client().accounts.update({ accountId: "acc-1", label: "Taken" }))).toBe(
      "CONFLICT",
    );
  });

  it("a base URL change bumps the endpoint version read under the fence", async () => {
    db.providerAccount.findFirst.mockResolvedValueOnce({
      id: "acc-1",
      baseUrl: "https://a.example.com/v1",
      endpointVersion: 1,
    } as never);
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    db.providerAccount.findUniqueOrThrow.mockResolvedValue({
      baseUrl: "https://a.example.com/v1",
      endpointVersion: 4,
    } as never);
    await client().accounts.update({ accountId: "acc-1", baseUrl: "https://b.example.com/v1" });
    expect(db.providerAccount.update.mock.calls[0]?.[0]?.data).toEqual({
      baseUrl: "https://b.example.com/v1",
      endpointIdentity: "https://b.example.com/v1",
      endpointVersion: 5,
    });
  });

  it("re-adding a deleted model restores its row", async () => {
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    db.providerModel.findFirst.mockResolvedValue({ id: "pm-old", type: "LLM" } as never);
    db.providerModel.findUniqueOrThrow.mockResolvedValue({
      id: "pm-old",
      providerAccountId: "acc-1",
      upstreamModelId: "m",
      displayName: null,
      type: "LLM",
      enabled: false,
      health: "UNKNOWN",
      contextWindow: null,
      maxOutputTokens: null,
      nativeCapabilities: null,
      Account: { providerType: "openrouter" },
      PricingVersions: [],
    } as never);
    const view = await client().models.create({
      accountId: "acc-1",
      upstreamModelId: "m",
      type: "LLM",
    });
    expect(db.providerModel.create).not.toHaveBeenCalled();
    expect(db.providerModel.update.mock.calls[0]?.[0]?.data).toMatchObject({ deletedAt: null });
    expect(view.id).toBe("pm-old");
    // A restored model keeps (or gets) its execution target.
    expect(db.executionTarget.createMany).toHaveBeenCalledWith({
      data: [{ userId: "owner-1", kind: "PROVIDER_MODEL", providerModelId: "pm-old" }],
      skipDuplicates: true,
    });
  });

  it("creates a model's execution target in the same fenced transaction", async () => {
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    db.providerModel.findFirst.mockResolvedValue(null);
    db.providerModel.create.mockResolvedValue({ id: "pm-new" } as never);
    db.providerModel.findUniqueOrThrow.mockResolvedValue({
      id: "pm-new",
      providerAccountId: "acc-1",
      upstreamModelId: "m",
      displayName: null,
      type: "LLM",
      enabled: false,
      health: "UNKNOWN",
      contextWindow: null,
      maxOutputTokens: null,
      nativeCapabilities: null,
      Account: { providerType: "openrouter" },
      PricingVersions: [],
    } as never);
    let fencedWhenTargetCreated: string[] = [];
    db.executionTarget.createMany.mockImplementation((() => {
      fencedWhenTargetCreated = [...fenceLog.held];
      return Promise.resolve({ count: 1 });
    }) as never);
    await client().models.create({ accountId: "acc-1", upstreamModelId: "m", type: "LLM" });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.executionTarget.createMany).toHaveBeenCalledWith({
      data: [{ userId: "owner-1", kind: "PROVIDER_MODEL", providerModelId: "pm-new" }],
      skipDuplicates: true,
    });
    expect(fencedWhenTargetCreated).toEqual(["00:owner:owner-1"]);
  });

  function createdModel(overrides: Record<string, unknown> = {}) {
    db.providerModel.findFirst.mockResolvedValue(null);
    db.providerModel.create.mockResolvedValue({ id: "pm-new" } as never);
    db.providerModel.findUniqueOrThrow.mockImplementation((() =>
      Promise.resolve({
        id: "pm-new",
        providerAccountId: "acc-1",
        upstreamModelId: "m",
        displayName: null,
        type: "LLM",
        enabled: false,
        health: "UNKNOWN",
        contextWindow: null,
        maxOutputTokens: null,
        nativeCapabilities: db.providerModel.create.mock.calls[0]?.[0]?.data.nativeCapabilities,
        Account: { providerType: "openrouter" },
        PricingVersions: [],
        ...overrides,
      })) as never);
  }

  it("a model added through the product can serve: it is stored with its APIs (#BUG-1)", async () => {
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    createdModel();
    const view = await client().models.create({
      accountId: "acc-1",
      upstreamModelId: "anthropic/claude-haiku-5.5",
      type: "LLM",
    });
    const data = db.providerModel.create.mock.calls[0]?.[0]?.data;
    expect(data?.nativeCapabilities).toMatchObject({
      version: 4,
      protocol: "openai-compatible",
      surfaces: {
        openaiChatCompletions: { streaming: true, operations: ["create"] },
        anthropicMessages: { streaming: true, operations: ["create"] },
      },
    });
    expect(view.surfaces).toEqual(["OPENAI_CHAT_COMPLETIONS", "ANTHROPIC_MESSAGES"]);
    // Without the catalog nothing is priced or bounded on the owner's behalf.
    expect(db.providerPricingVersion.create).not.toHaveBeenCalled();
  });

  it("an OpenRouter model takes the catalog's features, limits and price (#BUG-2)", async () => {
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    db.providerPricingVersion.count.mockResolvedValue(0);
    createdModel();
    catalog.get.mockResolvedValue({
      status: "ok",
      stale: false,
      fetchedAt: new Date(),
      models: [
        {
          id: "deepseek/deepseek-v4.1-flash-1017",
          name: "DeepSeek",
          contextLength: 163_840,
          maxCompletionTokens: null,
          pricing: {
            prompt: "0.0000003",
            completion: "0.0000012",
            cacheRead: null,
            cacheWrite: null,
            reasoning: null,
            variable: false,
            tiers: [],
          },
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportsTools: true,
          supportsReasoning: true,
          supportsStructuredOutput: false,
          expirationDate: null,
          moderated: false,
          free: false,
        },
      ],
    });
    await client().models.create({
      accountId: "acc-1",
      upstreamModelId: "deepseek/deepseek-v4.1-flash-1017",
      type: "LLM",
    });
    const data = db.providerModel.create.mock.calls[0]?.[0]?.data;
    // The catalog lists no output limit for it: that one stays for the owner to set.
    expect(data).toMatchObject({ contextWindow: 163_840, maxOutputTokens: null });
    expect(data?.nativeCapabilities).toMatchObject({
      surfaces: {
        openaiChatCompletions: {
          tools: true,
          reasoning: true,
          structuredOutput: false,
          maxContextTokens: 163_840,
        },
      },
    });
    expect(db.providerPricingVersion.create).toHaveBeenCalledTimes(1);
    expect(db.providerPricingVersion.create.mock.calls[0]?.[0]?.data).toMatchObject({
      providerModelId: "pm-new",
      status: "ACTIVE",
      currency: "USD",
      pricing: {
        ratesPerMillion: {
          input: "0.3",
          output: "1.2",
          cacheRead: "0.3",
          cacheWrite: "0.3",
          reasoning: "1.2",
        },
      },
    });
  });

  it("an owner declares a model's APIs; a generic account speaks one protocol", async () => {
    db.providerAccount.findFirst.mockResolvedValue(
      accountRow({ providerType: "generic", baseUrl: "https://llm.example.test/v1" }) as never,
    );
    createdModel({ Account: { providerType: "generic" } });
    const view = await client().models.create({
      accountId: "acc-1",
      upstreamModelId: "claude",
      type: "LLM",
      surfaces: ["ANTHROPIC_MESSAGES"],
    });
    expect(db.providerModel.create.mock.calls[0]?.[0]?.data?.nativeCapabilities).toMatchObject({
      protocol: "anthropic-compatible",
      source: "declared",
    });
    expect(view.surfaces).toEqual(["ANTHROPIC_MESSAGES"]);
    db.providerModel.create.mockClear();
    expect(
      await codeOf(
        client().models.create({
          accountId: "acc-1",
          upstreamModelId: "mixed",
          type: "LLM",
          surfaces: ["ANTHROPIC_MESSAGES", "OPENAI_CHAT_COMPLETIONS"],
        }),
      ),
    ).toBe("BAD_REQUEST");
    expect(
      await codeOf(
        client().models.create({
          accountId: "acc-1",
          upstreamModelId: "embed",
          type: "EMBEDDINGS",
          surfaces: ["OPENAI_CHAT_COMPLETIONS"],
        }),
      ),
    ).toBe("BAD_REQUEST");
    expect(db.providerModel.create).not.toHaveBeenCalled();
  });

  it("changing a model's APIs rewrites its inventory", async () => {
    createdModel();
    db.providerModel.findFirst.mockResolvedValue({
      id: "pm-1",
      providerAccountId: "acc-1",
      type: "LLM",
      upstreamModelId: "openai/gpt-6-luna",
      Account: { providerType: "openrouter" },
    } as never);
    db.executionTarget.findMany.mockResolvedValue([] as never);
    await client().models.update({ modelId: "pm-1", surfaces: ["OPENAI_RESPONSES"] });
    const data = db.providerModel.update.mock.calls[0]?.[0]?.data as {
      nativeCapabilities?: { surfaces?: Record<string, unknown> };
    };
    expect(Object.keys(data.nativeCapabilities?.surfaces ?? {})).toEqual(["openaiResponses"]);
  });

  it("a language model turns on only with both limits known (it would refuse every request)", async () => {
    const model = (contextWindow: number | null, maxOutputTokens: number | null) =>
      db.providerModel.findFirst.mockResolvedValue({
        id: "pm-1",
        providerAccountId: "acc-1",
        type: "LLM",
        upstreamModelId: "vendor/model",
        contextWindow,
        maxOutputTokens,
        Account: { providerType: "generic" },
      } as never);
    model(32_768, null);
    expect(await codeOf(client().models.update({ modelId: "pm-1", enabled: true }))).toBe(
      "BAD_REQUEST",
    );
    model(null, 4_096);
    expect(await codeOf(client().models.update({ modelId: "pm-1", enabled: true }))).toBe(
      "BAD_REQUEST",
    );
    expect(db.providerModel.update).not.toHaveBeenCalled();
    // Setting the missing limit in the same edit is enough.
    createdModel({ Account: { providerType: "generic" } });
    model(null, 4_096);
    await client().models.update({ modelId: "pm-1", enabled: true, contextWindow: 32_768 });
    expect(db.providerModel.update).toHaveBeenCalledTimes(1);
  });

  it("refuses clearing limits on an already-enabled LLM and refuses duplicate equal-effectiveAt active prices", async () => {
    db.providerModel.findFirst.mockResolvedValue({
      id: "pm-1",
      providerAccountId: "acc-1",
      type: "LLM",
      enabled: true,
      upstreamModelId: "vendor/model",
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      Account: { providerType: "generic" },
    } as never);
    expect(await codeOf(client().models.update({ modelId: "pm-1", contextWindow: null }))).toBe(
      "BAD_REQUEST",
    );
    expect(db.providerModel.update).not.toHaveBeenCalled();

    const effectiveAt = new Date("2027-01-01T00:00:00.000Z");
    db.providerPricingVersion.findFirst
      .mockResolvedValueOnce({
        id: "pv-2",
        providerModelId: "pm-1",
        effectiveAt,
      } as never)
      .mockResolvedValueOnce({ id: "pv-1" } as never);
    db.providerModel.count.mockResolvedValue(1);
    db.providerPricingVersion.count.mockResolvedValue(1);
    expect(await codeOf(client().pricing.activate({ versionId: "pv-2" }))).toBe("CONFLICT");
    expect(db.providerPricingVersion.update).not.toHaveBeenCalled();
  });

  it("attempt rows name why a member was skipped or failed, not a plain outcome", async () => {
    const row = (id: string, terminalReason: string | null) => ({
      id,
      requestId: "rq",
      createdAt: new Date("2026-11-22T10:00:00Z"),
      state: "FAILED",
      providerModelId: "pm",
      httpStatusCode: null,
      errorClass: null,
      terminalReason,
    });
    db.attempt.findMany.mockResolvedValue([
      row("a1", "PRICING_UNAVAILABLE"),
      row("a2", "FAILED"),
      row("a3", null),
    ] as never);
    const page = await client().attempts.list({ limit: 10 });
    expect(page.items.map((item) => item.reason)).toEqual(["PRICING_UNAVAILABLE", null, null]);
    expect(page.items[0]).not.toHaveProperty("terminalReason");
  });

  it("usage rows show the provider's prompt and completion counts (cache and reasoning included)", async () => {
    // deepseek-v4.1-flash on OpenRouter: 36 prompt / 22 completion tokens, 18 of them reasoning.
    db.usageLedger.findMany.mockResolvedValue([
      {
        id: "use-1",
        createdAt: new Date("2026-11-22T10:00:00Z"),
        providerModelId: "model-1",
        poolId: "pool-1",
        inputTokens: 30n,
        outputTokens: 4n,
        cacheReadTokens: 6n,
        cacheWriteTokens: 0n,
        reasoningTokens: 18n,
        settledCost: new Prisma.Decimal("0.000013564"),
        currency: "USD",
        confidence: "REPORTED",
      },
      {
        id: "use-2",
        createdAt: new Date("2026-11-22T10:00:00Z"),
        providerModelId: "model-1",
        poolId: "pool-1",
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        settledCost: null,
        currency: null,
        confidence: "ESTIMATED",
      },
    ] as never);
    const page = await client().usage.list({ limit: 10 });
    expect(page.items[0]).toMatchObject({ inputTokens: 36, outputTokens: 22 });
    expect(page.items[1]).toMatchObject({ inputTokens: null, outputTokens: null });
  });

  describe("usage rows keep every token category on its side", () => {
    const ledgerRow = (
      tokens: Partial<Record<string, bigint | null>>,
      rawUsage: unknown = null,
    ) => ({
      id: "use-1",
      createdAt: new Date("2026-11-22T10:00:00Z"),
      providerModelId: "model-1",
      poolId: "pool-1",
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      toolTokens: null,
      additionalBillableTokens: null,
      additionalInputTokens: null,
      additionalOutputTokens: null,
      rawUsage,
      settledCost: new Prisma.Decimal("0.01"),
      currency: "USD",
      confidence: "REPORTED",
      ...tokens,
    });
    const shown = async (row: ReturnType<typeof ledgerRow>) => {
      db.usageLedger.findMany.mockResolvedValue([row] as never);
      const [item] = (await client().usage.list({ limit: 10 })).items;
      return { inputTokens: item?.inputTokens, outputTokens: item?.outputTokens };
    };
    // The pricing-test example: prompt 100 (20 cached, 5 audio), completion 50 (10 reasoning,
    // 3 audio, 4 accepted and 2 rejected prediction). The view once showed 95/41.
    const example = {
      inputTokens: 75n,
      cacheReadTokens: 20n,
      outputTokens: 31n,
      reasoningTokens: 10n,
      additionalBillableTokens: 14n,
    };
    const exampleRaw = {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 20, audio_tokens: 5 },
      completion_tokens_details: {
        reasoning_tokens: 10,
        audio_tokens: 3,
        accepted_prediction_tokens: 4,
        rejected_prediction_tokens: 2,
      },
    };

    it("shows the pricing-test example as the provider counted it", async () => {
      expect(
        await shown(
          ledgerRow(
            { ...example, additionalInputTokens: 5n, additionalOutputTokens: 9n },
            exampleRaw,
          ),
        ),
      ).toEqual({ inputTokens: 100, outputTokens: 50 });
    });

    it.each([
      ["cache read", { inputTokens: 93n, cacheReadTokens: 7n }, 100, 50],
      ["cache write", { inputTokens: 93n, cacheWriteTokens: 7n }, 100, 50],
      ["input audio", { inputTokens: 93n, additionalInputTokens: 7n }, 100, 50],
      ["reasoning", { outputTokens: 43n, reasoningTokens: 7n }, 100, 50],
      ["tool", { outputTokens: 43n, toolTokens: 7n }, 100, 50],
      ["output audio or prediction", { outputTokens: 43n, additionalOutputTokens: 7n }, 100, 50],
    ])("adds %s back to its side", async (_label, tokens, inputTokens, outputTokens) => {
      expect(await shown(ledgerRow({ inputTokens: 100n, outputTokens: 50n, ...tokens }))).toEqual({
        inputTokens,
        outputTokens,
      });
    });

    it("keeps a side unknown when only the other side was counted", async () => {
      // A partial observation (prompt and input audio only) records the output side as zero.
      expect(
        await shown(
          ledgerRow({ inputTokens: 18n, additionalInputTokens: 2n, additionalOutputTokens: 0n }),
        ),
      ).toEqual({ inputTokens: 20, outputTokens: null });
      expect(
        await shown(
          ledgerRow({ outputTokens: 9n, additionalInputTokens: 0n, additionalOutputTokens: 1n }),
        ),
      ).toEqual({ inputTokens: null, outputTokens: 10 });
      // A legacy row whose only known count is the additional total.
      expect(
        await shown(
          ledgerRow(
            { additionalBillableTokens: 3n },
            { prompt_tokens_details: { audio_tokens: 3 } },
          ),
        ),
      ).toEqual({ inputTokens: null, outputTokens: null });
    });

    it("attributes a row written before the split from its raw usage", async () => {
      expect(await shown(ledgerRow(example, exampleRaw))).toEqual({
        inputTokens: 100,
        outputTokens: 50,
      });
      // A merged observation list: only an observation consistent with the row's counters
      // counts (the first two report more input audio than the stored total).
      expect(
        await shown(
          ledgerRow({ inputTokens: 18n, outputTokens: 9n, additionalBillableTokens: 1n }, [
            [{ prompt_tokens_details: { audio_tokens: 9 } }],
            { input_tokens: 20, input_tokens_details: { audio_tokens: 2 } },
            { output_tokens: 10, output_tokens_details: { audio_tokens: 1 } },
          ]),
        ),
      ).toEqual({ inputTokens: 18, outputTokens: 10 });
      // Observations are stored de-duplicated (A, B, A on the wire is [A, B]): the one whose
      // prompt count matches the row supplied the total, whatever its position.
      const A = {
        prompt_tokens: 20,
        completion_tokens: 10,
        prompt_tokens_details: { audio_tokens: 2 },
        completion_tokens_details: { audio_tokens: 1 },
      };
      const B = {
        prompt_tokens: 20,
        completion_tokens: 10,
        prompt_tokens_details: { audio_tokens: 3 },
      };
      expect(
        await shown(
          ledgerRow({ inputTokens: 18n, outputTokens: 9n, additionalBillableTokens: 3n }, [A, B]),
        ),
      ).toEqual({ inputTokens: 20, outputTokens: 10 });
      // Only an observation whose mixed total equals the stored one can have supplied it.
      expect(
        await shown(
          ledgerRow({ inputTokens: 18n, outputTokens: 9n, additionalBillableTokens: 4n }, [
            A,
            {
              prompt_tokens: 21,
              completion_tokens: 10,
              prompt_tokens_details: { audio_tokens: 3 },
              completion_tokens_details: { audio_tokens: 1 },
            },
          ]),
        ),
      ).toEqual({ inputTokens: 21, outputTokens: 10 });
      // An observation without a prompt count cannot be checked against the row, so it is no
      // candidate (here B reports only completion counts).
      expect(
        await shown(
          ledgerRow({ inputTokens: 18n, outputTokens: 9n, additionalBillableTokens: 3n }, [
            A,
            { completion_tokens: 10, completion_tokens_details: { audio_tokens: 1 } },
          ]),
        ),
      ).toEqual({ inputTokens: 20, outputTokens: 10 });
      // The normalizer reads `input_tokens` before `prompt_tokens`; so does the attribution.
      expect(
        await shown(
          ledgerRow(
            { inputTokens: 18n, outputTokens: 10n, additionalBillableTokens: 2n },
            {
              input_tokens: 20,
              prompt_tokens: 100,
              completion_tokens: 10,
              prompt_tokens_details: { audio_tokens: 2 },
            },
          ),
        ),
      ).toEqual({ inputTokens: 20, outputTokens: 10 });
      // Candidates that disagree, none, no raw usage, or audio above the total: the whole
      // total counts as output, so the row's sum is never lost.
      expect(
        await shown(
          ledgerRow(
            {
              inputTokens: 18n,
              cacheWriteTokens: 1n,
              outputTokens: 9n,
              additionalBillableTokens: 3n,
            },
            // Both yield the stored total 3 and fit the prompt (one with the cache write).
            [
              {
                prompt_tokens: 20,
                prompt_tokens_details: { audio_tokens: 2 },
                completion_tokens_details: { audio_tokens: 1 },
              },
              {
                prompt_tokens: 20,
                prompt_tokens_details: { audio_tokens: 1 },
                completion_tokens_details: { audio_tokens: 2 },
              },
            ],
          ),
        ),
      ).toEqual({ inputTokens: 19, outputTokens: 12 });
      expect(await shown(ledgerRow({ ...example }, null))).toEqual({
        inputTokens: 95,
        outputTokens: 55,
      });
      expect(
        await shown(
          ledgerRow(
            { inputTokens: 10n, outputTokens: 5n, additionalBillableTokens: 2n },
            { prompt_tokens_details: { audio_tokens: 9 } },
          ),
        ),
      ).toEqual({ inputTokens: 10, outputTokens: 7 });
      expect(
        await shown(
          ledgerRow(
            { inputTokens: 10n, outputTokens: 5n, additionalBillableTokens: 2n },
            { prompt_tokens: "12", prompt_tokens_details: { audio_tokens: 1e300 } },
          ),
        ),
      ).toEqual({ inputTokens: 10, outputTokens: 7 });
    });
  });

  it("another person's key, model and price are not found", async () => {
    db.providerCredential.findFirst.mockResolvedValue(null);
    db.providerModel.findFirst.mockResolvedValue(null);
    db.providerPricingVersion.findFirst.mockResolvedValue(null);
    expect(await codeOf(client().credentials.revoke({ credentialId: "c-x" }))).toBe("NOT_FOUND");
    expect(await codeOf(client().models.delete({ modelId: "m-x" }))).toBe("NOT_FOUND");
    expect(await codeOf(client().pricing.activate({ versionId: "v-x" }))).toBe("NOT_FOUND");
    expect(db.providerCredential.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      id: "c-x",
      userId: OWNER,
    });
    expect(db.providerModel.findFirst.mock.calls[0]?.[0]?.where).toMatchObject({ userId: OWNER });
    expect(db.providerPricingVersion.findFirst.mock.calls[0]?.[0]?.where).toMatchObject({
      userId: OWNER,
    });
  });
});

describe("writes decide under the owner fence (#241)", () => {
  const ACCOUNT_WRITES: ReadonlyArray<
    [string, (c: ReturnType<typeof client>) => Promise<unknown>]
  > = [
    ["accounts.update", (c) => c.accounts.update({ accountId: "acc-1", label: "y" })],
    ["accounts.delete", (c) => c.accounts.delete({ accountId: "acc-1" })],
    ["accounts.setEnabled", (c) => c.accounts.setEnabled({ accountId: "acc-1", enabled: false })],
    [
      "accounts.setDataCollection",
      (c) => c.accounts.setDataCollection({ accountId: "acc-1", allow: true }),
    ],
    ["credentials.replace", (c) => c.credentials.replace({ accountId: "acc-1", secret: SECRET })],
    [
      "models.create",
      (c) => c.models.create({ accountId: "acc-1", upstreamModelId: "m", type: "LLM" }),
    ],
    ["spendCaps.set", (c) => c.spendCaps.set({ accountId: "acc-1", monthlyLimit: "10" })],
  ];
  for (const [label, call] of ACCOUNT_WRITES) {
    it(`${label} beneath an account deleted meanwhile writes nothing`, async () => {
      // Live before the fence; the delete committed while this write waited for it.
      db.providerAccount.findFirst.mockResolvedValue(
        accountRow({ endpointVersion: 1, currentCredentialId: "cred-1" }) as never,
      );
      db.providerModel.findMany.mockResolvedValue([]);
      db.providerAccount.count.mockImplementation((async () => {
        expect(fenceLog.held).toContain("00:owner:owner-1");
        return 0;
      }) as never);
      expect(await codeOf(call(client()))).toBe("NOT_FOUND");
      expect(db.providerAccount.count).toHaveBeenCalledWith({
        where: { id: "acc-1", userId: OWNER, deletedAt: null },
      });
      expect(db.providerAccount.update).not.toHaveBeenCalled();
      expect(db.providerAccount.updateMany).not.toHaveBeenCalled();
      expect(db.providerModel.create).not.toHaveBeenCalled();
      expect(db.providerModel.updateMany).not.toHaveBeenCalled();
      expect(db.providerCredential.create).not.toHaveBeenCalled();
      expect(db.spendCap.create).not.toHaveBeenCalled();
      expect(db.auditEvent.create).not.toHaveBeenCalled();
    });
  }

  it("a model deleted meanwhile takes no edit and no price", async () => {
    db.providerModel.findFirst.mockResolvedValue({
      id: "pm-1",
      providerAccountId: "acc-1",
    } as never);
    db.providerModel.count.mockResolvedValue(0);
    expect(await codeOf(client().models.update({ modelId: "pm-1", enabled: true }))).toBe(
      "NOT_FOUND",
    );
    expect(
      await codeOf(
        client().pricing.create({
          modelId: "pm-1",
          currency: "USD",
          pricing: { input: "1", output: "2" },
        }),
      ),
    ).toBe("NOT_FOUND");
    expect(db.providerModel.update).not.toHaveBeenCalled();
    expect(db.providerPricingVersion.create).not.toHaveBeenCalled();
  });

  it("a price activated or deleted meanwhile is a conflict, not a second change", async () => {
    db.providerPricingVersion.findFirst.mockResolvedValue({
      id: "pv-1",
      providerModelId: "pm-1",
      effectiveAt: new Date("2026-01-01T00:00:00Z"),
    } as never);
    db.providerPricingVersion.count.mockResolvedValue(0);
    expect(await codeOf(client().pricing.activate({ versionId: "pv-1" }))).toBe("CONFLICT");
    expect(await codeOf(client().pricing.retire({ versionId: "pv-1" }))).toBe("CONFLICT");
    expect(await codeOf(client().pricing.delete({ versionId: "pv-1" }))).toBe("CONFLICT");
    expect(db.providerPricingVersion.update).not.toHaveBeenCalled();
    expect(db.providerPricingVersion.updateMany).not.toHaveBeenCalled();
    expect(db.providerPricingVersion.delete).not.toHaveBeenCalled();
  });

  it("revoking a key replaced meanwhile keeps its status", async () => {
    db.providerCredential.findFirst.mockResolvedValue({
      id: "cred-1",
      status: "ACTIVE",
      providerAccountId: "acc-1",
    } as never);
    db.providerAccount.findFirst.mockResolvedValue(accountRow() as never);
    db.providerCredential.count.mockResolvedValue(0);
    await client().credentials.revoke({ credentialId: "cred-1" });
    expect(db.providerCredential.count).toHaveBeenCalledWith({
      where: { id: "cred-1", userId: OWNER, status: "ACTIVE" },
    });
    expect(db.providerCredential.update).not.toHaveBeenCalled();
    expect(db.providerAccount.updateMany).not.toHaveBeenCalled();
  });

  it("re-encrypting rewrites a key only as it was read", async () => {
    const identity = {
      userId: OWNER,
      providerAccountId: "acc-1",
      credentialId: "cred-1",
      credentialType: "BEARER" as const,
      aadVersion: 1,
    };
    const old = encryptProviderCredential(
      SECRET,
      identity,
      parseProviderCredentialKeyring(`v0:${Buffer.alloc(32, 3).toString("base64")}`),
    );
    db.providerCredential.findMany.mockResolvedValue([
      {
        id: "cred-1",
        providerAccountId: "acc-1",
        credentialType: "BEARER",
        aadVersion: 1,
        keyVersion: old.keyVersion,
        ciphertext: old.ciphertext,
        nonce: old.nonce,
        authTag: old.authTag,
      },
    ] as never);
    // Revoked (or rotated by another request) while this one waited for the fence.
    db.providerCredential.updateMany.mockImplementation((async () => {
      expect(fenceLog.held).toContain("00:owner:owner-1");
      return { count: 0 };
    }) as never);
    expect(await client().credentials.reencrypt({})).toEqual({ reencrypted: 0 });
    expect(db.providerCredential.updateMany.mock.calls[0]?.[0]?.where).toEqual({
      id: "cred-1",
      status: { not: "REVOKED" },
      keyVersion: "v0",
      nonce: old.nonce,
    });
    expect(db.providerCredential.update).not.toHaveBeenCalled();
  });

  it("clearing a cap another request cleared meanwhile audits nothing", async () => {
    db.providerAccount.findFirst.mockResolvedValue(
      accountRow({ SpendCap: { id: "cap-1", monthlyLimit: "10", currency: "USD" } }) as never,
    );
    db.spendCap.deleteMany.mockResolvedValue({ count: 0 });
    await client().spendCaps.clear({ accountId: "acc-1" });
    expect(db.auditEvent.create).not.toHaveBeenCalled();
  });
});
