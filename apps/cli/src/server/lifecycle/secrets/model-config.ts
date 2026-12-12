import { parseJson } from '@malm/contracts';
import { modelConfigSchema } from '@malm/eval-contracts';
import { redactToolOutput, required, serverError } from '../../failures.ts';
import {
  modelConfigManifest,
  modelConfigRevision,
  modelConfigSecretName,
  redactModelConfig,
  type ModelGatewayConfig,
} from '../../model-gateway.ts';
import type { runProcess } from '../../process.ts';
import type { K3dServerState } from '../../server.schema.ts';
import { writeServerState } from '../../state.ts';
import { ownershipLabel, ownershipValue, serverNamespace, type ToolTarget } from '../names.ts';
import { createServerNamespace, kubectlContainer, serverNamespaceExists } from '../tools.ts';

/** Whether the model configuration Secret exists in the release namespace. */
const modelConfigSecretExists = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<boolean> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'secret',
      modelConfigSecretName,
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'MODEL_CONFIG_QUERY_FAILED',
    'kubectl could not check the model gateway Secret.',
    'Check the cluster connection, then run malm server up again.',
  );
  return result.stdout.trim() !== '';
};

/**
 * Create the operator Secret through kubectl's stdin, never an argument. `create`
 * rather than `apply`, because client-side apply copies the whole manifest,
 * provider keys included, into the last-applied annotation. A failed call keeps
 * its stderr tail but strips the configuration values first.
 */
const writeModelConfigSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
  config: ModelGatewayConfig,
): Promise<'created' | 'exists'> => {
  const result = await run(
    [...kubectlContainer(serverNamespace, { stdin: true, target }), 'create', '-f', '-'],
    {
      input: modelConfigManifest({
        name: modelConfigSecretName,
        namespace: serverNamespace,
        labels: { [ownershipLabel]: ownershipValue },
        config,
      }),
    },
  );
  if (result.code === 0) {
    return 'created';
  }
  // A Secret created between the preflight read and this call is the existing
  // Secret case; the caller decides whether the record owns it.
  if (/AlreadyExists/u.test(result.stderr)) {
    return 'exists';
  }
  const stderr = redactModelConfig(redactToolOutput(result.stderr), config);
  throw serverError(
    'MODEL_CONFIG_WRITE_FAILED',
    'The model gateway Secret could not be created.',
    'Check that the malm namespace exists and the context may create Secrets, then run malm server up again. Nothing was installed.',
    stderr ? { stderr } : {},
  );
};

