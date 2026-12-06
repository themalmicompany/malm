import { z } from 'zod';
import { workerScopeSchema, supervisorIdentitySchema } from '../worker.schema.ts';
import { sha256Schema } from '../inputs.schema.ts';

export const workerTaskJournalSchema = workerScopeSchema
  .extend({
    schema_version: z.literal(1),
    fingerprint: sha256Schema,
    process: supervisorIdentitySchema,
    state: z.enum(['start_intent', 'pending_capture', 'unknown']),
    updated_at: z.iso.datetime(),
  })
  .strict();
