import { z } from 'zod';

const pluginDirectorySchema = z
  .object({ path: z.string().min(1), kind: z.literal('directory') })
  .strict();
const pluginFileSchema = z
  .object({ path: z.string().min(1), kind: z.literal('file'), content: z.string().optional() })
  .strict();

/** What `pluginTreeProof` reads from the installed plugin package. */
export const pluginTreeSchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    entries: z.array(z.discriminatedUnion('kind', [pluginDirectorySchema, pluginFileSchema])),
  })
  .strict();
