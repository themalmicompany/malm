import { z } from 'zod';

/** The holder recorded in a refresh lock; the pid lets a later process clear a stale one. */
export const refreshLockSchema = z.object({
  pid: z.number().int().positive(),
  created_at: z.string(),
  token: z.string(),
});
