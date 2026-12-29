/**
 * Creates the preview's sign-in accounts directly as Prisma rows, sealed with
 * the app's own password pepper. The auth hooks
 * (packages/auth/src/user-create-policy.ts) refuse any programmatic verified
 * creation, so there is no hook-safe API for this; the preview is the one
 * caller, and it runs only against the preview's own disposable database.
 *
 * Idempotent: an existing account is found by e-mail and its sealed password is
 * re-sealed for this start, so a stop and a new start keep the sign-in.
 *
 * After the accounts it seeds a small sample estate, everything found or
 * created by natural key, so a second start duplicates nothing: two offline
 * nodes (one per account), one STARTABLE runtime, one pool with an alias, one
 * disabled provider account, one API key per account, one share from the admin
 * to the user and three past requests. Sample stored secrets are sealed the
 * same way production seals them: passwords through the app's pepper, the
 * provider key through packages/api's provider-credential crypto, the API keys
 * through the db package's digest helpers. Nothing here can connect anywhere:
 * the nodes are OFFLINE and hold no credentials, and the provider account is
 * disabled with a `.invalid` address.
 */
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  encryptProviderCredential,
  parseProviderCredentialKeyring,
} from "../../packages/api/src/lib/provider-credential-crypto.ts";
import { type RuntimeSpec } from "../../packages/api/src/lib/runtime-spec.ts";
import { createPasswordPepper } from "../../packages/auth/src/password-pepper.ts";
import type { PrismaClient } from "../../packages/db/prisma/generated/client.ts";

// The seed runs from the checkout root, where @prisma/adapter-pg is not a
// dependency of any root package: resolve both through packages/db's closure,
// exactly like scripts/db/lib/prisma.mjs loads the pg driver.
const dbRequire = createRequire(resolve(import.meta.dirname, "../../packages/db/package.json"));

type Prisma = InstanceType<typeof PrismaClient>;
type PrismaClientConstructor = new (options: { adapter: unknown }) => Prisma;
/** `Tx`, the transaction client the runtime-store helpers take. */
type Tx = Parameters<Parameters<Prisma["$transaction"]>[0]>[0];
type LimitColumns = {
  concurrencyLimit: number | null;
  contextLimit: number | null;
  kvBudgetTokens: number | null;
  kvFullThreshold: number | null;
  engineLoadGate: "AUTO" | "ENFORCE" | "OBSERVE";
};

/** The app's automatic limit columns (packages/api runtime-store AUTOMATIC_LIMITS). */
const AUTOMATIC_LIMITS: LimitColumns = {
  concurrencyLimit: null,
  contextLimit: null,
  kvBudgetTokens: null,
  kvFullThreshold: null,
  engineLoadGate: "AUTO",
};

/** The version editor the seed writes with: a plain person of this database. */
const seedActor = (userId: string) => ({
  actor: "USER" as const,
  actorUserId: userId,
  agentTokenId: null,
  mcpGrantId: null,
});

/** A minimal client for the seed: the app's driver adapter, nothing app-specific. */
function createSeedPrisma(connectionString: string): Prisma {
  const { PrismaPg } = dbRequire("@prisma/adapter-pg") as {
    PrismaPg: new (options: { connectionString: string }) => unknown;
  };
  const { PrismaClient } = dbRequire(
    resolve(import.meta.dirname, "../../packages/db/prisma/generated/client"),
  ) as { PrismaClient: PrismaClientConstructor };
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}

async function upsertAccount(
  prisma: Prisma,
  input: {
    email: string;
    name: string;
    role: "admin" | "user";
    password: string;
    authSecret: string;
  },
) {
  const sealed = await createPasswordPepper({ secret: input.authSecret }).hash(input.password);
  const user = await prisma.user.upsert({
    where: { email: input.email },
    update: { name: input.name, role: input.role, emailVerified: true, provedEmail: input.email },
    create: {
      email: input.email,
      name: input.name,
      role: input.role,
      emailVerified: true,
      provedEmail: input.email,
    },
  });
  await prisma.account.upsert({
    where: { providerId_accountId: { providerId: "credential", accountId: user.id } },
    update: { password: sealed },
    create: { userId: user.id, providerId: "credential", accountId: user.id, password: sealed },
  });
  return user;
}

/**
 * One callable key per account (`Preview API key`, every pool), minted and
 * stored by the app's own credential helpers: the secret from
 * `generateProductCredentialSecret("apiKey")`, the stored lookup prefix from
 * `credentialLookupPrefix` and the digest from `credentialDigest` sealed under
 * this preview's auth secret. Created only when no active key of that name
 * exists; a key's secret is shown once at its creation in the app, so an
 * existing preview key is never re-minted. The secret is never logged and
 * never returned — the digest is all the seed keeps.
 */
