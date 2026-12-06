import { z } from 'zod';
import { sha256Schema } from '../inputs.schema.ts';

const hash = sha256Schema;
export const runtimeImageSchema = z.strictObject({
  kind: z.enum(['agent', 'judge']),
  installations: z
    .array(z.string().regex(/^(opencode|codex|claude)@\d+\.\d+\.\d+$/u))
    .min(1)
    .max(3),
  reference: z.string().regex(/^malm-(eval-runtime|judge):[a-f0-9]{64}$/u),
  image_id: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  unpacked_bytes: z
    .number()
    .int()
    .positive()
    .max(16 * 1024 ** 3),
  image_bytes: z
    .number()
    .int()
    .positive()
    .max(16 * 1024 ** 3),
  archive: z.strictObject({
    key: z.string().regex(/^runtime-images\/objects\/[a-f0-9]{64}\.tar\.gz$/u),
    sha256: hash,
    bytes: z
      .number()
      .int()
      .positive()
      .max(4 * 1024 ** 3),
  }),
});

export const runtimeImagesSchema = z
  .strictObject({
    schema_version: z.literal(1),
    platform: z.enum(['linux/amd64', 'linux/arm64']),
    recipe_sha256: hash,
    images: z.array(runtimeImageSchema).min(1).max(7),
  })
  .superRefine((catalog, context) => {
    const references = new Set<string>();
    for (const image of catalog.images) {
      if (
        references.has(image.reference) ||
        new Set(image.installations).size !== image.installations.length ||
        image.archive.key !== `runtime-images/objects/${image.archive.sha256}.tar.gz` ||
        !image.reference.startsWith(
          image.kind === 'agent' ? 'malm-eval-runtime:' : 'malm-judge:',
        ) ||
        (image.kind === 'judge' && image.installations.length !== 1)
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Runtime catalog image identity is inconsistent.',
        });
      }
      references.add(image.reference);
    }
  });
export type RuntimeImage = z.infer<typeof runtimeImageSchema>;

export const inspectedRuntimeImageSchema = z
  .array(
    z.object({
      Id: runtimeImageSchema.shape.image_id,
      Os: z.literal('linux'),
      Architecture: z.enum(['amd64', 'arm64']),
      Size: runtimeImageSchema.shape.unpacked_bytes,
    }),
  )
  .length(1);
