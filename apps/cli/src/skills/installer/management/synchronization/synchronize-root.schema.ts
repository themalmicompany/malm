import { z } from 'zod';
import { managedManifestSchema } from '../../manifest.schema.ts';

export const transactionRecordSchema = z.object({
  old_manifest: managedManifestSchema.nullable(),
  new_manifest: managedManifestSchema,
});
