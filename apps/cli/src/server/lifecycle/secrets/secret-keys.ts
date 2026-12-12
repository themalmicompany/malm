import { parseJson } from '@malm/contracts';
import type { z } from 'zod';
import {
  secretKeysManifest,
  secretKeysSecretKey,
  secretKeysSecretName,
  createSecretKeyFile,
  parseSecretKeyFile,
} from '../../secret-keys.ts';
import { redactToolOutput, required, serverError } from '../../failures.ts';
import type { runProcess } from '../../process.ts';
import { kubernetesSecretSchema } from '../../server.schema.ts';
import { ownershipLabel, ownershipValue, serverNamespace, type ToolTarget } from '../names.ts';
import { kubectlContainer } from '../tools.ts';

/**
 * Read the secret key file the cluster already holds. An absent Secret is
 * `undefined`; a Secret whose file the API would reject is refused, because a
 * replacement key would make every stored secret unreadable.
 */
const readSecretKeysSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<string | undefined> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'secret',
      secretKeysSecretName,
      '--ignore-not-found',
      '--output',
      'json',
    ]),
    'SECRET_KEYS_QUERY_FAILED',
    'kubectl could not check the local secret keys Secret.',
    'Check the cluster connection, then run malm server up again. Nothing was installed.',
  );
  const text = result.stdout.trim();
  if (!text) {
    return undefined;
  }
  const invalid = () =>
    serverError(
      'SECRET_KEYS_INVALID',
      `The Secret ${secretKeysSecretName} in namespace ${serverNamespace} does not hold a secret key file the API can read.`,
      `Restore ${secretKeysSecretKey} in that Secret from the file the API last used, then run malm server up again. A new key would make every stored secret unreadable, so this command will not replace the file. If no stored secret matters, delete the Secret, and the next malm server up creates a new key.`,
      { secret: secretKeysSecretName, file: secretKeysSecretKey },
    );
  let secret: z.infer<typeof kubernetesSecretSchema>;
  try {
    secret = kubernetesSecretSchema.parse(parseJson(text));
  } catch {
    throw invalid();
  }
  const encoded = secret.data?.[secretKeysSecretKey];
  if (encoded === undefined) {
    throw invalid();
  }
  const keyFile = Buffer.from(encoded, 'base64').toString('utf8');
  if (parseSecretKeyFile(keyFile) === undefined) {
    throw invalid();
  }
  return keyFile;
};

/**
 * Create the secret keys Secret through kubectl's stdin, never an argument.
 * `create` rather than `apply`, because client-side apply copies the whole
 * manifest, key material included, into the last-applied annotation.
 */
const writeSecretKeysSecret = async (run: typeof runProcess, target: ToolTarget): Promise<void> => {
  const result = await run(
    [...kubectlContainer(serverNamespace, { stdin: true, target }), 'create', '-f', '-'],
    {
      input: secretKeysManifest({
        namespace: serverNamespace,
        labels: { [ownershipLabel]: ownershipValue },
        keyFile: createSecretKeyFile(),
      }),
    },
  );
  if (result.code === 0) {
    return;
  }
  // A Secret created between the read and this call is the reuse case; it still
  // has to hold a key file the API accepts before Helm mounts it.
  if (/AlreadyExists/u.test(result.stderr)) {
    await readSecretKeysSecret(run, target);
    return;
  }
  const stderr = redactToolOutput(result.stderr);
  throw serverError(
    'SECRET_KEYS_WRITE_FAILED',
    'The local secret keys Secret could not be created.',
    'Check that the malm namespace exists and the context may create Secrets, then run malm server up again. Nothing was installed.',
    stderr ? { stderr } : {},
  );
};

/**
 * Keep one secret keys Secret in the release namespace before Helm mounts
 * it into the API and the report publisher. An existing Secret is reused as it
 * is: regenerating the key would make every stored secret unreadable.
 */
export const prepareSecretKeys = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<void> => {
  if ((await readSecretKeysSecret(run, target)) !== undefined) {
    return;
  }
  await writeSecretKeysSecret(run, target);
};