async function seedApiKey(
  prisma: Prisma,
  input: { userId: string; authSecret: string },
): Promise<void> {
  const existing = await prisma.apiKey.findFirst({
    where: { userId: input.userId, name: API_KEY_NAME, revokedAt: null },
    select: { id: true },
  });
  if (existing) return;
  // Loaded here, not at the top: node-security reads the environment (the
  // auth secret) when it loads, and the launcher imports this module before
  // it has assigned the preview's environment.
  const { credentialDigest, credentialLookupPrefix, generateProductCredentialSecret } =
    await import("../../packages/db/src/node-security.ts");
  const secret = generateProductCredentialSecret("apiKey");
  await withOwnerFence(prisma, [input.userId], async (tx) => {
    await tx.apiKey.create({
      data: {
        userId: input.userId,
        name: API_KEY_NAME,
        scope: "ALL_POOLS",
        kind: "KEY",
        lookupPrefix: credentialLookupPrefix(secret),
        secretDigest: credentialDigest("apiKey", secret, input.authSecret),
      },
      select: { id: true },
    });
  });
}

// ───────────────────────────── Sample data ─────────────────────────────

const ADMIN_NODE_SLUG = "preview-admin-node";
const USER_NODE_SLUG = "preview-user-node";
const RUNTIME_SLUG = "preview-runtime";
const POOL_SLUG = "preview-pool";
const ALIAS_NAME = "preview-alias";
const PROVIDER_LABEL = "Preview provider (fake)";
/** The obviously fake key the sealed provider credential holds (never printed). */
const PROVIDER_SECRET = "[redacted]";
const API_KEY_NAME = "Preview API key";
/** Rejection value of a request no pool member could take (model-api `rejectionForFailure`). */
const NO_MEMBER_REJECTION = "no_member";
/** What the server records for a /v1 chat completion (RelayOperation family). */
const CHAT_OPERATION = "chat.completions";

/**
 * The two offline nodes, one per account, by (userId, slug). OFFLINE is the
 * schema default and stays: neither node ever says hello, holds no
 * NodeCredential, so neither can connect or receive work.
 */
async function seedNodes(prisma: Prisma, ids: { adminId: string; userId: string }): Promise<void> {
  await withOwnerFence(prisma, [ids.adminId, ids.userId], async (tx) => {
    await tx.node.upsert({
      where: { userId_slug: { userId: ids.adminId, slug: ADMIN_NODE_SLUG } },
      update: {},
      create: { userId: ids.adminId, slug: ADMIN_NODE_SLUG, name: "Preview admin node" },
    });
    await tx.node.upsert({
      where: { userId_slug: { userId: ids.userId, slug: USER_NODE_SLUG } },
      update: {},
      create: { userId: ids.userId, slug: USER_NODE_SLUG, name: "Preview user node" },
    });
  });
}

/**
 * The admin's STARTABLE runtime with one version and its served model, written
 * through the app's own runtime-store helpers (`createVersion` derives the
 * hashes and columns exactly like every real definition; `syncRuntimeModels`
 * creates the RuntimeModel the pool member points at). Skipped when the slug
 * exists: versions are immutable, and a second start must not add one.
 */
async function seedRuntime(
  prisma: Prisma,
  input: { userId: string; spec: RuntimeSpec },
): Promise<void> {
  const existing = await prisma.runtime.findFirst({
    where: { userId: input.userId, slug: RUNTIME_SLUG },
    select: { id: true },
  });
  if (existing) return;
  const { createVersion, syncRuntimeModels } = await loadRuntimeStore();
  // The graph-write fence every real definition write takes too: the fence
  // trigger refuses any runtime write without its owner's fence
  // (enforce_graph_write_fence, capacity-lock-order.ts).
  await withOwnerFence(prisma, [input.userId], async (tx) => {
    const runtime = await tx.runtime.create({
      data: {
        userId: input.userId,
        slug: RUNTIME_SLUG,
        name: "Preview runtime",
        kind: "STARTABLE",
        origin: "SERVER",
        nodeId: null,
      },
      select: { id: true },
    });
    const version = await createVersion(tx, {
      runtimeId: runtime.id,
      version: 1,
      actor: seedActor(input.userId),
      spec: input.spec,
      limits: AUTOMATIC_LIMITS,
      advanced: {},
      note: "Preview sample",
    });
    await syncRuntimeModels(tx, {
      userId: input.userId,
      runtimeId: runtime.id,
      spec: input.spec,
    });
    await tx.runtime.update({
      where: { id: runtime.id },
      data: { currentVersionId: version.id },
      select: { id: true },
    });
  });
}

