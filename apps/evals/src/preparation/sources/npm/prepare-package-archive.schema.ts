import { z } from 'zod';

export const npmPackageDetailsSchema = z.object({
  name: z.string().regex(/\S/u),
  version: z.string().regex(/\S/u),
});
