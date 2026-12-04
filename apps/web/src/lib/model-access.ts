import { z } from "zod";

export const modelAccessSchema = z.object({
  poolIds: z.array(z.string()).min(1).nullable(),
  expiresInDays: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365)]),
});

export type ModelAccess = z.infer<typeof modelAccessSchema>;
