import { z } from 'zod';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const reference = z
  .string()
  .regex(/^ghcr\.io\/themalmicompany\/malm-[a-z-]+@sha256:[a-f0-9]{64}$/u);

/** One runtime image and the agent CLIs it carries, as the sealed runtime catalog lists them. */
export const runtimeImageSchema = z
  .strictObject({
    kind: z.enum(['agent', 'reviewer']),
    reference,
    digest,
    installations: z
      .array(z.string().regex(/^(claude|codex|opencode)@\d+\.\d+\.\d+$/u))
      .min(1)
      .max(3),
  })
  .refine((image) => image.reference.endsWith(`@${image.digest}`), {
    error: 'The runtime image reference must end with its digest.',
  });

/** The sealed image set one architecture's CI job builds. */
export const platformImagesSchema = z.strictObject({
  api: reference,
  controller: reference,
  compute: reference,
  builder: reference,
  runtime_images: z.array(runtimeImageSchema).min(1).max(7),
  runtime_sha256: sha256,
  runtime_catalog_sha256: sha256,
});

/** One CI job's output: the platform it built and its image set. */
export const platformBuildSchema = platformImagesSchema.extend({
  platform: z.enum(['linux/amd64', 'linux/arm64']),
});

/** `server-images.json`: every digest `malm server up` pulls instead of building. */
export const serverImagesSchema = z.strictObject({
  schema_version: z.literal(1),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u),
  commit: z.string().regex(/^[a-f0-9]{40}$/u),
  platforms: z.strictObject({
    'linux/amd64': platformImagesSchema,
    'linux/arm64': platformImagesSchema,
  }),
});
export type ServerImages = z.infer<typeof serverImagesSchema>;

/** The sizes an image manifest lists; an index lists no layers. */
export const manifestSizesSchema = z.object({
  config: z.object({ size: z.number() }).optional(),
  layers: z.array(z.object({ size: z.number() })).optional(),
});