/**
 * The admin's pool by (userId, slug): the pool_create_children trigger creates
 * its Routing/Fallback/Advanced rows (never written here), the fallback stays
 * OFF so nothing can egress, and its one member is the runtime's model.
 */
async function seedPool(
  prisma: Prisma,
  input: { userId: string; runtimeUserId: string },
): Promise<string> {
  // Read first (fence-free), write under the owner fence. The pool_create_children
  // trigger fills Routing/Fallback/Advanced from this one insert.
  const model = await prisma.runtimeModel.findFirstOrThrow({
    where: { userId: input.runtimeUserId, Runtime: { slug: RUNTIME_SLUG } },
    select: { id: true },
  });
  return withOwnerFence(prisma, [input.userId], async (tx) => {
    const pool = await tx.pool.upsert({
      where: { userId_slug: { userId: input.userId, slug: POOL_SLUG } },
      update: {},
      create: {
        userId: input.userId,
        slug: POOL_SLUG,
        name: "Preview pool",
        description: "Sample data for the preview.",
        modelType: "LLM",
      },
      select: { id: true },
    });
    await tx.poolMember.upsert({
      where: { poolId_runtimeModelId: { poolId: pool.id, runtimeModelId: model.id } },
      update: {},
      create: { poolId: pool.id, kind: "LOCAL", runtimeModelId: model.id },
    });
    return pool.id;
  });
}

/** The admin's alias `preview-alias` (every key of theirs) to the pool, by (userId, scopeKey, name). */
async function seedAlias(prisma: Prisma, input: { userId: string; poolId: string }): Promise<void> {
  await withOwnerFence(prisma, [input.userId], async (tx) => {
    await tx.modelAlias.upsert({
      where: { userId_scopeKey_name: { userId: input.userId, scopeKey: "", name: ALIAS_NAME } },
      update: {},
      create: { userId: input.userId, scopeKey: "", name: ALIAS_NAME, poolId: input.poolId },
    });
  });
}

/**
 * The admin's obviously fake provider account by (userId, label), disabled,
 * with its `.invalid` address no resolver may answer, and one sealed API_KEY
 * credential. The credential id is part of its AAD, so it is chosen here —
 * like the app's `sealCredential` — before sealing; a second start finds the
 * account and seals nothing.
 */
async function seedProvider(
  prisma: Prisma,
  input: { userId: string; providerKeyring: string },
): Promise<string> {
  const existing = await prisma.providerAccount.findFirst({
    where: { userId: input.userId, label: PROVIDER_LABEL },
    select: { id: true },
  });
  if (existing) return existing.id;
  const { randomUUID } = await import("node:crypto");
  const keyring = parseProviderCredentialKeyring(input.providerKeyring);
  // The id is in the credential's AAD, so it is chosen before sealing — like
  // the app's sealCredential (packages/api/src/routers/providers.ts).
  const credentialId = randomUUID();
  return withOwnerFence(prisma, [input.userId], async (tx) => {
    const account = await tx.providerAccount.create({
      data: {
        userId: input.userId,
        providerType: "generic",
        label: PROVIDER_LABEL,
        baseUrl: "https://preview-provider.invalid/v1",
        endpointIdentity: "https://preview-provider.invalid/v1",
        endpointVersion: 1,
        authType: "API_KEY",
        enabled: false,
      },
      select: { id: true },
    });
    const sealed = encryptProviderCredential(
      PROVIDER_SECRET,
      {
        userId: input.userId,
        providerAccountId: account.id,
        credentialId,
        credentialType: "API_KEY",
        aadVersion: 1,
      },
      keyring,
    );
    const credential = await tx.providerCredential.create({
      data: {
        id: credentialId,
        userId: input.userId,
        providerAccountId: account.id,
        credentialType: "API_KEY",
        aadVersion: 1,
        algorithm: sealed.algorithm,
        keyVersion: sealed.keyVersion,
        ciphertext: sealed.ciphertext,
        nonce: sealed.nonce,
        authTag: sealed.authTag,
        displaySuffix: sealed.displaySuffix,
      },
      select: { id: true },
    });
    await tx.providerAccount.update({
      where: { id: account.id },
      data: { currentCredentialId: credential.id },
      select: { id: true },
    });
    return account.id;
  });
}

