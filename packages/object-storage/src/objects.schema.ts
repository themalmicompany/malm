import { z } from 'zod';

export const objectStoreConfigSchema = z.object({
  endpoint: z.url(),
  region: z.string().min(1),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  forcePathStyle: z.boolean().default(true),
  operationTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export const connectionResetSchema = z.object({ code: z.literal('ECONNRESET') });
export const jsonValueSchema = z.json();
export const metadataLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(2 * 1024 ** 2);
export { objectReferenceSchema, verifiedObjectSchema, objectChunkSchema } from '@malm/contracts';
/** Deploy cleanup may address only the reusable staged prefix and never a release or evidence key. */
export const stagedObjectKeySchema = z
  .string()
  .regex(/^staged\/[a-f0-9]{40}\/[A-Za-z0-9._/-]{1,200}$/u)
  .refine((key) => !key.includes('..'));