/** The config the running gateway loaded; a Secret that is not one is refused, never overwritten. */
export const readModelConfigSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<ModelGatewayConfig> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'secret',
      modelConfigSecretName,
      '--output',
      'jsonpath={.data.gateway\\.json}',
    ]),
    'MODEL_CONFIG_QUERY_FAILED',
    'kubectl could not read the model gateway Secret.',
    'Check the cluster connection, then run the same command again.',
  );
  const text = Buffer.from(result.stdout.trim(), 'base64').toString('utf8');
  const parsed = modelConfigSchema.safeParse(
    (() => {
      try {
        return parseJson(text);
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success) {
    throw serverError(
      'MODEL_CONFIG_INVALID',
      'The model gateway Secret does not hold a valid configuration, so its signing key and routes were left untouched.',
      'Run malm server down and then malm server up to create it again.',
    );
  }
  return parsed.data;
};

const routeKey = (route: ModelGatewayConfig['providers'][number]) =>
  `${route.provider}:${route.operation}`;

/** Keep the stored signing key and routes; a key passed now replaces the stored route for its provider. */
export const mergeModelConfig = (
  stored: ModelGatewayConfig,
  passed: ModelGatewayConfig,
): ModelGatewayConfig => {
  const replaced = new Set(passed.providers.map(routeKey));
  return {
    signingKey: stored.signingKey,
    providers: [
      ...stored.providers.filter((route) => !replaced.has(routeKey(route))),
      ...passed.providers,
    ],
  };
};

export const replaceModelConfigSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
  config: ModelGatewayConfig,
) => {
  const result = await run(
    [...kubectlContainer(serverNamespace, { stdin: true, target }), 'replace', '-f', '-'],
    {
      input: modelConfigManifest({
        name: modelConfigSecretName,
        namespace: serverNamespace,
        labels: { [ownershipLabel]: ownershipValue },
        config,
      }),
    },
  );
  if (result.code !== 0) {
    const stderr = redactModelConfig(redactToolOutput(result.stderr), config);
    throw serverError(
      'MODEL_CONFIG_WRITE_FAILED',
      'The model gateway Secret could not be updated with the new provider keys.',
      'Check that the context may update Secrets in the malm namespace, then run the same command again.',
      stderr ? { stderr } : {},
    );
  }
};

type PrepareOptions = {
  run: typeof runProcess;
  target: ToolTarget;
  record: K3dServerState;
  config: ModelGatewayConfig;
  namespaceCreated: boolean;
};

export type PreparedModelGateway = {
  record: K3dServerState;
  namespaceCreated: boolean;
  secretCreated: boolean;
  config: ModelGatewayConfig;
  configRevision?: string;
};

const modelConfigSecretNotOwned = () =>
  serverError(
    'MODEL_CONFIG_SECRET_EXISTS',
    `A Secret named ${modelConfigSecretName} already exists in namespace ${serverNamespace} but this CLI did not create it.`,
    'Remove it yourself if you no longer need it, then retry. Nothing else was changed, and this command will not overwrite a Secret it does not own.',
  );

const reuseModelConfigSecret = async (options: PrepareOptions): Promise<PreparedModelGateway> => {
  const { run, target, config } = options;
  if (options.record.model_config_secret_created !== true) {
    throw modelConfigSecretNotOwned();
  }
  // A re-run keeps the signing key and every provider route the gateway
  // already holds, and adds or replaces the routes for the keys passed now. The
  // API advertises the models of the effective config, so it must be this one.
  const stored = await readModelConfigSecret(run, target);
  const effective = mergeModelConfig(stored, config);
  if (modelConfigRevision(stored) !== modelConfigRevision(effective)) {
    await replaceModelConfigSecret(run, target, effective);
  }
  return {
    record: options.record,
    namespaceCreated: options.namespaceCreated,
    secretCreated: false,
    config: effective,
    configRevision: modelConfigRevision(effective),
  };
};

const claimModelConfigSecret = async (record: K3dServerState): Promise<K3dServerState> => {
  const claimed = {
    ...record,
    model_config_secret: modelConfigSecretName,
    model_config_secret_created: true,
  };
  await writeServerState(claimed);
  return claimed;
};

const createModelConfigSecret = async (
  options: PrepareOptions,
  namespacePresent: boolean,
): Promise<PreparedModelGateway> => {
  const { run, target, config } = options;
  let namespaceCreated = options.namespaceCreated;
  if (!namespacePresent) {
    // The k3d namespace is removed with the cluster, so it is never recorded.
    await createServerNamespace(run, target);
    namespaceCreated = true;
  }
  // The claim is written before the create so an interrupted run leaves cleanup
  // the record owns. `unclaimed` is what to restore when the create fails or
  // finds a Secret this run did not own.
  const unclaimed = options.record;
  const claimed = unclaimed.model_config_secret_created !== true;
  const record = claimed ? await claimModelConfigSecret(unclaimed) : unclaimed;
  let written: 'created' | 'exists';
  try {
    written = await writeModelConfigSecret(run, target, config);
  } catch (error) {
    // The create failed, so no Secret exists for this run to own. Drop the claim
    // so a later `down` never deletes a Secret this run did not create.
    if (claimed) {
      await writeServerState(unclaimed);
    }
    throw error;
  }
  if (written === 'exists') {
    if (!claimed) {
      return { record: unclaimed, namespaceCreated, secretCreated: false, config };
    }
    // The Secret appeared after the preflight read and is not ours; drop the
    // claim so a later `down` never deletes it, then refuse as before.
    await writeServerState(unclaimed);
    throw modelConfigSecretNotOwned();
  }
  return { record, namespaceCreated, secretCreated: true, config };
};

/**
 * Create the operator Secret before the gateway is installed, claiming it in the
 * record first so an interrupted run still leaves cleanup the record owns. A
 * Secret that exists without that claim is left untouched and refused.
 */
export const prepareModelGateway = async (
  options: PrepareOptions,
): Promise<PreparedModelGateway> => {
  const { run, target } = options;
  const namespacePresent = await serverNamespaceExists(run, target);
  if (namespacePresent && (await modelConfigSecretExists(run, target))) {
    return reuseModelConfigSecret(options);
  }
  return createModelConfigSecret(options, namespacePresent);
};
