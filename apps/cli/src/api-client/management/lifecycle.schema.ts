import { z } from 'zod';
export const managementOptionsSchema = z
  .object({ projectDir: z.string().min(1).optional(), config: z.string().min(1).optional() })
  .strict();
