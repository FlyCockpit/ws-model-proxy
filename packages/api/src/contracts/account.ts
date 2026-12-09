/**
 * Account, admin and kept plumbing: `app`, `auth` (kept unchanged), `settings` (per user),
 * `users` (admin, kept), `adminObservability`, `adminSettings`.
 */
import { isValidForwarderSlug } from "@ws-model-proxy/config/forwarder-identifiers";
import { SUPPORTED_LOCALES } from "@ws-model-proxy/config/locales";
import { SHARE_INVITE_TOKEN_PATTERN } from "@ws-model-proxy/config/share-invite";
import { z } from "zod";
import {
  emailSchema,
  INSTANCE_PHASE,
  idSchema,
  isoDateSchema,
  MODEL_TYPE,
  NODE_CONNECTION,
  NODE_TRUST,
  nameSchema,
  noInputSchema,
  REQUEST_STATUS,
  RUNTIME_KIND,
} from "./common";
import { mutation, query } from "./procedure";

const successSchema = z.object({ success: z.literal(true) }).strict();
/** An account slug a person chooses (as at sign-up): the forwarder slug shape, not reserved. */
const userSlugSchema = z
  .string()
  .trim()
  .refine(isValidForwarderSlug, "3–63 lowercase letters, digits and inner hyphens; not reserved.");
const localeSchema = z.enum(SUPPORTED_LOCALES);

const adminPageInput = {
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(25),
  ownerQuery: z.string().trim().min(1).max(200).optional(),
};
function adminPageOf<T extends z.ZodType>(item: T) {
  return z
    .object({
      items: z.array(item),
      total: z.number().int(),
      page: z.number().int(),
      pageSize: z.number().int(),
      /** `total` is a lower bound (a capped count, or an owner query that matched too many). */
      partial: z.literal(true).optional(),
    })
    .strict();
}
const ownerRefSchema = z
  .object({ id: idSchema, email: z.string(), name: z.string(), slug: z.string() })
  .strict();

export const appContract = {
  config: query(
    "public",
    noInputSchema,
    z
      .object({
        signupEnabled: z.boolean(),
        adminBootstrapSignupEnabled: z.boolean(),
        emailEnabled: z.boolean(),
      })
      .strict(),
    "Public sign-in/up page configuration (was appConfig).",
  ),
  flags: query(
    "session",
    noInputSchema,
    z
      .object({
        cloudEnabled: z.boolean(),
        privateNetworksAllowed: z.boolean(),
        mcpEnabled: z.boolean(),
        agentTokenNoExpiryAllowed: z.boolean(),
        agentTokenMaxLifetimeDays: z.number().int().min(1).max(3650),
      })
      .strict(),
    "Product switches of this server for a signed-in person (was deploymentFlags).",
  ),
  features: query(
    "admin",
    noInputSchema,
    z.record(z.string(), z.unknown()),
    "Admin inventory of server features (was deploymentFeatures; read-only).",
  ),
} as const;

export const authContract = {
  /** The sign-up page of an invite link (rate-limited like sign-in). */
  inviteInfo: query(
    "public",
    z.object({ token: z.string().regex(SHARE_INVITE_TOKEN_PATTERN) }).strict(),
    z
      .object({
        valid: z.boolean(),
        email: z.string().nullable(),
        ownerName: z.string().nullable(),
        /** What the invite shares: a pool's callable id or a runtime definition's name. */
        target: z
          .object({ kind: z.enum(["pool", "runtime"]), name: z.string() })
          .strict()
          .nullable(),
      })
      .strict(),
    "Public: who invited this e-mail to which pool or runtime definition (valid false for an unknown, used or expired link).",
  ),
  /** A signed-in person opening an invite link (rate-limited per user). */
  acceptInvite: mutation(
    "human",
    z.object({ token: z.string().regex(SHARE_INVITE_TOKEN_PATTERN) }).strict(),
    z.object({ result: z.enum(["accepted", "invalid", "own", "in_use"]) }).strict(),
    "Accept a pool or runtime invite link as the signed-in person, whatever their e-mail (the token is the proof). own: the invite is to something you own.",
  ),
  verifyEmailTransport: query(
    "public",
    noInputSchema,
    z.object({ ok: z.boolean() }).strict(),
    "Kept: whether email delivery works.",
  ),
  updateLocale: mutation(
    "session",
    z.object({ locale: localeSchema }).strict(),
    successSchema,
    "Kept: persist the UI locale.",
  ),
  passwordCapabilities: query(
    "session",
    noInputSchema,
    z.object({ canChangePassword: z.boolean() }).strict(),
    "Kept: whether this account can change its password.",
  ),
} as const;

