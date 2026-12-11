import { randomBytes, randomUUID } from 'node:crypto';
import { parseJson } from '@malm/contracts';
import { secretKeyFileSchema, type SecretKeyFile } from './secret-keys.schema.ts';

/** The Secret the chart mounts as the secret key file in the release namespace. */
export const secretKeysSecretName = 'malm-secret-keys';

/** The key inside that Secret; `secretKeys.key` defaults to the same name. */
export const secretKeysSecretKey = 'secret-keys.json';

/** A new key file: one 32-byte key under a fresh id, which the API accepts as active. */
export const createSecretKeyFile = (): SecretKeyFile => {
  const active = randomUUID();
  return { active, keys: { [active]: randomBytes(32).toString('hex') } };
};

/** Read a key file the cluster already holds; anything the API would reject is undefined. */
export const parseSecretKeyFile = (text: string): SecretKeyFile | undefined => {
  try {
    const parsed = secretKeyFileSchema.safeParse(parseJson(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The Secret manifest for kubectl's stdin. It uses `stringData`, so the key
 * material travels inside the piped document rather than in the process argv.
 */
export const secretKeysManifest = (options: {
  namespace: string;
  labels: Record<string, string>;
  keyFile: SecretKeyFile;
}): string =>
  `${JSON.stringify(
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: secretKeysSecretName,
        namespace: options.namespace,
        labels: options.labels,
      },
      type: 'Opaque',
      stringData: { [secretKeysSecretKey]: JSON.stringify(options.keyFile) },
    },
    null,
    2,
  )}\n`;
