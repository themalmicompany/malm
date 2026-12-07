import { z } from 'zod';

export const packageJsonSchema = z.object({
  name: z.string().optional(),
  version: z.string().optional(),
});
export const releaseContractSchema = z.object({ package: z.unknown().optional() });
export const releasePackageSchema = z.object({
  directory: z.string().optional(),
  name: z.string().optional(),
});
export const validatedReleasePackageSchema = z.object({
  directory: z.string(),
  name: z.string(),
});
export const releaseResultSchema = z.object({
  package: z.string(),
  sha256: z.string(),
  tarball: z.string(),
  version: z.string(),
});
export const packedTarballSchema = z.object({ filename: z.string() });
export const packedTarballsSchema = z.array(packedTarballSchema);
export const cliVersionEnvelopeSchema = z.object({
  data: z.object({ version: z.string() }).optional(),
});
