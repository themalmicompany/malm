import type { listHelmReleases, ToolTarget } from './lifecycle.ts';
import {
  chartPvcNames,
  deleteOwnedSecrets,
  helmContainer,
  kubectlContainer,
  required,
  serverNamespace,
  serverRelease,
  verifyLocalControllerTeardown,
} from './lifecycle.ts';
import type { runProcess } from './process.ts';
import type { K3dServerState } from './server.schema.ts';
import { writeServerState } from './state.ts';

const keptSecrets = [
  `${serverRelease}-credentials`,
  `${serverRelease}-auth-credentials`,
  `${serverRelease}-controller-credentials`,
];

/** The owned server a reset acts on. */
export type ResetContext = { run: typeof runProcess; target: ToolTarget; state: K3dServerState };

export type HelmRelease = Awaited<ReturnType<typeof listHelmReleases>>[number];

const uninstallRelease = async ({ run, target, state }: ResetContext): Promise<void> => {
  required(
    await run([
      ...helmContainer(target),
      'uninstall',
      serverRelease,
      '--namespace',
      serverNamespace,
      ...(state.trial_apparmor === undefined ? [] : ['--wait']),
    ]),
    'RESET_UNINSTALL_FAILED',
    'Helm could not uninstall the local release.',
    'Check Docker and the cluster connection, then run malm server reset again.',
  );
};

const deleteChartData = async ({ run, target }: ResetContext): Promise<void> => {
  const pvcs = await chartPvcNames(run, target);
  if (pvcs.length) {
    required(
      await run([
        ...kubectlContainer(serverNamespace, { target }),
        'delete',
        'pvc',
        '--ignore-not-found',
        ...pvcs,
      ]),
      'RESET_DELETE_FAILED',
      'The local data volumes could not be deleted.',
      'Check the cluster connection, then run malm server reset again.',
    );
  }
  required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'delete',
      'secret',
      '--ignore-not-found',
      ...keptSecrets,
    ]),
    'RESET_DELETE_FAILED',
    'The kept local credentials could not be deleted.',
    'Check the cluster connection, then run malm server reset again.',
  );
};

/** Tear down the release, its data and the kept credentials; returns teardown warnings. */
export const wipeServer = async (
  context: ResetContext,
  release: HelmRelease | undefined,
  imageTag: string,
): Promise<string[]> => {
  const { run, target, state } = context;
  // Keep the address and AppArmor marker through teardown so a keyed retry
  // can distinguish a surviving release from a fresh install.
  const restart = { ...state };
  const writeProgress = () =>
    writeServerState({ ...restart, status: 'in_progress', image_tag: imageTag });
  const clearControllerRecord = async () => {
    if (restart.trial_apparmor === undefined && restart.model_gateway_address === undefined) {
      return;
    }
    // The reinstall needs a fresh gateway certificate, even if the IP is reused.
    delete restart.trial_apparmor;
    delete restart.model_gateway_address;
    await writeProgress();
  };
  await writeProgress();
  const warnings: string[] = [];
  if (release) {
    await uninstallRelease(context);
  }
  if (state.trial_apparmor !== undefined) {
    await verifyLocalControllerTeardown(run, target);
  }
  await deleteChartData(context);
  await deleteOwnedSecrets({ run, target, state, warnings });
  await clearControllerRecord();
  return warnings;
};