export const userSettingsSchema = z
  .object({
    name: z.string(),
    email: z.string(),
    slug: z.string(),
    locale: localeSchema,
    operationalAlerts: z.boolean(),
    twoFactorEnabled: z.boolean(),
    onboardingDoneAt: isoDateSchema.nullable(),
  })
  .strict();

/** How many ids each Terminals-page order keeps. */
export const TERMINAL_ORDER_MAX = 200;
/** Terminal ids (tabs) or node ids, first first. */
const terminalOrderSchema = z.array(idSchema).max(TERMINAL_ORDER_MAX);

/**
 * Your order on the Terminals page, kept across sign-ins and devices. Ids not listed follow in
 * their usual order; ids of terminals or nodes that are gone are ignored.
 */
export const terminalLayoutSchema = z
  .object({ tabs: terminalOrderSchema, nodes: terminalOrderSchema })
  .strict();

export const settingsContract = {
  get: query("session", noInputSchema, userSettingsSchema, "Your profile and alerts."),
  terminalLayout: {
    get: query(
      "session",
      noInputSchema,
      terminalLayoutSchema,
      "Your order of terminal tabs and nodes on the Terminals page.",
    ),
    update: mutation(
      "human",
      z
        .object({
          /** Replaces the tab order (terminal ids). Absent: unchanged. */
          tabs: terminalOrderSchema.optional(),
          /** Replaces the node order (node ids). Absent: unchanged. */
          nodes: terminalOrderSchema.optional(),
        })
        .strict()
        .refine((input) => input.tabs !== undefined || input.nodes !== undefined, {
          message: "Set tabs or nodes.",
        }),
      terminalLayoutSchema,
      "Save your order of terminal tabs or nodes on the Terminals page.",
    ),
  },
  update: mutation(
    "human",
    z
      .object({
        name: nameSchema.optional(),
        /**
         * Your account slug, the first half of every callable ID of your pools (also for the
         * people they are shared with). Refused when a new callable ID would equal a model-name
         * alias of yours (name_aliased); a share holder's alias of that name keeps winning for them.
         */
        slug: userSlugSchema.optional(),
        locale: localeSchema.optional(),
        operationalAlerts: z.boolean().optional(),
      })
      .strict(),
    userSettingsSchema,
    "Change your name, slug, locale or alert e-mails.",
  ),
  onboarding: {
    complete: mutation(
      "human",
      noInputSchema,
      userSettingsSchema,
      "Dismiss or finish the getting-started checklist.",
    ),
  },
} as const;

export const adminUserSchema = z
  .object({
    id: idSchema,
    email: z.string(),
    slug: z.string(),
    name: z.string(),
    role: z.string(),
    emailVerified: z.boolean(),
    invitePending: z.boolean(),
    banned: z.boolean().nullable(),
    banReason: z.string().nullable(),
    banExpires: isoDateSchema.nullable(),
    deletionRequestedAt: isoDateSchema.nullable(),
    twoFactorEnabled: z.boolean().nullable(),
    createdAt: isoDateSchema,
  })
  .strict();

const inviteDeliverySchema = z.discriminatedUnion("emailSent", [
  z.object({ userId: idSchema, emailSent: z.literal(true) }).strict(),
  z
    .object({
      userId: idSchema,
      emailSent: z.literal(false),
      setPasswordUrl: z.string().url(),
      expiresAt: isoDateSchema,
    })
    .strict(),
]);

