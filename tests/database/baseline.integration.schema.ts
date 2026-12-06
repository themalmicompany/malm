import { z } from 'zod';

export const postgresErrorSchema = z
  .object({
    cause: z.object({ code: z.string() }).loose(),
  })
  .loose();
export const organizationRowSchema = z.object({ org_id: z.string() });
