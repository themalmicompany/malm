import { parseJson } from '@malm/contracts';
import type { z } from 'zod';
import {
  connectionKeysManifest,
  connectionKeysSecretKey,
  connectionKeysSecretName,
  createConnectionKeyFile,
  parseConnectionKeyFile,
} from '../../connection-keys.ts';
import { redactToolOutput, required, serverError } from '../../failures.ts';
import type { runProcess } from '../../process.ts';
import { kubernetesSecretSchema } from '../../server.schema.ts';
import { ownershipLabel, ownershipValue, serverNamespace, type ToolTarget } from '../names.ts';
import { kubectlContainer } from '../tools.ts';

/**
 * Read the connection key file the cluster already holds. An absent Secret is
 * `undefined`; a Secret whose file the API would reject is refused, because a
 * replacement key would make every stored connection unreadable.
 */
const readConnectionKeysSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<string | undefined> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'secret',
      connectionKeysSecretName,
      '--ignore-not-found',
      '--output',
      'json',
    ]),
    'CONNECTION_KEYS_QUERY_FAILED',
    'kubectl could not check the local connection keys Secret.',
    'Check the cluster connection, then run malm server up again. Nothing was installed.',
  );
  const text = result.stdout.trim();
  if (!text) {
    return undefined;
  }
  const invalid = () =>
    serverError(
      'CONNECTION_KEYS_INVALID',
      `The Secret ${connectionKeysSecretName} in namespace ${serverNamespace} does not hold a connection key file the API can read.`,
      `Restore ${connectionKeysSecretKey} in that Secret from the file the API last used, then run malm server up again. A new key would make every stored connection unreadable, so this command will not replace the file. If no stored connection matters, delete the Secret, and the next malm server up creates a new key.`,
      { secret: connectionKeysSecretName, file: connectionKeysSecretKey },
    );
  let secret: z.infer<typeof kubernetesSecretSchema>;
  try {
    secret = kubernetesSecretSchema.parse(parseJson(text));
  } catch {
    throw invalid();
  }
  const encoded = secret.data?.[connectionKeysSecretKey];
  if (encoded === undefined) {
    throw invalid();
  }
  const keyFile = Buffer.from(encoded, 'base64').toString('utf8');
  if (parseConnectionKeyFile(keyFile) === undefined) {
    throw invalid();
  }
  return keyFile;
};

/**
 * Create the connection keys Secret through kubectl's stdin, never an argument.
 * `create` rather than `apply`, because client-side apply copies the whole
 * manifest, key material included, into the last-applied annotation.
 */
const writeConnectionKeysSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<void> => {
  const result = await run(
    [...kubectlContainer(serverNamespace, { stdin: true, target }), 'create', '-f', '-'],
    {
      input: connectionKeysManifest({
        namespace: serverNamespace,
        labels: { [ownershipLabel]: ownershipValue },
        keyFile: createConnectionKeyFile(),
      }),
    },
  );
  if (result.code === 0) {
    return;
  }
  // A Secret created between the read and this call is the reuse case; it still
  // has to hold a key file the API accepts before Helm mounts it.
  if (/AlreadyExists/u.test(result.stderr)) {
    await readConnectionKeysSecret(run, target);
    return;
  }
  const stderr = redactToolOutput(result.stderr);
  throw serverError(
    'CONNECTION_KEYS_WRITE_FAILED',
    'The local connection keys Secret could not be created.',
    'Check that the malm namespace exists and the context may create Secrets, then run malm server up again. Nothing was installed.',
    stderr ? { stderr } : {},
  );
};

/**
 * Keep one connection keys Secret in the release namespace before Helm mounts
 * it into the API and the report publisher. An existing Secret is reused as it
 * is: regenerating the key would make every stored connection unreadable.
 */
export const prepareConnectionKeys = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<void> => {
  if ((await readConnectionKeysSecret(run, target)) !== undefined) {
    return;
  }
  await writeConnectionKeysSecret(run, target);
};
