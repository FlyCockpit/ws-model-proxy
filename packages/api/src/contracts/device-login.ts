import { z } from "zod";
import { idSchema, noInputSchema, okSchema } from "./common";
import { mutation, query } from "./procedure";

export const modelAccessSchema = z
  .object({
    poolIds: z
      .array(idSchema)
      .min(1)
      .max(256)
      .transform((ids) => [...new Set(ids)])
      .nullable(),
    expiresInDays: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365)]),
  })
  .strict();
export const deviceUserCodeSchema = z
  .string()
  .max(256)
  .transform((value) => value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase());
const codeInput = z.object({ userCode: deviceUserCodeSchema }).strict();
export const deviceLoginLookupSchema = z
  .object({
    userCode: z.string(),
    clientId: z.string(),
    clientName: z.string(),
    machineName: z.string().nullable(),
    scopes: z.array(z.string()),
    expiresAt: z.date(),
  })
  .strict();
export const deviceLoginContract = {
  status: query(
    "human",
    noInputSchema,
    z.object({ enabled: z.boolean() }).strict(),
    "Whether device login is enabled.",
  ),
  lookup: mutation(
    "human",
    codeInput,
    deviceLoginLookupSchema,
    "Review and bind a device user code to this person.",
  ),
  approve: mutation(
    "human",
    modelAccessSchema.extend({ userCode: deviceUserCodeSchema }).strict(),
    okSchema,
    "Approve one model grant for the device.",
  ),
  deny: mutation("human", codeInput, okSchema, "Deny a pending device request."),
} as const;
export type ModelAccess = z.infer<typeof modelAccessSchema>;
export type DeviceLoginLookup = z.infer<typeof deviceLoginLookupSchema>;
export const connectedAppSchema = z
  .object({
    id: idSchema,
    clientId: z.string(),
    clientName: z.string(),
    machineName: z.string().nullable(),
    scopes: z.array(z.string()),
    allPools: z.boolean(),
    pools: z.array(z.object({ id: idSchema, modelId: z.string(), name: z.string() }).strict()),
    createdAt: z.date(),
    lastUsedAt: z.date().nullable(),
    expiresAt: z.date().nullable(),
  })
  .strict();
export type ConnectedApp = z.infer<typeof connectedAppSchema>;
export const connectedAppsContract = {
  list: query(
    "human",
    noInputSchema,
    z.object({ apps: z.array(connectedAppSchema) }).strict(),
    "Active model API connections.",
  ),
  revoke: mutation(
    "human",
    z.object({ id: idSchema }).strict(),
    okSchema,
    "Revoke your model API connection.",
  ),
} as const;
