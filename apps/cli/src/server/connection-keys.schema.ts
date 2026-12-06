import { z } from 'zod';

/** A key id the API's key file accepts: 1 to 64 letters, digits, `_` or `-`. */
const keyIdPattern = /^[a-zA-Z0-9_-]{1,64}$/u;

/**
 * The connection key file `apps/api/src/connections` reads. The shape and its
 * rules mirror that package's `keyFileSchema`: the API rejects anything else at
 * startup, so a file written here must satisfy the same contract.
 */
export const connectionKeyFileSchema = z.strictObject({
  active: z.string().regex(keyIdPattern),
  keys: z.record(z.string().regex(keyIdPattern), z.string().regex(/^[a-f0-9]{64}$/u)),
});

export type ConnectionKeyFile = z.infer<typeof connectionKeyFileSchema>;

/** The Secret manifest the CLI pipes into `kubectl create`, with the key file inline. */
export const connectionKeysSecretManifestSchema = z.object({
  apiVersion: z.literal('v1'),
  kind: z.literal('Secret'),
  metadata: z.object({
    name: z.string().min(1),
    namespace: z.string().min(1),
    labels: z.record(z.string(), z.string()),
  }),
  type: z.literal('Opaque'),
  stringData: z.record(z.string(), z.string()),
});
