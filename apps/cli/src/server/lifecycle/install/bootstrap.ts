import { parseJson } from '@malm/contracts';
import type { z } from 'zod';
import { required, serverError } from '../../failures.ts';
import type { runProcess } from '../../process.ts';
import { installMigrationJobSchema } from '../../server.schema.ts';
import {
  chartSelector,
  controllerResumeHint,
  serverNamespace,
  serverRelease,
  trialNamespaceDefault,
  type ToolTarget,
} from '../names.ts';
import { kubectlContainer, listHelmReleases } from '../tools.ts';

/** An activation record survives both a failed upgrade and an interrupted reset. */
export const localBootstrapRelease = async (
  run: typeof runProcess,
  target: ToolTarget,
  recordedActivation: boolean,
) => {
  const release = (await listHelmReleases(run, target)).find(
    (entry) => entry.name === serverRelease,
  );
  if (
    recordedActivation &&
    release &&
    release.status !== 'deployed' &&
    release.status !== 'failed'
  ) {
    throw serverError(
      'INSTALL_FAILED',
      `The local release is ${release.status}, so the trial controller cannot be resumed safely.`,
      controllerResumeHint,
      { release_status: release.status, revision: release.revision },
    );
  }
  return release;
};

// Earlier Helm hooks supply their own resources before migration runs.
export const localBootstrapPrerequisites = [
  `deployment/${serverRelease}-postgresql`,
  `service/${serverRelease}-postgresql`,
  `persistentvolumeclaim/${serverRelease}-postgresql`,
  `configmap/${serverRelease}-postgresql-init`,
  `serviceaccount/${serverRelease}`,
  `secret/${serverRelease}-credentials`,
] as const;

export const missingBootstrapPrerequisites = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<boolean> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      ...localBootstrapPrerequisites,
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'INSTALL_FAILED',
    'kubectl could not check the local migration prerequisites.',
    controllerResumeHint,
  );
  return (
    result.stdout.trim().split('\n').filter(Boolean).length < localBootstrapPrerequisites.length
  );
};

type InstallMigrationJob = z.infer<typeof installMigrationJobSchema>;

const migrationJobName = `${serverRelease}-migrate`;

const readMigrationJob = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<InstallMigrationJob | undefined> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      `jobs.batch/${migrationJobName}`,
      '--ignore-not-found',
      '--output',
      'json',
    ]),
    'INSTALL_FAILED',
    `kubectl could not inspect the install migration Job ${migrationJobName}.`,
    controllerResumeHint,
  );
  if (!result.stdout.trim()) {
    return undefined;
  }
  try {
    return installMigrationJobSchema.parse(parseJson(result.stdout));
  } catch {
    throw serverError(
      'INSTALL_FAILED',
      `kubectl returned invalid metadata or status for the install migration Job ${migrationJobName}.`,
      controllerResumeHint,
    );
  }
};

const assertHelmOwned = ({ metadata }: InstallMigrationJob) => {
  if (
    metadata.labels?.['app.kubernetes.io/managed-by'] !== 'Helm' ||
    metadata.annotations?.['meta.helm.sh/release-name'] !== serverRelease ||
    metadata.annotations['meta.helm.sh/release-namespace'] !== serverNamespace
  ) {
    throw serverError(
      'INSTALL_FAILED',
      `The install migration Job ${migrationJobName} is owned by a different release or was created outside Helm.`,
      'Check ownership of the named Job in the malm namespace before retrying malm server up.',
    );
  }
};

const hasCondition = ({ status }: InstallMigrationJob, type: 'Complete' | 'Failed') =>
  (status?.conditions ?? []).some(
    (condition) => condition.type === type && condition.status === 'True',
  );

// Helm installs retain this name under --replace. Delete only the object we inspected.
const deleteMigrationJob = async (
  run: typeof runProcess,
  target: ToolTarget,
  { metadata }: InstallMigrationJob,
) => {
  required(
    await run(
      [
        ...kubectlContainer(serverNamespace, { target, stdin: true }),
        'delete',
        '--raw',
        `/apis/batch/v1/namespaces/${serverNamespace}/jobs/${migrationJobName}`,
        '-f',
        '-',
      ],
      {
        input: JSON.stringify({
          apiVersion: 'v1',
          kind: 'DeleteOptions',
          preconditions: { uid: metadata.uid, resourceVersion: metadata.resourceVersion },
          propagationPolicy: 'Foreground',
        }),
      },
    ),
    'INSTALL_FAILED',
    `The failed install migration Job ${migrationJobName} could not be deleted safely.`,
    'Run malm server up again to recheck the Job.',
  );
};

export const clearFailedInstallMigration = async (run: typeof runProcess, target: ToolTarget) => {
  const job = await readMigrationJob(run, target);
  if (job === undefined) {
    return;
  }
  assertHelmOwned(job);
  if (!hasCondition(job, 'Failed')) {
    if (hasCondition(job, 'Complete')) {
      return;
    }
    throw serverError(
      'INSTALL_FAILED',
      `The install migration Job ${migrationJobName} is still running or has not reached a terminal state.`,
      'Wait for the Job to finish, then run malm server up again.',
    );
  }
  if (!job.metadata.deletionTimestamp) {
    await deleteMigrationJob(run, target, job);
  }
  required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'wait',
      '--for=delete',
      `jobs.batch/${migrationJobName}`,
      '--timeout=60s',
    ]),
    'INSTALL_FAILED',
    `The failed install migration Job ${migrationJobName} did not finish deleting.`,
    'Wait for the deletion to finish, then run malm server up again.',
  );
};

/** A bootstrap release may already own base workloads. Kept PVCs and Secrets are excluded. */
export const verifyLocalControllerTeardown = async (
  run: typeof runProcess,
  target: ToolTarget,
  bootstrapReleaseExists = false,
): Promise<void> => {
  const namespaces = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'namespace',
      trialNamespaceDefault,
      'malm-preparation',
      'malm-builder',
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'NAMESPACE_QUERY_FAILED',
    'kubectl could not check for trial and preparation namespaces left by the local Helm release.',
    controllerResumeHint,
  );
  const workloads = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      ...(bootstrapReleaseExists
        ? ['deployment', `${serverRelease}-controller`, '--ignore-not-found']
        : ['deployment,statefulset,service', '--selector', chartSelector]),
      '--output',
      'name',
    ]),
    'INSTALL_FAILED',
    'kubectl could not check for resources left by the local Helm release.',
    controllerResumeHint,
  );
  const leftovers = `${namespaces.stdout}\n${workloads.stdout}`.trim().split('\n').filter(Boolean);
  if (leftovers.length > 0) {
    const names = leftovers.join(', ');
    throw serverError(
      'INSTALL_FAILED',
      `Local server recovery is blocked by remaining resources: ${names}.`,
      'Wait if teardown is still in progress. For persistent leftovers, ask the cluster operator to verify ownership, save needed data, and remove only the confirmed remnants before retrying. To erase the entire local cluster and its trials, run malm server down, then malm server up.',
      { leftovers: names },
    );
  }
};