/** The one share admin → user on the pool (can use, not contribute), by (poolId, granteeUserId). */
async function seedShare(
  prisma: Prisma,
  input: { adminId: string; userId: string; poolId: string },
): Promise<void> {
  await withOwnerFence(prisma, [input.adminId, input.userId], async (tx) => {
    await tx.share.upsert({
      where: { poolId_granteeUserId: { poolId: input.poolId, granteeUserId: input.userId } },
      update: {},
      create: {
        poolId: input.poolId,
        ownerUserId: input.adminId,
        granteeUserId: input.userId,
        canUse: true,
        canContribute: false,
      },
    });
  });
}

/**
 * Three past requests, written only while the pool has none: the admin's
 * succeeded one and refused one (never routed: nothing queued, nothing
 * answered), and the user's succeeded one through the share. `startedAt` is
 * required by the schema; the terminal facts (completedAt, durationMs, the
 * HTTP code) are what make them read as past requests. `resourceOwnerUserId`
 * is left to the insert trigger.
 */
async function seedRelayRequests(
  prisma: Prisma,
  input: { adminId: string; userId: string; poolId: string },
): Promise<void> {
  const existing = await prisma.relayRequest.count({ where: { poolId: input.poolId } });
  if (existing > 0) return;
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);
  const terminal = (minutesAgo: number, durationMs: number, httpStatusCode: number) => ({
    startedAt: at(minutesAgo),
    completedAt: at(minutesAgo - 1),
    durationMs,
    httpStatusCode,
  });
  const keys = await prisma.apiKey.findMany({
    where: { userId: { in: [input.adminId, input.userId] }, name: API_KEY_NAME, revokedAt: null },
    select: { id: true, userId: true, lookupPrefix: true },
  });
  const keyOf = (userId: string) => keys.find((key) => key.userId === userId) ?? null;
  const adminKey = keyOf(input.adminId);
  const userKey = keyOf(input.userId);
  // Telemetry rows are hot-path (H) writes: they take no owner fence, exactly
  // like the server's own request history writes.
  await prisma.relayRequest.create({
    data: {
      userId: input.adminId,
      apiKeyId: adminKey?.id,
      apiKeyPrefix: adminKey?.lookupPrefix,
      source: "API_KEY",
      poolId: input.poolId,
      status: "SUCCEEDED",
      operation: CHAT_OPERATION,
      ...terminal(45, 1200, 200),
      promptTokens: 128,
      completionTokens: 256,
      totalTokens: 384,
      usageKnown: true,
    },
  });
  await prisma.relayRequest.create({
    data: {
      userId: input.adminId,
      apiKeyId: adminKey?.id,
      apiKeyPrefix: adminKey?.lookupPrefix,
      source: "API_KEY",
      poolId: input.poolId,
      status: "FAILED",
      rejection: NO_MEMBER_REJECTION,
      operation: CHAT_OPERATION,
      ...terminal(30, 40, 503),
    },
  });
  await prisma.relayRequest.create({
    data: {
      userId: input.userId,
      apiKeyId: userKey?.id,
      apiKeyPrefix: userKey?.lookupPrefix,
      source: "API_KEY",
      poolId: input.poolId,
      status: "SUCCEEDED",
      operation: CHAT_OPERATION,
      ...terminal(15, 900, 200),
      promptTokens: 64,
      completionTokens: 128,
      totalTokens: 192,
      usageKnown: true,
    },
  });
}

// ───────────────────────────── App helpers ─────────────────────────────

/**
 * Runs `work` in a transaction that holds the `owner` fence of every user id
 * given — the app's own graph-write protocol (capacity-lock-order.ts), which
 * the fence trigger enforces on every node, runtime, pool, api key, share,
 * alias and provider row the seed writes. Plain reads (the find steps) run
 * before it, outside any transaction.
 */
async function withOwnerFence<T>(
  prisma: Prisma,
  userIds: string[],
  work: (tx: Tx) => Promise<T>,
): Promise<T> {
  const { acquireFences, fences } = (await import(
    "../../packages/db/src/capacity-lock-order.ts"
  )) as typeof import("../../packages/db/src/capacity-lock-order.ts");
  return prisma.$transaction(async (tx) => {
    await acquireFences(
      tx,
      [...new Set(userIds)].map((userId) => fences.owner(userId)),
    );
    return work(tx);
  });
}

/**
 * The app's own runtime-store write helpers (packages/api). Resolved through
 * packages/db's require closure like the client: the root package does not
 * depend on @ws-model-proxy/api, and the store's own imports stay in its
 * workspace closure.
 */
