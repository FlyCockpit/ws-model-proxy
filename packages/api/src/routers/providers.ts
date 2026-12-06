/**
 * Provider accounts, keys, models, prices and monthly caps. Every write is `human` in the
 * contract (cloud spend and provider keys), so the contract binding refuses agents, OAuth
 * tokens, API keys and cookies without the verified CSRF header before any handler runs.
 */
import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import prisma, { Prisma } from "@ws-model-proxy/db";
import { fences } from "@ws-model-proxy/db/capacity-lock-order";
import { providerAccountSpendCurrencies } from "@ws-model-proxy/db/spend";
import { env } from "@ws-model-proxy/env/server";
import { contractProcedure, type SignedInContext } from "../contract-procedure";
import { providersContract as c } from "../contracts/providers";
import { callerActor } from "../lib/caller-actor";
import { cloudEgressEnabled } from "../lib/cloud-egress";
import { graphWrite, modelTargetFences } from "../lib/graph-write";
import { createProviderCatalog, fetchOpenRouterCatalogJson } from "../lib/provider-catalog";
import {
  CATALOG_CHARGE_RULES,
  CATALOG_SEARCH_MAX_LIMIT,
  type CatalogModel,
  catalogRatesPerMillion,
  searchCatalog,
} from "../lib/provider-catalog-model";
import {
  decryptProviderCredential,
  encryptProviderCredential,
  parseProviderCredentialKeyring,
  providerCredentialNeedsRotation,
} from "../lib/provider-credential-crypto";
import { providerHttpsRequest, validateProviderBaseUrl } from "../lib/provider-egress";
import {
  defaultProviderModelSurfaces,
  type ProviderModelSurface,
  ProviderModelSurfacesError,
  providerModelInventory,
} from "../lib/provider-model-capabilities";
import {
  classifyCredentialProbeStatus,
  providerCredentialProbe,
  providerProtocolForType,
} from "../lib/provider-protocol";
import {
  ACCOUNT_SELECT,
  accountView,
  MODEL_SELECT,
  modelView,
  moneyString,
  spendFor,
} from "../lib/provider-views";
import { isUniqueViolation, notFound, RETRY_CONFLICT_MESSAGE, refuse } from "../lib/refuse";
import type { Tx } from "../lib/runtime-store";
import { usageLedgerTokenTotals } from "../lib/usage-ledger-tokens";

function userIdOf(context: SignedInContext): string {
  return context.session.user.id;
}

function keyring() {
  const value = env.WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS;
  if (!value || value.trim() === "")
    throw new ORPCError("PRECONDITION_FAILED", {
      message: "Provider keys cannot be stored: the credential keyring is not configured.",
    });
  return parseProviderCredentialKeyring(value);
}

function normalizedBaseUrl(raw: string): string {
  try {
    const url = validateProviderBaseUrl(raw, {
      allowPrivateNetworks: env.WMP_PROVIDER_ALLOW_PRIVATE_NETWORKS === true,
    });
    return url.toString().replace(/\/+$/, "");
  } catch {
    throw new ORPCError("BAD_REQUEST", {
      message: "The base URL must be an https URL without credentials, query or fragment.",
    });
  }
}

async function ownedAccount(userId: string, accountId: string) {
  const account = await prisma.providerAccount.findFirst({
    where: { id: accountId, userId, deletedAt: null },
    select: ACCOUNT_SELECT,
  });
  if (!account) throw notFound("That provider account does not exist.");
  return account;
}

// The checks before a write's fence only refuse early. A write beneath an account (or one of its
// models, keys or prices) decides under the owner fence, which an account delete takes too: one
// deleted meanwhile is not found there.
async function assertAccountLive(tx: Tx, userId: string, accountId: string) {
  const live = await tx.providerAccount.count({
    where: { id: accountId, userId, deletedAt: null },
  });
  if (live === 0) throw notFound("That provider account does not exist.");
}

/** An account delete deletes its models too. */
async function assertModelLive(tx: Tx, userId: string, modelId: string) {
  const live = await tx.providerModel.count({ where: { id: modelId, userId, deletedAt: null } });
  if (live === 0) throw notFound("That provider model does not exist.");
}

/**
 * A price activated, retired or deleted meanwhile is not the one the request named. Retiring or
 * deleting a price needs no live model: it only takes pricing away, so it is allowed beneath a
 * deleted model or account (creating or activating one is not).
 */
async function assertPriceIn(
  tx: Tx,
  userId: string,
  versionId: string,
  status: "DRAFT" | "ACTIVE",
) {
  const still = await tx.providerPricingVersion.count({ where: { id: versionId, userId, status } });
  if (still === 0) throw new ORPCError("CONFLICT", { message: RETRY_CONFLICT_MESSAGE });
}

async function accountViewOf(userId: string, accountId: string) {
  return accountView(await ownedAccount(userId, accountId));
}

