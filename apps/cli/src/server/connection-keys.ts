import { randomBytes, randomUUID } from 'node:crypto';
import { connectionKeyFileSchema, type ConnectionKeyFile } from './connection-keys.schema.ts';

/** The Secret the chart mounts as the connection key file in the release namespace. */
export const connectionKeysSecretName = 'malm-connections';

/** The key inside that Secret; `connections.key` defaults to the same name. */
export const connectionKeysSecretKey = 'connection-keys.json';

/** A new key file: one 32-byte key under a fresh id, which the API accepts as active. */
export const createConnectionKeyFile = (): ConnectionKeyFile => {
  const active = randomUUID();
  return { active, keys: { [active]: randomBytes(32).toString('hex') } };
};

/** Read a key file the cluster already holds; anything the API would reject is undefined. */
export const parseConnectionKeyFile = (text: string): ConnectionKeyFile | undefined => {
  try {
    const parsed = connectionKeyFileSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The Secret manifest for kubectl's stdin. It uses `stringData`, so the key
 * material travels inside the piped document rather than in the process argv.
 */
export const connectionKeysManifest = (options: {
  namespace: string;
  labels: Record<string, string>;
  keyFile: ConnectionKeyFile;
}): string =>
  `${JSON.stringify(
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: connectionKeysSecretName,
        namespace: options.namespace,
        labels: options.labels,
      },
      type: 'Opaque',
      stringData: { [connectionKeysSecretKey]: JSON.stringify(options.keyFile) },
    },
    null,
    2,
  )}\n`;
