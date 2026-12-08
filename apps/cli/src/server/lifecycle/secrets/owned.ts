import { redactToolOutput } from '../../failures.ts';
import { registryCaSecretName, registryPushSecretName } from '../../pki.ts';
import { modelConfigSecretName } from '../../model-gateway.ts';
import type { runProcess } from '../../process.ts';
import type { ServerState } from '../../server.schema.ts';
import { planSecretSelector, serverNamespace, type ToolTarget } from '../names.ts';
import { controllerNamespace, kubectlContainer } from '../tools.ts';

type Cleanup = {
  run: typeof runProcess;
  target: ToolTarget;
  warnings: string[];
};

/** Every Secret the record can claim belongs in this list. */
const recordedSecretNames = (state: ServerState): string[] => [
  ...(state.model_config_secret_created === true
    ? [state.model_config_secret ?? modelConfigSecretName]
    : []),
  ...(state.registry_secrets_created === true
    ? [registryCaSecretName, registryPushSecretName]
    : []),
];

const deleteNamedSecrets = async ({ run, target, warnings }: Cleanup, names: string[]) => {
  if (names.length === 0) {
    return false;
  }
  const result = await run([
    ...kubectlContainer(serverNamespace, { target }),
    'delete',
    'secret',
    '--ignore-not-found',
    ...names,
  ]);
  if (result.code !== 0) {
    const stderr = redactToolOutput(result.stderr);
    warnings.push(
      `The Secrets ${names.join(', ')} could not be deleted; remove them yourself.${stderr ? ` ${stderr}` : ''}`,
    );
    return false;
  }
  return true;
};

/**
 * Teardown removes the whole install, so every labelled plan Secret goes at
 * once; the per-command sweep is record-based and touches only this machine's
 * executions. They only exist when the model gateway was installed locally,
 * so an ordinary server with neither a recorded gateway Secret nor address
 * skips the lookup.
 */
const planSecretNamespace = async (
  run: typeof runProcess,
  target: ToolTarget,
  state: ServerState,
) => {
  const gatewayRecorded =
    state.model_config_secret_created === true || state.model_gateway_address !== undefined;
  if (!gatewayRecorded) {
    return undefined;
  }
  try {
    return await controllerNamespace(run, target);
  } catch {
    // Without the controller there are no trial namespaces or plan Secrets.
    return undefined;
  }
};

const deletePlanSecrets = async ({ run, target, warnings }: Cleanup, namespace: string) => {
  const result = await run([
    ...kubectlContainer(namespace, { target }),
    'delete',
    'secret',
    '--selector',
    planSecretSelector,
    '--ignore-not-found',
  ]);
  if (result.code !== 0) {
    const stderr = redactToolOutput(result.stderr);
    warnings.push(
      `Claude plan Secrets in ${namespace} could not be deleted${stderr ? `: ${stderr}` : '.'}`,
    );
    return false;
  }
  return true;
};

/**
 * Delete the Secrets the record says Malm created, by name, plus every labelled
 * Claude plan Secret in the controller's trial namespace. Nothing is inferred
 * from cluster data beyond the plan label. Best effort: a failure is reported
 * as a warning and never blocks removing the cluster.
 */
export const deleteOwnedSecrets = async (
  ...[run, target, state, warnings]: [
    run: typeof runProcess,
    target: ToolTarget,
    state: ServerState,
    warnings: string[],
  ]
): Promise<boolean> => {
  const cleanup = { run, target, warnings };
  const namedRemoved = await deleteNamedSecrets(cleanup, recordedSecretNames(state));
  const namespace = await planSecretNamespace(run, target, state);
  const planRemoved = namespace ? await deletePlanSecrets(cleanup, namespace) : false;
  return namedRemoved || planRemoved;
};