async function audit(
  db: Tx,
  context: SignedInContext,
  input: { accountId: string; action: string; after?: unknown },
) {
  const userId = userIdOf(context);
  const actor = callerActor(context.auth, userId);
  await db.auditEvent.create({
    data: {
      userId,
      actor: actor.actor,
      actorUserId: actor.actorUserId,
      agentTokenId: actor.agentTokenId,
      mcpGrantId: actor.mcpGrantId,
      action: input.action,
      resourceType: "provider_account",
      resourceId: input.accountId,
      after: (input.after ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
}

/** Encrypts `secret` for a new credential row of this account (id chosen here: it is in the AAD). */
function sealCredential(
  userId: string,
  account: { id: string; authType: "API_KEY" | "BEARER" },
  secret: string,
) {
  const id = randomUUID();
  const sealed = encryptProviderCredential(
    secret,
    {
      userId,
      providerAccountId: account.id,
      credentialId: id,
      credentialType: account.authType,
      aadVersion: 1,
    },
    keyring(),
  );
  return {
    id,
    userId,
    providerAccountId: account.id,
    credentialType: account.authType,
    aadVersion: 1,
    algorithm: sealed.algorithm,
    keyVersion: sealed.keyVersion,
    ciphertext: sealed.ciphertext,
    nonce: sealed.nonce,
    authTag: sealed.authTag,
    displaySuffix: sealed.displaySuffix,
  };
}

/** Removes the cloud pool members of these provider models (their admission views change). */
async function dropCloudMembers(tx: Tx, providerModelIds: string[]) {
  if (providerModelIds.length === 0) return;
  await tx.poolMember.deleteMany({ where: { providerModelId: { in: providerModelIds } } });
}

let catalog: ReturnType<typeof createProviderCatalog> | null = null;
function openRouterCatalog() {
  catalog ??= createProviderCatalog({
    egressEnabled: () => env.WMP_PUBLIC_PROVIDER_EGRESS_ENABLED === true,
    fetchJson: (signal) =>
      fetchOpenRouterCatalogJson(signal, {
        egressEnabled: env.WMP_PUBLIC_PROVIDER_EGRESS_ENABLED === true,
      }),
  });
  return catalog;
}

/** The OpenRouter catalog entry for this model id, or null when unlisted or unavailable. */
async function openRouterCatalogModel(upstreamModelId: string): Promise<CatalogModel | null> {
  const result = await openRouterCatalog().get();
  if (result.status !== "ok") return null;
  return result.models.find((model) => model.id === upstreamModelId) ?? null;
}

/**
 * The capability inventory a language model is stored with: the declared surfaces (or the
 * provider type's defaults) and, for OpenRouter, the catalog's features. Other model types
 * declare no generation surfaces.
 */
function modelInventory(input: {
  providerType: string;
  type: string;
  upstreamModelId: string;
  surfaces: readonly ProviderModelSurface[] | undefined;
  catalog: CatalogModel | null;
}): Prisma.InputJsonValue | undefined {
  if (input.type !== "LLM") {
    if (input.surfaces)
      throw new ORPCError("BAD_REQUEST", { message: "Only language models serve these APIs." });
    return undefined;
  }
  try {
    return providerModelInventory({
      providerType: input.providerType,
      surfaces:
        input.surfaces ?? defaultProviderModelSurfaces(input.providerType, input.upstreamModelId),
      catalog: input.catalog,
      source: input.surfaces ? "declared" : "provider",
    }) as Prisma.InputJsonValue;
  } catch (error) {
    if (error instanceof ProviderModelSurfacesError)
      throw new ORPCError("BAD_REQUEST", { message: error.message });
    throw error;
  }
}

function isOpenRouterAccount(providerType: string): boolean {
  return providerType.trim().toLowerCase() === "openrouter";
}

function catalogType(model: CatalogModel): "LLM" | "EMBEDDINGS" | "TRANSCRIPTION" {
  if (/embed/i.test(model.id)) return "EMBEDDINGS";
  if (!model.outputModalities.includes("text") && model.inputModalities.includes("audio"))
    return "TRANSCRIPTION";
  return "LLM";
}

export const providersRouter = {
  accounts: {
    list: contractProcedure(c.accounts.list).handler(async ({ context }) => {
      const rows = await prisma.providerAccount.findMany({
        where: { userId: userIdOf(context), deletedAt: null },
        select: ACCOUNT_SELECT,
        orderBy: { createdAt: "asc" },
      });
      return { accounts: await Promise.all(rows.map(accountView)) };
    }),
    get: contractProcedure(c.accounts.get).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const account = await accountViewOf(userId, input.accountId);
      const models = await prisma.providerModel.findMany({
        where: { providerAccountId: input.accountId, userId, deletedAt: null },
        select: MODEL_SELECT,
        orderBy: { createdAt: "asc" },
      });
      return { ...account, models: models.map(modelView) };
    }),
    create: contractProcedure(c.accounts.create).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const baseUrl = normalizedBaseUrl(input.baseUrl);
      keyring();
      let accountId: string;
      try {
        accountId = await graphWrite([userId], async (tx) => {
          const account = await tx.providerAccount.create({
            data: {
              userId,
              providerType: input.providerType,
              label: input.label,
              baseUrl,
              endpointIdentity: baseUrl,
              endpointVersion: 1,
              authType: input.authType,
              enabled: false,
              // Only OpenRouter honours a data policy; never store one for other providers.
              allowDataCollection: input.providerType === "openrouter" && input.allowDataCollection,
            },
            select: { id: true, authType: true },
          });
          const credential = await tx.providerCredential.create({
            data: sealCredential(userId, account, input.secret),
            select: { id: true },
          });
          await tx.providerAccount.update({
            where: { id: account.id },
            data: { currentCredentialId: credential.id },
          });
          await audit(tx, context, { accountId: account.id, action: "provider.account.create" });
          return account.id;
        });
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ORPCError("CONFLICT", {
            message: "You already have an account with this label.",
          });
        throw error;
      }
      return accountViewOf(userId, accountId);
    }),
    update: contractProcedure(c.accounts.update).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const account = await prisma.providerAccount.findFirst({
        where: { id: input.accountId, userId, deletedAt: null },
        select: { id: true, baseUrl: true, endpointVersion: true },
      });
      if (!account) throw notFound("That provider account does not exist.");
      const baseUrl = input.baseUrl === undefined ? undefined : normalizedBaseUrl(input.baseUrl);
      try {
        await graphWrite([userId], async (tx) => {
          await assertAccountLive(tx, userId, account.id);
          // Read under the owner fence: the endpoint version must be the latest one.
          const current = await tx.providerAccount.findUniqueOrThrow({
            where: { id: account.id },
            select: { baseUrl: true, endpointVersion: true },
          });
          await tx.providerAccount.update({
            where: { id: account.id },
            data: {
              ...(input.label !== undefined ? { label: input.label } : {}),
              // A new endpoint is a new identity (hardening: atomically bump its version).
              ...(baseUrl !== undefined && baseUrl !== current.baseUrl
                ? {
                    baseUrl,
                    endpointIdentity: baseUrl,
                    endpointVersion: current.endpointVersion + 1,
                  }
                : {}),
            },
          });
          await audit(tx, context, {
            accountId: account.id,
            action: "provider.account.update",
            after: { label: input.label ?? null, baseUrl: baseUrl ?? null },
          });
        });
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ORPCError("CONFLICT", {
            message: "You already have an account with this label.",
          });
        throw error;
      }
      return accountViewOf(userId, account.id);
    }),
    delete: contractProcedure(c.accounts.delete).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const account = await ownedAccount(userId, input.accountId);
      // Read under the owner fence (in the fence step, which runs first): a model added and put
      // in a pool meanwhile has its member dropped and its target fenced too.
      let modelIds: string[] = [];
      // Soft delete: usage and pricing history keep pointing at it.
      await graphWrite(
        [userId],
        async (tx) => {
          await assertAccountLive(tx, userId, account.id);
          // The label as it is now (a rename may have landed meanwhile).
          const { label } = await tx.providerAccount.findUniqueOrThrow({
            where: { id: account.id },
            select: { label: true },
          });
          await dropCloudMembers(tx, modelIds);
          await tx.providerModel.updateMany({
            where: { providerAccountId: account.id, userId },
            data: { enabled: false, deletedAt: new Date() },
          });
          await tx.providerAccount.update({
            where: { id: account.id },
            // The label is unique per person even for deleted accounts: free it.
            data: {
              enabled: false,
              currentCredentialId: null,
              deletedAt: new Date(),
              label: `${label.slice(0, 80)} (deleted ${account.id.slice(-8)})`,
            },
          });
          await tx.providerCredential.updateMany({
            where: { providerAccountId: account.id, userId, status: "ACTIVE" },
            data: { status: "REVOKED", revokedAt: new Date() },
          });
          await audit(tx, context, { accountId: account.id, action: "provider.account.delete" });
        },
        async (tx) => {
          const models = await tx.providerModel.findMany({
            where: { providerAccountId: account.id, userId },
            select: { id: true },
          });
          modelIds = models.map((model) => model.id);
          return modelTargetFences(tx, { providerModelIds: modelIds });
        },
      );
      return { ok: true as const };
    }),
    setEnabled: contractProcedure(c.accounts.setEnabled).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const account = await ownedAccount(userId, input.accountId);
      await graphWrite([userId], async (tx) => {
        await assertAccountLive(tx, userId, account.id);
        const current = await tx.providerAccount.findUniqueOrThrow({
          where: { id: account.id },
          select: { currentCredentialId: true },
        });
        if (input.enabled && !current.currentCredentialId)
          throw new ORPCError("BAD_REQUEST", {
            message: "Add a key before turning the account on.",
          });
        await tx.providerAccount.update({
          where: { id: account.id },
          data: { enabled: input.enabled },
        });
        await audit(tx, context, {
          accountId: account.id,
          action: "provider.account.enabled",
          after: { enabled: input.enabled },
        });
      });
      return accountViewOf(userId, account.id);
    }),
    setDataCollection: contractProcedure(c.accounts.setDataCollection).handler(
      async ({ input, context }) => {
        const userId = userIdOf(context);
        const account = await ownedAccount(userId, input.accountId);
        await graphWrite([userId], async (tx) => {
          await assertAccountLive(tx, userId, account.id);
          await tx.providerAccount.update({
            where: { id: account.id },
            data: { allowDataCollection: input.allow },
          });
          await audit(tx, context, {
            accountId: account.id,
            action: "provider.account.data_collection",
            after: { allow: input.allow },
          });
        });
        return accountViewOf(userId, account.id);
      },
    ),
  },

  credentials: {
    replace: contractProcedure(c.credentials.replace).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const account = await prisma.providerAccount.findFirst({
        where: { id: input.accountId, userId, deletedAt: null },
        select: { id: true, authType: true, currentCredentialId: true },
      });
      if (!account) throw notFound("That provider account does not exist.");
      const sealed = sealCredential(userId, account, input.secret);
      await graphWrite([userId], async (tx) => {
        await assertAccountLive(tx, userId, account.id);
        // One ACTIVE key per account: retire the old one first, then point at the new one.
        // Read under the owner fence so a concurrent replace is seen.
        const { currentCredentialId: previous } = await tx.providerAccount.findUniqueOrThrow({
          where: { id: account.id },
          select: { currentCredentialId: true },
        });
        if (previous)
          await tx.providerCredential.updateMany({
            where: { id: previous, userId, status: "ACTIVE" },
            data: { status: "REVOKED", revokedAt: new Date() },
          });
        await tx.providerCredential.create({ data: sealed, select: { id: true } });
        if (previous)
          await tx.providerCredential.update({
            where: { id: previous },
            data: {
              status: "REPLACED",
              replacedAt: new Date(),
              replacedById: sealed.id,
              revokedAt: null,
            },
          });
        await tx.providerAccount.update({
          where: { id: account.id },
          data: { currentCredentialId: sealed.id },
        });
        await audit(tx, context, { accountId: account.id, action: "provider.credential.replace" });
      });
      return accountViewOf(userId, account.id);
    }),
    revoke: contractProcedure(c.credentials.revoke).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const credential = await prisma.providerCredential.findFirst({
        where: { id: input.credentialId, userId },
        select: { id: true, status: true, providerAccountId: true },
      });
      if (!credential) throw notFound("That key does not exist.");
      if (credential.status === "ACTIVE")
        await graphWrite([userId], async (tx) => {
          // Still the active key under the owner fence: one replaced or revoked meanwhile keeps
          // its status.
          const active = await tx.providerCredential.count({
            where: { id: credential.id, userId, status: "ACTIVE" },
          });
          if (active === 0) return;
          // The account stops working (and is turned off) until a new key is added.
          await tx.providerAccount.updateMany({
            where: { id: credential.providerAccountId, userId, currentCredentialId: credential.id },
            data: { currentCredentialId: null, enabled: false },
          });
          await tx.providerCredential.update({
            where: { id: credential.id },
            data: { status: "REVOKED", revokedAt: new Date() },
          });
          await audit(tx, context, {
            accountId: credential.providerAccountId,
            action: "provider.credential.revoke",
          });
        });
      return { ok: true as const };
    }),
    test: contractProcedure(c.credentials.test).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const account = await prisma.providerAccount.findFirst({
        where: { id: input.accountId, userId, deletedAt: null },
        select: {
          id: true,
          providerType: true,
          baseUrl: true,
          authType: true,
          CurrentCredential: {
            select: {
              id: true,
              algorithm: true,
              keyVersion: true,
              ciphertext: true,
              nonce: true,
              authTag: true,
              aadVersion: true,
              credentialType: true,
            },
          },
        },
      });
      if (!account) throw notFound("That provider account does not exist.");
      const credential = account.CurrentCredential;
      if (!credential) return { ok: false, status: null, detail: "no_key" };
      // A generic account is probed as OpenAI-compatible: a bearer `GET /v1/models`, which
      // does not prove the key (verifiesCredential is false: a 2xx is only "unverified").
      const protocol = providerProtocolForType(account.providerType);
      if (!protocol) return { ok: false, status: null, detail: "unsupported_provider" };
      if (!cloudEgressEnabled()) return { ok: false, status: null, detail: "egress_disabled" };
      const secret = decryptProviderCredential(
        {
          algorithm: "AES-256-GCM",
          keyVersion: credential.keyVersion,
          ciphertext: Uint8Array.from(credential.ciphertext),
          nonce: Uint8Array.from(credential.nonce),
          authTag: Uint8Array.from(credential.authTag),
        },
        {
          userId,
          providerAccountId: account.id,
          credentialId: credential.id,
          credentialType: credential.credentialType,
          aadVersion: credential.aadVersion,
        },
        keyring(),
      );
      const probe = providerCredentialProbe(account.providerType, account.baseUrl);
      let status: number | null = null;
      try {
        const response = await providerHttpsRequest(
          probe.url,
          { method: "GET", headers: probe.headers, signal: context.services?.signal },
          {
            allowPrivateNetworks: env.WMP_PROVIDER_ALLOW_PRIVATE_NETWORKS === true,
            egressEnabled: true,
            timeoutMs: 10_000,
          },
          protocol,
          credential.credentialType === "BEARER"
            ? { type: "BEARER", token: secret }
            : { type: "API_KEY", apiKey: secret },
        );
        status = response.statusCode ?? null;
        response.resume();
      } catch {
        return { ok: false, status: null, detail: "unreachable" };
      }
      const result = classifyCredentialProbeStatus(status, probe.verifiesCredential);
      return {
        ok: result.ok,
        status,
        detail: result.reason === null ? null : result.reason.toLowerCase(),
      };
    }),
    reencrypt: contractProcedure(c.credentials.reencrypt).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const ring = keyring();
      const credentials = await prisma.providerCredential.findMany({
        where: {
          userId,
          status: { not: "REVOKED" },
          ...(input.accountId ? { providerAccountId: input.accountId } : {}),
        },
        select: {
          id: true,
          providerAccountId: true,
          credentialType: true,
          aadVersion: true,
          keyVersion: true,
          ciphertext: true,
          nonce: true,
          authTag: true,
        },
      });
      let reencrypted = 0;
      for (const credential of credentials) {
        if (!providerCredentialNeedsRotation(credential, ring)) continue;
        const identity = {
          userId,
          providerAccountId: credential.providerAccountId,
          credentialId: credential.id,
          credentialType: credential.credentialType,
          aadVersion: credential.aadVersion,
        };
        const plain = decryptProviderCredential(
          {
            algorithm: "AES-256-GCM",
            keyVersion: credential.keyVersion,
            ciphertext: Uint8Array.from(credential.ciphertext),
            nonce: Uint8Array.from(credential.nonce),
            authTag: Uint8Array.from(credential.authTag),
          },
          identity,
          ring,
        );
        const sealed = encryptProviderCredential(plain, identity, ring);
        // Only the row as it was read: one revoked or rotated meanwhile is left as it is now.
        const { count } = await graphWrite([userId], (tx) =>
          tx.providerCredential.updateMany({
            where: {
              id: credential.id,
              status: { not: "REVOKED" },
              keyVersion: credential.keyVersion,
              nonce: credential.nonce,
            },
            data: {
              keyVersion: sealed.keyVersion,
              ciphertext: sealed.ciphertext,
              nonce: sealed.nonce,
              authTag: sealed.authTag,
            },
          }),
        );
        reencrypted += count;
      }
      return { reencrypted };
    }),
  },

  models: {
    list: contractProcedure(c.models.list).handler(async ({ input, context }) => {
      const rows = await prisma.providerModel.findMany({
        where: {
          userId: userIdOf(context),
          deletedAt: null,
          ...(input.accountId ? { providerAccountId: input.accountId } : {}),
        },
        select: MODEL_SELECT,
        orderBy: { createdAt: "asc" },
      });
      return { models: rows.map(modelView) };
    }),
    create: contractProcedure(c.models.create).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const account = await ownedAccount(userId, input.accountId);
      // An OpenRouter model takes what the catalog knows: features, limits and its price.
      const catalogModel =
        input.type === "LLM" && isOpenRouterAccount(account.providerType)
          ? await openRouterCatalogModel(input.upstreamModelId)
          : null;
      const nativeCapabilities = modelInventory({
        providerType: account.providerType,
        type: input.type,
        upstreamModelId: input.upstreamModelId,
        surfaces: input.surfaces,
        catalog: catalogModel,
      });
      // Both limits bound every cloud request (and its reserved spend): a model serves only
      // with both known, so the catalog fills what the owner left out.
      const contextWindow = input.contextWindow ?? catalogModel?.contextLength ?? null;
      const maxOutputTokens = input.maxOutputTokens ?? catalogModel?.maxCompletionTokens ?? null;
      const catalogRates = catalogModel ? catalogRatesPerMillion(catalogModel) : null;
      // The first price of a model with none: the catalog's, active at once.
      const importCatalogPrice = async (tx: Tx, providerModelId: string) => {
        if (!catalogRates) return;
        if ((await tx.providerPricingVersion.count({ where: { providerModelId } })) > 0) return;
        const now = new Date();
        await tx.providerPricingVersion.create({
          data: {
            userId,
            providerAccountId: input.accountId,
            providerModelId,
            version: "v1",
            currency: "USD",
            status: "ACTIVE",
            activatedAt: now,
            effectiveAt: now,
            confidence: "CALCULATED",
            pricing: { ratesPerMillion: catalogRates, source: "openrouter-catalog" },
            chargeRules: CATALOG_CHARGE_RULES,
          },
        });
      };
      let modelId: string;
      try {
        modelId = await graphWrite([userId], async (tx) => {
          await assertAccountLive(tx, userId, input.accountId);
          // Every live model has its execution target (the identity routes and attempts name),
          // created with it under the same owner fence. A restored model may still have one.
          const withTarget = async (providerModelId: string) => {
            await tx.executionTarget.createMany({
              data: [{ userId, kind: "PROVIDER_MODEL", providerModelId }],
              skipDuplicates: true,
            });
            return providerModelId;
          };
          // A model deleted earlier keeps its row (history points at it): bring it back.
          const deleted = await tx.providerModel.findFirst({
            where: {
              providerAccountId: input.accountId,
              upstreamModelId: input.upstreamModelId,
              deletedAt: { not: null },
            },
            select: { id: true, type: true },
          });
          if (deleted) {
            if (deleted.type !== input.type)
              throw new ORPCError("CONFLICT", {
                message: "This model was used before with another type.",
              });
            await tx.providerModel.update({
              where: { id: deleted.id },
              data: {
                deletedAt: null,
                enabled: false,
                displayName: input.displayName ?? null,
                contextWindow,
                maxOutputTokens,
                nativeCapabilities: nativeCapabilities ?? Prisma.DbNull,
              },
            });
            await importCatalogPrice(tx, deleted.id);
            return withTarget(deleted.id);
          }
          const model = await tx.providerModel.create({
            data: {
              userId,
              providerAccountId: input.accountId,
              upstreamModelId: input.upstreamModelId,
              displayName: input.displayName ?? null,
              type: input.type,
              contextWindow,
              maxOutputTokens,
              ...(nativeCapabilities ? { nativeCapabilities } : {}),
              enabled: false,
            },
            select: { id: true },
          });
          await importCatalogPrice(tx, model.id);
          await audit(tx, context, {
            accountId: input.accountId,
            action: "provider.model.create",
            after: { modelId: model.id, upstreamModelId: input.upstreamModelId },
          });
          return withTarget(model.id);
        });
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ORPCError("CONFLICT", { message: "This model is already on the account." });
        throw error;
      }
      return modelView(
        await prisma.providerModel.findUniqueOrThrow({
          where: { id: modelId },
          select: MODEL_SELECT,
        }),
      );
    }),
    update: contractProcedure(c.models.update).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const model = await prisma.providerModel.findFirst({
        where: { id: input.modelId, userId, deletedAt: null },
        select: {
          id: true,
          providerAccountId: true,
          type: true,
          enabled: true,
          upstreamModelId: true,
          contextWindow: true,
          maxOutputTokens: true,
          Account: { select: { providerType: true } },
        },
      });
      if (!model) throw notFound("That provider model does not exist.");
      const checkLlmBounds = (state: {
        type: string;
        enabled?: boolean;
        contextWindow: number | null;
        maxOutputTokens: number | null;
      }) => {
        const nextEnabled = input.enabled !== undefined ? input.enabled : state.enabled === true;
        if (!nextEnabled || state.type !== "LLM") return;
        const contextWindow =
          input.contextWindow !== undefined ? input.contextWindow : state.contextWindow;
        const maxOutputTokens =
          input.maxOutputTokens !== undefined ? input.maxOutputTokens : state.maxOutputTokens;
        // Cloud requests are bounded (and their spend reserved) by both limits: without them
        // the model would be on and refuse every request.
        if (contextWindow === null || maxOutputTokens === null)
          throw new ORPCError("BAD_REQUEST", {
            message: "Set the model's context window and maximum output tokens before using it.",
          });
      };
      checkLlmBounds(model);
      const nativeCapabilities =
        input.surfaces === undefined
          ? undefined
          : modelInventory({
              providerType: model.Account.providerType,
              type: model.type,
              upstreamModelId: model.upstreamModelId,
              surfaces: input.surfaces,
              catalog:
                model.type === "LLM" && isOpenRouterAccount(model.Account.providerType)
                  ? await openRouterCatalogModel(model.upstreamModelId)
                  : null,
            });
      // New APIs change where the model's requests go: they decide under its target fences.
      const reroutes = input.enabled === false || nativeCapabilities !== undefined;
      await graphWrite(
        [userId],
        async (tx) => {
          await assertModelLive(tx, userId, model.id);
          const liveModel = await tx.providerModel.findFirst({
            where: { id: model.id, userId, deletedAt: null },
            select: {
              type: true,
              enabled: true,
              contextWindow: true,
              maxOutputTokens: true,
            },
          });
          if (!liveModel) throw notFound("That provider model does not exist.");
          checkLlmBounds(liveModel);
          await tx.providerModel.update({
            where: { id: model.id },
            data: {
              ...(nativeCapabilities !== undefined ? { nativeCapabilities } : {}),
              ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
              ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
              ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
              ...(input.maxOutputTokens !== undefined
                ? { maxOutputTokens: input.maxOutputTokens }
                : {}),
            },
          });
          // A disabled model leaves the pools that try it.
          if (input.enabled === false) await dropCloudMembers(tx, [model.id]);
          await audit(tx, context, {
            accountId: model.providerAccountId,
            action: "provider.model.update",
            after: {
              modelId: model.id,
              enabled: input.enabled ?? null,
              ...(input.surfaces ? { surfaces: input.surfaces } : {}),
            },
          });
        },
        (tx) =>
          reroutes ? modelTargetFences(tx, { providerModelIds: [model.id] }) : Promise.resolve([]),
      );
      return modelView(
        await prisma.providerModel.findUniqueOrThrow({
          where: { id: model.id },
          select: MODEL_SELECT,
        }),
      );
    }),
    delete: contractProcedure(c.models.delete).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const model = await prisma.providerModel.findFirst({
        where: { id: input.modelId, userId, deletedAt: null },
        select: { id: true, providerAccountId: true },
      });
      if (!model) throw notFound("That provider model does not exist.");
      await graphWrite(
        [userId],
        async (tx) => {
          await assertModelLive(tx, userId, model.id);
          await dropCloudMembers(tx, [model.id]);
          await tx.providerModel.update({
            where: { id: model.id },
            data: { enabled: false, deletedAt: new Date() },
          });
          await audit(tx, context, {
            accountId: model.providerAccountId,
            action: "provider.model.delete",
            after: { modelId: model.id },
          });
        },
        (tx) => modelTargetFences(tx, { providerModelIds: [model.id] }),
      );
      return { ok: true as const };
    }),
  },

  pricing: {
    list: contractProcedure(c.pricing.list).handler(async ({ input, context }) => {
      const rows = await prisma.providerPricingVersion.findMany({
        where: { providerModelId: input.modelId, userId: userIdOf(context) },
        orderBy: { createdAt: "desc" },
      });
      return { versions: rows.map(pricingView) };
    }),
    create: contractProcedure(c.pricing.create).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      if (Object.values(input.pricing).some((value) => value.startsWith("-")))
        throw new ORPCError("BAD_REQUEST", { message: "Prices cannot be negative." });
      if (input.pricing.input === undefined || input.pricing.output === undefined)
        throw new ORPCError("BAD_REQUEST", {
          message: "Give at least an input and an output price.",
        });
      const model = await prisma.providerModel.findFirst({
        where: { id: input.modelId, userId, deletedAt: null },
        select: { id: true, providerAccountId: true },
      });
      if (!model) throw notFound("That provider model does not exist.");
      const row = await graphWrite([userId], async (tx) => {
        await assertModelLive(tx, userId, model.id);
        const existing = await tx.providerPricingVersion.findMany({
          where: { providerModelId: model.id },
          select: { version: true },
        });
        const highest = Math.max(
          0,
          ...existing.map((row) => Number.parseInt(row.version.replace(/^v/, ""), 10) || 0),
        );
        return tx.providerPricingVersion.create({
          data: {
            userId,
            providerAccountId: model.providerAccountId,
            providerModelId: model.id,
            version: `v${highest + 1}`,
            currency: input.currency,
            status: "DRAFT",
            activatedAt: null,
            confidence: "CALCULATED",
            // The shape the server's pricing parser reads (per million tokens, fail closed).
            pricing: { ratesPerMillion: input.pricing },
            chargeRules: CATALOG_CHARGE_RULES,
            ...(input.effectiveAt
              ? { effectiveAt: new Date(input.effectiveAt) }
              : { effectiveAt: new Date() }),
          },
        });
      });
      return pricingView(row);
    }),
    activate: contractProcedure(c.pricing.activate).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const draft = await prisma.providerPricingVersion.findFirst({
        where: { id: input.versionId, userId, status: "DRAFT" },
        select: { id: true, providerModelId: true, effectiveAt: true },
      });
      if (!draft) throw notFound("That draft price does not exist.");
      const row = await graphWrite(
        [userId],
        async (tx) => {
          await assertModelLive(tx, userId, draft.providerModelId);
          await assertPriceIn(tx, userId, draft.id, "DRAFT");
          const now = new Date();
          // One active price per model: the previous one retires when this one starts, so a
          // future draft leaves no gap without a price.
          const handover = draft.effectiveAt > now ? draft.effectiveAt : now;
          const sameEffective = await tx.providerPricingVersion.findFirst({
            where: {
              providerModelId: draft.providerModelId,
              userId,
              status: "ACTIVE",
              effectiveAt: draft.effectiveAt,
            },
            select: { id: true },
          });
          if (sameEffective) {
            throw new ORPCError("CONFLICT", {
              message: "An active price already takes effect at that time.",
            });
          }
          await tx.providerPricingVersion.updateMany({
            where: {
              providerModelId: draft.providerModelId,
              userId,
              status: "ACTIVE",
              effectiveAt: { lt: handover },
            },
            data: { status: "RETIRED", retiredAt: handover },
          });
          return tx.providerPricingVersion.update({
            where: { id: draft.id },
            data: { status: "ACTIVE", activatedAt: now },
          });
        },
        async () => [fences.pricing(userId, draft.providerModelId)],
      );
      return pricingView(row);
    }),
    retire: contractProcedure(c.pricing.retire).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const active = await prisma.providerPricingVersion.findFirst({
        where: { id: input.versionId, userId, status: "ACTIVE" },
        select: { id: true, providerModelId: true, effectiveAt: true },
      });
      if (!active) throw notFound("That active price does not exist.");
      const now = new Date();
      if (now <= active.effectiveAt)
        throw new ORPCError("BAD_REQUEST", { message: "A price retires after it took effect." });
      const row = await graphWrite(
        [userId],
        async (tx) => {
          await assertPriceIn(tx, userId, active.id, "ACTIVE");
          return tx.providerPricingVersion.update({
            where: { id: active.id },
            data: { status: "RETIRED", retiredAt: now },
          });
        },
        async () => [fences.pricing(userId, active.providerModelId)],
      );
      return pricingView(row);
    }),
    delete: contractProcedure(c.pricing.delete).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const draft = await prisma.providerPricingVersion.findFirst({
        where: { id: input.versionId, userId, status: "DRAFT" },
        select: { id: true },
      });
      if (!draft) throw notFound("That draft price does not exist.");
      await graphWrite([userId], async (tx) => {
        await assertPriceIn(tx, userId, draft.id, "DRAFT");
        await tx.providerPricingVersion.delete({ where: { id: draft.id } });
      });
      return { ok: true as const };
    }),
  },

  catalog: {
    search: contractProcedure(c.catalog.search).handler(async ({ input }) => {
      const result = await openRouterCatalog().get();
      if (result.status !== "ok") return { models: [] };
      const found = searchCatalog(result.models, {
        query: input.query,
        limit: CATALOG_SEARCH_MAX_LIMIT,
      }).items.filter((model) => !input.type || catalogType(model) === input.type);
      return {
        models: found.map((model) => ({
          id: model.id,
          name: model.name,
          type: catalogType(model),
          contextWindow: model.contextLength,
          maxOutputTokens: model.maxCompletionTokens,
        })),
      };
    }),
  },

  usage: {
    list: contractProcedure(c.usage.list).handler(async ({ input, context }) => {
      const rows = await prisma.usageLedger.findMany({
        where: {
          userId: userIdOf(context),
          ...(input.accountId ? { providerAccountId: input.accountId } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: input.limit + 1,
        ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
        select: {
          id: true,
          createdAt: true,
          providerModelId: true,
          poolId: true,
          inputTokens: true,
          outputTokens: true,
          cacheReadTokens: true,
          cacheWriteTokens: true,
          reasoningTokens: true,
          toolTokens: true,
          additionalBillableTokens: true,
          additionalInputTokens: true,
          additionalOutputTokens: true,
          rawUsage: true,
          settledCost: true,
          currency: true,
          confidence: true,
        },
      });
      const page = rows.slice(0, input.limit);
      return {
        items: page.map((row) => ({
          id: row.id,
          createdAt: row.createdAt.toISOString(),
          providerModelId: row.providerModelId,
          poolId: row.poolId,
          // The ledger keeps every category apart from input and output; the view shows
          // the provider's own prompt and completion counts.
          ...usageLedgerTokenTotals(row),
          cost: row.settledCost === null ? null : moneyString(row.settledCost),
          currency: row.currency,
          confidence: row.confidence,
        })),
        nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
      };
    }),
  },

  attempts: {
    list: contractProcedure(c.attempts.list).handler(async ({ input, context }) => {
      const rows = await prisma.attempt.findMany({
        where: {
          userId: userIdOf(context),
          kind: "CLOUD",
          ...(input.accountId ? { providerAccountId: input.accountId } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: input.limit + 1,
        ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
        select: {
          id: true,
          requestId: true,
          createdAt: true,
          state: true,
          providerModelId: true,
          httpStatusCode: true,
          errorClass: true,
          terminalReason: true,
        },
      });
      const page = rows.slice(0, input.limit);
      return {
        items: page.map(({ terminalReason, ...row }) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
          // A plain outcome is the state itself; a skip or failure names its cause.
          reason:
            terminalReason && !["COMPLETED", "FAILED", "CANCELLED"].includes(terminalReason)
              ? terminalReason
              : null,
        })),
        nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
      };
    }),
  },

  spendCaps: {
    set: contractProcedure(c.spendCaps.set).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      if (input.monthlyLimit.startsWith("-"))
        throw new ORPCError("BAD_REQUEST", { message: "A cap cannot be negative." });
      const account = await ownedAccount(userId, input.accountId);
      await graphWrite(
        [userId],
        async (tx) => {
          await assertAccountLive(tx, userId, account.id);
          // Decide under the fences: another tab may have set or cleared it meanwhile.
          const cap = await tx.spendCap.findUnique({
            where: { providerAccountId: account.id },
            select: { id: true, version: true, currency: true },
          });
          // A limit-only edit keeps the cap's currency; a new cap defaults to USD.
          const currency = input.currency ?? cap?.currency ?? "USD";
          // Any set (a first cap, or one set again after a clear included) names the one
          // currency the account has spent in this month. Exact under the account's spend
          // fence: no cloud admission on it runs meanwhile.
          const spentIn = await providerAccountSpendCurrencies(tx, {
            providerAccountId: account.id,
          });
          if (spentIn.some((spent) => spent !== currency))
            throw refuse(
              "cap_currency_has_spend",
              "The cap's currency must be the one this account has spent in this month.",
            );
          if (cap) {
            // Reservations snapshot the cap version; every limit change bumps it.
            await tx.spendCap.update({
              where: { id: cap.id },
              data: { monthlyLimit: input.monthlyLimit, currency, version: cap.version + 1 },
            });
          } else
            await tx.spendCap.create({
              data: {
                userId,
                scope: "PROVIDER_ACCOUNT",
                providerAccountId: account.id,
                monthlyLimit: input.monthlyLimit,
                currency,
              },
            });
          await audit(tx, context, {
            accountId: account.id,
            action: "spend_cap.update",
            after: { monthlyLimit: input.monthlyLimit, currency },
          });
        },
        async (tx) => {
          // The cap subject: every cloud admission on the account holds it.
          const cap = await tx.spendCap.findUnique({
            where: { providerAccountId: account.id },
            select: { id: true },
          });
          return [fences.spendAccount(account.id), ...(cap ? [fences.spendCap(cap.id)] : [])];
        },
      );
      return spendFor(await ownedAccount(userId, account.id));
    }),
    clear: contractProcedure(c.spendCaps.clear).handler(async ({ input, context }) => {
      const userId = userIdOf(context);
      const account = await ownedAccount(userId, input.accountId);
      const cap = account.SpendCap;
      if (cap)
        await graphWrite(
          [userId],
          async (tx) => {
            await assertAccountLive(tx, userId, account.id);
            // Cleared by another tab meanwhile (and maybe set again: a new cap): nothing of
            // this cap is left to clear, and that request audited it.
            const cleared = await tx.spendCap.deleteMany({ where: { id: cap.id } });
            if (cleared.count === 0) return;
            await audit(tx, context, { accountId: account.id, action: "spend_cap.clear" });
          },
          async () => [fences.spendAccount(account.id), fences.spendCap(cap.id)],
        );
      return spendFor(await ownedAccount(userId, account.id));
    }),
  },
};

function pricingView(row: {
  id: string;
  providerModelId: string;
  version: string;
  status: "DRAFT" | "ACTIVE" | "RETIRED";
  currency: string;
  confidence: "REPORTED" | "CALCULATED" | "ESTIMATED";
  pricing: Prisma.JsonValue;
  effectiveAt: Date;
  activatedAt: Date | null;
  retiredAt: Date | null;
}) {
  const stored =
    typeof row.pricing === "object" && row.pricing !== null && !Array.isArray(row.pricing)
      ? row.pricing.ratesPerMillion
      : null;
  const pricing =
    typeof stored === "object" && stored !== null && !Array.isArray(stored) ? stored : {};
  return {
    id: row.id,
    providerModelId: row.providerModelId,
    version: row.version,
    status: row.status,
    currency: row.currency,
    confidence: row.confidence,
    pricing: Object.fromEntries(
      Object.entries(pricing).flatMap(([key, value]) =>
        typeof value === "string" ? [[key, moneyString(value)]] : [],
      ),
    ),
    effectiveAt: row.effectiveAt.toISOString(),
    activatedAt: row.activatedAt?.toISOString() ?? null,
    retiredAt: row.retiredAt?.toISOString() ?? null,
  };
}
