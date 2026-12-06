import { z } from 'zod';

export const lockRecordSchema = z
  .object({
    pid: z.number().int().positive(),
    created_at: z.string(),
    token: z.string(),
  })
  .strict();

export const mutationLockSchema = z.custom<{
  staleEntries: string[];
  release(): Promise<void>;
}>();
