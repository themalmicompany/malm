import { z } from 'zod';

/** A Secret manifest the CLI sends kubectl on stdin. */
export const secretManifestSchema = z.object({
  metadata: z.object({ name: z.string() }),
  data: z.record(z.string(), z.string()),
});

/** The options `requestApiJson` gets when execute POSTs a request. */
export const executionPostSchema = z.object({
  json: z.looseObject({
    request_id: z.string(),
    input_sha256: z.string(),
    auth: z.unknown().optional(),
  }),
});
