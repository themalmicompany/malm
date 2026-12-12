import { afterEach, beforeEach, expect, test } from 'vitest';
import { parseContainerArguments } from '../containers/arguments.ts';
import { preparationPodIdentity, preparationExecutionPod } from './pod-spec.ts';
import { runOwnedPreparationPod } from './run.ts';
import { preparationPodOutputLimit } from './helper.ts';
import {
  cleanupExecutionRoots,
  computeImage,
  controlledClient,
  create,
  image,
  namespace,
  operation,
  owner,
  parsedExecution,
  preparationWith,
  resetExecutionEnvironment,
} from './run.fixture.ts';
import { exactPod } from './run-pod.fixture.ts';

beforeEach(resetExecutionEnvironment);
afterEach(cleanupExecutionRoots);

test('a run pod keeps the container bounds, its exact command and no token automount', async () => {
  const preparation = await preparationWith();
  const pod = preparationExecutionPod({
    preparation,
    namespace,
    owner,
    operation,
    create,
    maxBuffer: 1024 ** 2,
    computeImage,
    parsed: parsedExecution(),
  });
  // Full-object equality: the expected spec has only emptyDir volumes, no
  // Secret, projected or CSI volume, no token automount and no ServiceAccount.
  expect(pod).toStrictEqual(
    exactPod(preparation, {
      network: 'none',
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
      arch: 'amd64',
      entrypoint: 'sh',
      args: ['-c', 'exec "$@"', 'readiness', 'malm-proof'],
      workdir: '/workspace',
      environment: { MALM_MCP_URL: 'https://example.test' },
    }),
  );
});

test('a networked run without --user carries the networked label and the pinned identity', async () => {
  const preparation = await preparationWith();
  const parsed = parseContainerArguments(['run', '--rm', image, 'sh', '-c', 'true']);
  expect(parsed.network).toBe('bridge');
  const pod = preparationExecutionPod({
    preparation,
    namespace,
    owner,
    operation,
    create,
    maxBuffer: 1024 ** 2,
    computeImage,
    parsed,
  });
  // No --user and no --entrypoint: the run command stays in args and both
  // numeric IDs are pinned, so runAsNonRoot can admit the `USER malm` image.
  expect(pod).toStrictEqual(
    exactPod(preparation, {
      network: 'networked',
      runAsUser: preparationPodIdentity.uid,
      runAsGroup: preparationPodIdentity.gid,
      fsGroup: preparationPodIdentity.gid,
      args: ['sh', '-c', 'true'],
    }),
  );
});

test('--user malm resolves to the pinned numeric identity', async () => {
  const preparation = await preparationWith();
  const pod = preparationExecutionPod({
    preparation,
    namespace,
    owner,
    operation,
    create,
    maxBuffer: 1024 ** 2,
    computeImage,
    parsed: parseContainerArguments([
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      'malm',
      image,
      'true',
    ]),
  });
  expect(pod).toStrictEqual(
    exactPod(preparation, {
      network: 'none',
      runAsUser: preparationPodIdentity.uid,
      runAsGroup: preparationPodIdentity.gid,
      fsGroup: preparationPodIdentity.gid,
      args: ['true'],
    }),
  );
});

test('a numeric --user is used as given', async () => {
  const preparation = await preparationWith();
  const pod = preparationExecutionPod({
    preparation,
    namespace,
    owner,
    operation,
    create,
    maxBuffer: 1024 ** 2,
    computeImage,
    parsed: parseContainerArguments([
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      '2000:2001',
      image,
      'true',
    ]),
  });
  expect(pod).toStrictEqual(
    exactPod(preparation, {
      network: 'none',
      runAsUser: 2000,
      runAsGroup: 2001,
      fsGroup: 2001,
      args: ['true'],
    }),
  );
});

test('pod mode refuses a root user, a host checkout bind and an unknown user name', async () => {
  const preparation = await preparationWith();
  expect(() =>
    preparationExecutionPod({
      preparation,
      namespace,
      owner,
      operation,
      create,
      maxBuffer: 1024 ** 2,
      computeImage,
      parsed: parseContainerArguments(['run', '--user', '0', image, 'true']),
    }),
  ).toThrow(/PREPARATION_POD_INVALID/u);
  expect(() =>
    preparationExecutionPod({
      preparation,
      namespace,
      owner,
      operation,
      create,
      maxBuffer: 1024 ** 2,
      computeImage,
      parsed: parseContainerArguments([
        'run',
        '--volume',
        `${preparation.directory}/checkout:/checkout:ro`,
        image,
        'true',
      ]),
    }),
  ).toThrow(/PREPARATION_POD_UNSUPPORTED/u);
  expect(() =>
    preparationExecutionPod({
      preparation,
      namespace,
      owner,
      operation,
      create,
      maxBuffer: 1024 ** 2,
      computeImage,
      parsed: parseContainerArguments(['run', '--user', 'nobody', image, 'true']),
    }),
  ).toThrow(/PREPARATION_POD_USER_UNSUPPORTED/u);
});

test('a local image ID refuses before any pod exists', async () => {
  const preparation = await preparationWith();
  const { client, state } = controlledClient({});
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['run', '--rm', `sha256:${'d'.repeat(64)}`, 'true'],
      {},
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_IMAGE_UNVERIFIED' });
  expect(state.created).toBe(0);
});

test('a run whose output cap cannot be read back refuses before any pod exists', async () => {
  const preparation = await preparationWith();
  const { client, state } = controlledClient({});
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['run', '--rm', '--network', 'none', image, 'cat', '/etc/hostname'],
      { maxBuffer: preparationPodOutputLimit + 1 },
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_OUTPUT_TOO_LARGE' });
  expect(state.created).toBe(0);
});

test('a build step refuses in pod mode and creates no pod', async () => {
  const preparation = await preparationWith();
  const { client, state } = controlledClient({});
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['build', '--tag', 'malm/test', '.'],
      {},
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'OWNED_CONTAINER_INVALID' });
  expect(state.created).toBe(0);
});
