import { z } from 'zod';
import { kubernetesSandboxProvider, sandboxProviderSchema } from '@malm/contracts';
import { sha256Schema } from '../inputs.schema.ts';
import { preparationImageExportSchema } from './image.schema.ts';

/** A provider reference or identity: one line of printable text, never a shell word list. */
const providerName = z.string().regex(/^[\x21-\x7e]+$/u);

/**
 * A prepared image a sandbox provider built and caches for one candidate. It
 * stands in for the registry image on provider runs: the provider owns the
 * build, so the record keeps the provider's own image identity and the hash of
 * the exact Dockerfile and build context it built instead of a registry digest.
 */
export const providerPreparedImageSchema = z
  .object({
    protocol: z.literal('provider_prepared_image_v1'),
    provider: sandboxProviderSchema
      .refine((kind) => kind !== kubernetesSandboxProvider, "Kubernetes builds in Malm's cluster.")
      .describe('The sandbox provider whose build service produced the image.'),
    image: providerName
      .max(512)
      .describe('The provider image reference a sandbox for this candidate starts from.'),
    image_id: providerName
      .max(256)
      .describe("The provider's own immutable identity for the built image."),
    dockerfile_sha256: sha256Schema.describe(
      'The Dockerfile Malm wrote and the provider built, by content hash.',
    ),
    dockerfile_bytes: z.number().int().positive(),
    context_sha256: sha256Schema.describe(
      'The build context Malm staged beside the Dockerfile, by canonical content hash.',
    ),
    platform: preparationImageExportSchema.shape.platform,
  })
  .strict()
  .describe(
    'A candidate image retained by a sandbox provider. Inspected like a registry image, but located and identified by the provider.',
  );
export type ProviderPreparedImage = z.infer<typeof providerPreparedImageSchema>;
