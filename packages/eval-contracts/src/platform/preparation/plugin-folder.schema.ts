import { z } from 'zod';
import { inputPathSchema } from '../inputs.schema.ts';

/**
 * An uploaded plugin folder as the controller streams it to `preparationLocalSourcePath`:
 * the sealed input files under source.path, with paths relative to that folder.
 */
export const preparationPluginFolderSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: inputPathSchema,
            content: z.base64(),
            executable: z.literal(true).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20000),
  })
  .strict();
