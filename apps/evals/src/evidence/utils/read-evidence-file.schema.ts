import { z } from 'zod';

export const evidenceSourceSchema = <T extends z.ZodType>(data: T) =>
  z.union([
    z.object({ status: z.literal('available'), path: z.string(), data }),
    z.object({
      status: z.enum(['pending', 'unavailable']),
      path: z.string(),
      reason: z.enum(['missing', 'unreadable', 'invalid', 'outside_run', 'not_file']),
    }),
  ]);
export const enoentErrorSchema = z.object({ code: z.literal('ENOENT') });
