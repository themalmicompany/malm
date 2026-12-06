import { z } from 'zod';
import { imageInspectionSchema } from '../containers/containers.schema.ts';

export const ownedImageIdentitySchema = imageInspectionSchema.pick({
  Id: true,
  Os: true,
  Architecture: true,
});

export const ownedImageExportSchema = z
  .object({
    archive: z.string().startsWith('/'),
    directory: z.string().startsWith('/').optional(),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    image_id: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    bytes: z.number().int().positive(),
  })
  .strict();
