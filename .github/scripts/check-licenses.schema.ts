import { z } from 'zod';

export const pnpmLicensesSchema = z.record(
  z.string(),
  z.array(
    z.object({ name: z.string(), versions: z.array(z.string()), paths: z.array(z.string()) }),
  ),
);
export const platformSchema = z.object({ os: z.unknown().optional(), cpu: z.unknown().optional() });
export const lockSchema = z.object({
  packages: z.record(
    z.string(),
    z.object({
      version: z.string().optional(),
      license: z.string().optional(),
      dev: z.boolean().optional(),
    }),
  ),
});
export const manifestSchema = z.object({ license: z.string().optional() });
