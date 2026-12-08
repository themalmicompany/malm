import { describe, expect, test, vi } from 'vitest';
import { modelGatewayTlsSecretName, serverUp } from './lifecycle.ts';
import { helmImage, kubectlImage } from './images.ts';
import { readServerState } from './state.ts';
import {
  useGatewayEnvironment,
  anthropicKey,
  dockerIpFormat,
  contentTag,
  controllerImages,
  runner,
  kubectlBase,
  helmCommand,
  baseValues,
  gatewayValues,
  configuredValues,
  controllerValues,
  source,
  seedState,
  seedKubeconfig,
  runningServer,
  helmReleaseList,
  gatewayRespond,
} from './model-gateway.fixture.ts';
import type { Reply } from './registry.fixture.ts';

const boundary = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: () => Promise.resolve([]),
}));

useGatewayEnvironment();

type Survivor = 'missing' | 'failed' | 'deleting' | 'active' | 'foreign' | 'changed';

const job = 'jobs.batch/malm-migrate';
const jobPath = '/apis/batch/v1/namespaces/malm/jobs/malm-migrate';
const controllerId = 'a0000000-0000-4000-8000-000000000035';
const resourcesLeftByHelm = [
  'deployment.apps/malm-postgresql',
  'service/malm-postgresql',
  'persistentvolumeclaim/malm-postgresql',
  'serviceaccount/malm',
  'secret/malm-credentials',
].join('\n');

const jobStatus = (survivor: Survivor) =>
  survivor === 'active'
    ? { active: 1, failed: 1 }
    : { conditions: [{ type: 'Failed', status: 'True', reason: 'DeadlineExceeded' }] };

const jobMetadata = (survivor: Survivor, deleting: boolean) => ({
  uid: 'original-uid',
  resourceVersion: '123',
  labels: { 'app.kubernetes.io/managed-by': 'Helm' },
  annotations: {
    'meta.helm.sh/release-name': survivor === 'foreign' ? 'other' : 'malm',
    'meta.helm.sh/release-namespace': 'malm',
  },
  ...(deleting ? { deletionTimestamp: '2026-12-02T18:00:00Z' } : {}),
});

/** The migration Job a failed first install left behind, and what Helm and kubectl do to it. */
const migrationJob = (survivor: Survivor) => {
  const state = {
    exists: survivor !== 'missing',
    deleting: survivor === 'deleting',
    freshMigration: false,
  };
  const helmReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes(helmImage)) {
      return undefined;
    }
    if (argv.includes('list')) {
      return helmReleaseList('failed');
    }
    if (!argv.includes('--replace')) {
      return undefined;
    }
    if (state.exists) {
      return { code: 1, stderr: 'Helm reused the surviving install migration Job' };
    }
    state.freshMigration = true;
    return undefined;
  };
  const jobGetReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes(job) || !argv.includes('get')) {
      return undefined;
    }
    return state.exists
      ? {
          stdout: JSON.stringify({
            metadata: jobMetadata(survivor, state.deleting),
            status: jobStatus(survivor),
          }),
        }
      : {};
  };
  const jobDeleteReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes(jobPath)) {
      return undefined;
    }
    if (survivor === 'changed') {
      return { code: 1, stderr: 'Conflict: UID precondition failed' };
    }
    state.deleting = true;
    return {};
  };
  const jobWaitReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes(job) || !argv.includes('wait') || !state.deleting) {
      return undefined;
    }
    state.exists = false;
    return {};
  };
  const jobReply = (argv: string[]) =>
    jobGetReply(argv) ?? jobDeleteReply(argv) ?? jobWaitReply(argv);
  const kubectlReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes(kubectlImage)) {
      return undefined;
    }
    if (argv.includes('malm-trials')) {
      return {};
    }
    return argv.includes('serviceaccount/malm') ? { stdout: resourcesLeftByHelm } : undefined;
  };
  return { state, helmReply, kubectlReply, jobReply };
};

const retryRunner = (survivor: Survivor) => {
  const respond = gatewayRespond({ namespaceExists: true });
  const { state, helmReply, kubectlReply, jobReply } = migrationJob(survivor);
  const tools = runner(
    (argv, calls) =>
      helmReply(argv) ??
      kubectlReply(argv) ??
      jobReply(argv) ??
      (argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
        ? runningServer(argv)
        : respond(argv, calls)),
  );
  return { state, ...tools };
};

describe('model gateway migration Job retry', () => {
  test.each(['missing', 'failed', 'deleting', 'active', 'foreign', 'changed'] as const)(
    'retries a failed first install with a %s migration Job',
    async (survivor) => {
      vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
      await seedKubeconfig();
      await seedState({
        status: 'in_progress',
        controller_images: controllerImages,
        controller_id: controllerId,
      });
      const { state, calls, inputs, run } = retryRunner(survivor);

      const up = serverUp(
        { source },
        { run, imageTag: contentTag, portInUse: () => Promise.resolve(false), stdinIsTty: false },
      );
      if (['active', 'foreign', 'changed'].includes(survivor)) {
        await expect(up).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
        expect(calls.some((argv) => argv.includes('/chart'))).toBe(false);
        expect(state.exists).toBe(true);
      } else {
        await up;
        expect(state.freshMigration).toBe(true);
        expect(
          calls.filter((argv) => argv.includes(helmImage) && argv.includes('/chart')),
        ).toStrictEqual([
          helmCommand([...baseValues, ...gatewayValues], {
            phase: 'replace',
            network: 'k3d-malm',
          }),
          helmCommand([...baseValues, ...configuredValues], {
            phase: 'upgrade',
            network: 'k3d-malm',
            controller: controllerValues(controllerId),
          }),
        ]);
      }

      expect(await readServerState()).toMatchObject({ controller_id: controllerId });
      expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
      const deletes = calls.flatMap((argv, index) =>
        argv.includes('delete') && !argv.includes(modelGatewayTlsSecretName) ? [index] : [],
      );
      if (survivor === 'failed' || survivor === 'changed') {
        expect(
          deletes.map((index) => {
            const body: unknown = JSON.parse(inputs[index] ?? 'null');
            return { argv: calls[index], body };
          }),
        ).toStrictEqual([
          {
            argv: [...kubectlBase({ stdin: true }), 'delete', '--raw', jobPath, '-f', '-'],
            body: {
              apiVersion: 'v1',
              kind: 'DeleteOptions',
              preconditions: { uid: 'original-uid', resourceVersion: '123' },
              propagationPolicy: 'Foreground',
            },
          },
        ]);
      } else {
        expect(deletes).toStrictEqual([]);
      }
    },
  );
});
