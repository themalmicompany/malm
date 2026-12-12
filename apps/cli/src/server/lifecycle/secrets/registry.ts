import { redactToolOutput, serverError } from '../../failures.ts';
import { ensureServerPki, redactPem, registrySecretsManifest } from '../../pki.ts';
import type { runProcess } from '../../process.ts';
import type { K3dServerState } from '../../server.schema.ts';
import { writeServerState } from '../../state.ts';
import { ownershipLabel, ownershipValue, serverNamespace, type ToolTarget } from '../names.ts';
import { createServerNamespace, kubectlContainer, serverNamespaceExists } from '../tools.ts';

/**
 * Generate or reuse the registry PKI, then apply its two Secrets through
 * kubectl's stdin. The record claims both before the apply, so an interrupted
 * run still leaves cleanup `down` owns and a Secret that survives a failed apply
 * is deleted by name with `--ignore-not-found`.
 */
export const prepareRegistrySecrets = async (options: {
  run: typeof runProcess;
  target: ToolTarget;
  record: K3dServerState;
  /** The chart's namespace already exists when the model gateway step created it. */
  namespaceCreated: boolean;
}): Promise<K3dServerState> => {
  const { run, target } = options;
  const { pki } = await ensureServerPki();
  // The files exist now, so claim them before any cluster work: `down` removes
  // the directory, and a failed apply below still leaves the Secrets it may
  // have created owned by the record.
  let record: K3dServerState = { ...options.record, pki_created: true };
  await writeServerState(record);
  if (!options.namespaceCreated && !(await serverNamespaceExists(run, target))) {
    await createServerNamespace(run, target);
  }
  record = { ...record, registry_secrets_created: true };
  await writeServerState(record);
  const result = await run(
    [...kubectlContainer(serverNamespace, { stdin: true, target }), 'apply', '-f', '-'],
    {
      input: registrySecretsManifest({
        pki,
        namespace: serverNamespace,
        labels: { [ownershipLabel]: ownershipValue },
      }),
    },
  );
  if (result.code !== 0) {
    const stderr = redactToolOutput(redactPem(result.stderr));
    throw serverError(
      'REGISTRY_PKI_FAILED',
      'The registry certificates could not be stored in the cluster.',
      `Check that the ${serverNamespace} namespace exists and the context may create Secrets, then run malm server up again. The certificate files were kept.`,
      stderr ? { stderr } : {},
    );
  }
  return record;
};