type RuntimeStore = {
  createVersion: (
    tx: Tx,
    input: {
      runtimeId: string;
      version: number;
      actor: { actor: "USER"; actorUserId: string; agentTokenId: null; mcpGrantId: null };
      spec: RuntimeSpec;
      limits: LimitColumns;
      advanced: Record<string, unknown>;
      note: string | null;
    },
  ) => Promise<{ id: string; launchHash: string; contentHash: string }>;
  syncRuntimeModels: (
    tx: Tx,
    input: { userId: string; runtimeId: string; spec: RuntimeSpec },
  ) => Promise<void>;
};
let runtimeStore: RuntimeStore | null = null;
async function loadRuntimeStore(): Promise<RuntimeStore> {
  runtimeStore ??= (await import(
    resolve(import.meta.dirname, "../../packages/api/src/lib/runtime-store.ts")
  )) as RuntimeStore;
  return runtimeStore;
}

/**
 * The vLLM STARTABLE preset's spec (packages/api runtime-presets), with the
 * fill fields completed the way the preview needs them: the served model is
 * `preview-model`, the start command binds the launcher's port placeholders,
 * and the resources line names the GPU the sample runtime would want. Valid by
 * the same schema every real definition answers to (`runtime-spec.ts`).
 */
function previewRuntimeSpec(): RuntimeSpec {
  return {
    api: "openai",
    engine: "vllm",
    modelType: "llm",
    models: [{ id: "preview-model" }],
    launch: {
      management: "process",
      groupSize: 1,
      resources: [{ kind: "discrete", gpuCount: 1, vramGb: 24 }],
      labels: [],
      commands: [
        {
          start:
            "vllm serve preview-model --host 127.0.0.1 --port {{port}} --gpu-memory-utilization {{memory_fraction}}",
        },
      ],
      readiness: { path: "/v1/models", expectedStatus: 200, timeoutMs: 900_000 },
      health: { intervalMs: 15_000, failureThreshold: 3, successThreshold: 1 },
    },
  };
}

// ───────────────────────────── Entry points ─────────────────────────────

/**
 * The two preview sign-ins. Both share one password, so a reviewer signs in as
 * either with the same phrase. The admin is first in SQUADRON_PREVIEW_ACCOUNTS
 * when a platform set one; otherwise the generated credentials file's admin.
 */
export async function seedPreviewAccounts(input: {
  prisma: Prisma;
  adminEmail: string;
  userEmail: string;
  password: string;
  authSecret: string;
}): Promise<{ adminId: string; userId: string }> {
  const admin = await upsertAccount(input.prisma, {
    email: input.adminEmail,
    name: "Preview Admin",
    role: "admin",
    password: input.password,
    authSecret: input.authSecret,
  });
  const user = await upsertAccount(input.prisma, {
    email: input.userEmail,
    name: "Preview User",
    role: "user",
    password: input.password,
    authSecret: input.authSecret,
  });
  return { adminId: admin.id, userId: user.id };
}

/**
 * The whole preview estate: the two accounts, then the sample data. Every
 * sample row is found by its natural key before it is created, so running this
 * twice changes nothing. Sample stored secrets are sealed exactly like
 * production: passwords through the app's pepper, the provider key with
 * packages/api's AES-256-GCM envelope, the API keys as digests of the auth
 * secret. No sample secret is ever printed or returned.
 */
export async function runPreviewSeed(input: {
  databaseUrl: string;
  adminEmail: string;
  userEmail: string;
  password: string;
  authSecret: string;
  providerKeyring: string;
}): Promise<{ adminId: string; userId: string }> {
  const prisma = createSeedPrisma(input.databaseUrl);
  try {
    const { adminId, userId } = await seedPreviewAccounts({ ...input, prisma });
    await seedNodes(prisma, { adminId, userId });
    const spec = previewRuntimeSpec();
    await seedRuntime(prisma, { userId: adminId, spec });
    const poolId = await seedPool(prisma, { userId: adminId, runtimeUserId: adminId });
    await seedAlias(prisma, { userId: adminId, poolId });
    await seedProvider(prisma, { userId: adminId, providerKeyring: input.providerKeyring });
    await seedShare(prisma, { adminId, userId, poolId });
    await seedApiKey(prisma, { userId: adminId, authSecret: input.authSecret });
    await seedApiKey(prisma, { userId, authSecret: input.authSecret });
    await seedRelayRequests(prisma, { adminId, userId, poolId });
    return { adminId, userId };
  } finally {
    await prisma.$disconnect();
  }
}