/** Kept from 0.3. "Archive" is the word everywhere (it bans the account in Better Auth). */
export const usersContract = {
  list: query(
    "admin",
    z
      .object({
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        search: z.string().trim().max(200).optional(),
      })
      .strict()
      .prefault({}),
    z
      .object({
        users: z.array(adminUserSchema),
        total: z.number().int(),
        limit: z.number().int(),
        offset: z.number().int(),
      })
      .strict(),
    "Admin: all accounts.",
  ),
  invite: mutation(
    "human_admin",
    z
      .object({
        email: emailSchema,
        name: nameSchema,
        slug: z
          .string()
          .regex(/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,62}$/)
          .optional(),
        role: z.enum(["admin", "user"]).default("user"),
        locale: z.enum(SUPPORTED_LOCALES),
      })
      .strict(),
    inviteDeliverySchema,
    "Admin: invite a person with a one-time set-password link that verifies their email. A link is returned only if email delivery fails or SMTP is absent.",
  ),
  resendInvite: mutation(
    "human_admin",
    z.object({ userId: idSchema }).strict(),
    inviteDeliverySchema,
    "Admin: resend a pending invite, invalidating earlier links.",
  ),
  setRole: mutation(
    "human_admin",
    z.object({ userId: idSchema, role: z.enum(["admin", "user"]) }).strict(),
    successSchema,
    "Admin: change a role (never your own admin role).",
  ),
  archive: mutation(
    "human_admin",
    z.object({ userId: idSchema, reason: z.string().trim().max(500).optional() }).strict(),
    successSchema,
    "Admin: archive an account (signed out, cannot sign in).",
  ),
  unarchive: mutation(
    "human_admin",
    z.object({ userId: idSchema }).strict(),
    successSchema,
    "Admin: restore an archived account.",
  ),
  remove: mutation(
    "human_admin",
    z.object({ userId: idSchema }).strict(),
    z.object({ success: z.literal(true), pending: z.boolean() }).strict(),
    "Admin: delete an account (deletion sweeper finishes it).",
  ),
} as const;

export const adminObservabilityContract = {
  nodes: query(
    "admin",
    z.object(adminPageInput).strict().prefault({}),
    adminPageOf(
      z
        .object({
          id: idSchema,
          slug: z.string(),
          owner: ownerRefSchema,
          connection: z.enum(NODE_CONNECTION),
          trust: z.enum(NODE_TRUST),
          version: z.string().nullable(),
          lastHeartbeatAt: isoDateSchema.nullable(),
          runningInstances: z.number().int(),
        })
        .strict(),
    ),
    "Admin: every node.",
  ),
  runtimes: query(
    "admin",
    z.object(adminPageInput).strict().prefault({}),
    adminPageOf(
      z
        .object({
          id: idSchema,
          slug: z.string(),
          owner: ownerRefSchema,
          kind: z.enum(RUNTIME_KIND),
          /** Null for a service runtime (no served model type). */
          modelType: z.enum(MODEL_TYPE).nullable(),
          /** Instances that are not stopped, newest first (at most 20). */
          instances: z.array(z.object({ id: idSchema, phase: z.enum(INSTANCE_PHASE) }).strict()),
        })
        .strict(),
    ),
    "Admin: every runtime and its instances.",
  ),
  pools: query(
    "admin",
    z.object(adminPageInput).strict().prefault({}),
    adminPageOf(
      z
        .object({
          id: idSchema,
          callableId: z.string(),
          owner: ownerRefSchema,
          modelType: z.enum(MODEL_TYPE),
          members: z.number().int(),
          shares: z.number().int(),
        })
        .strict(),
    ),
    "Admin: every pool.",
  ),
  relay: query(
    "admin",
    z.object(adminPageInput).strict().prefault({}),
    adminPageOf(
      z
        .object({
          id: idSchema,
          createdAt: isoDateSchema,
          owner: ownerRefSchema,
          status: z.enum(REQUEST_STATUS),
          callableId: z.string().nullable(),
          durationMs: z.number().int().nullable(),
          errorClass: z.string().nullable(),
          adapterError: z.string().nullable(),
        })
        .strict(),
    ),
    "Admin: request log across accounts (prompt-free).",
  ),
} as const;

export const serverSettingsSchema = z
  .object({
    deviceLoginEnabled: z.boolean(),
    signupEnabled: z.boolean(),
    forceTwoFactor: z.boolean(),
    mediaAssetTtlHours: z.number().int().min(1).max(168),
    mediaAttachmentMaxBytes: z.number().int().min(0),
  })
  .strict();

export const adminSettingsContract = {
  get: query("admin", noInputSchema, serverSettingsSchema, "Admin: server settings."),
  update: mutation(
    "human_admin",
    serverSettingsSchema.partial().strict(),
    serverSettingsSchema,
    "Admin: sign-up, forced 2FA, media retention and attachment cap.",
  ),
} as const;
