import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { preparationOptionsSchema, preparationOwnerSchema } from '../../prepare.schema.ts';
import { parseContainerArguments } from '../containers/arguments.ts';
import { sealResourceFile } from '../resource-files.ts';
import {
  assertPreparationPodEnvironment,
  preparationPodComputeImageEnvironment,
  preparationPodHelperPath,
  preparationPodIdentity,
  preparationExecutionPod,
} from './pod-spec.ts';
import { provePreparationPodAbsent, stopPreparationPod } from './lifecycle.ts';
import { podsDirectory, readPreparationPodOperation } from './journal.ts';
import { runOwnedPreparationPod } from './run.ts';
import { PreparationPodError, preparationPodObservationSchema } from './pods.schema.ts';
import { preparationPodFramePrefix, preparationPodOutputLimit } from './helper.ts';
import type { PreparationPodClient } from './client.ts';

const id = '11111111-1111-4111-8111-111111111111';
const operation = '22222222-2222-4222-8222-222222222222';
const namespace = 'malm-preparation';
const image = `registry.example.test/malm/eval/runtime@sha256:${'c'.repeat(64)}`;
const computeImage = `registry.example.test/malm/eval/compute@sha256:${'d'.repeat(64)}`;
const create = '33333333-3333-4333-8333-333333333333';
const podUid = '44444444-4444-4444-8444-444444444444';
const podName = `malm-prep-${id}-1-${operation}`;
const coordinatorName = `preparation-${'a'.repeat(32)}`;
const coordinatorUid = '99999999-9999-4999-8999-999999999999';
const owner = { name: coordinatorName, uid: coordinatorUid };

const roots: string[] = [];
beforeEach(() => {
  process.env['MALM_RUNTIME_POD_NAME'] = coordinatorName;
  process.env['MALM_RUNTIME_POD_UID'] = coordinatorUid;
  process.env[preparationPodComputeImageEnvironment] = computeImage;
});
afterEach(async () => {
  delete process.env['MALM_RUNTIME_POD_NAME'];
  delete process.env['MALM_RUNTIME_POD_UID'];
  delete process.env['MALM_PREPARATION_COMPUTE_IMAGE'];
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const preparationWith = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'malm-preparation-pod-')));
  roots.push(root);
  const preparation = preparationOptionsSchema.parse({
    directory: join(root, 'preparation'),
    owner: {
      org_id: id,
      evaluation_id: id,
      execution_id: id,
      request_id: id,
      owner_epoch: 1,
      config_sha256: 'a'.repeat(64),
      input_sha256: 'b'.repeat(64),
    },
    resources: {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 3072,
      disk_mib: 8192,
      pids: 160,
      timeout_seconds: 1200,
      model_calls: 0,
      model_tokens: 0,
    },
  });
  await mkdir(preparation.directory, { mode: 0o700 });
  await sealResourceFile(
    join(preparation.directory, 'preparation-owner.json'),
    preparationOwnerSchema,
    { ...preparation, schema_version: 1 },
  );
  return preparation;
};

const observation = (input: {
  name: string;
  uid: string;
  exitCode?: number;
  waiting?: string;
  waitingMessage?: string;
  initExitCode?: number;
  initReason?: string;
  initMessage?: string;
  deletionTimestamp?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}) =>
  preparationPodObservationSchema.parse({
    metadata: {
      name: input.name,
      namespace,
      uid: input.uid,
      ...(input.deletionTimestamp ? { deletionTimestamp: input.deletionTimestamp } : {}),
      labels: input.labels ?? { 'malm.io/preparation': 'run' },
      annotations: input.annotations ?? {},
    },
    spec: { containers: [{ name: 'run', image }] },
    status: {
      phase:
        input.exitCode === undefined ? 'Running' : input.exitCode === 0 ? 'Succeeded' : 'Failed',
      ...(input.initExitCode === undefined
        ? {}
        : {
            initContainerStatuses: [
              {
                state: {
                  terminated: {
                    exitCode: input.initExitCode,
                    ...(input.initReason ? { reason: input.initReason } : {}),
                    ...(input.initMessage ? { message: input.initMessage } : {}),
                  },
                },
              },
            ],
          }),
      containerStatuses: [
        {
          state:
            input.exitCode === undefined
              ? input.waiting
                ? {
                    waiting: {
                      reason: input.waiting,
                      ...(input.waitingMessage ? { message: input.waitingMessage } : {}),
                    },
                  }
                : { running: {} }
              : { terminated: { exitCode: input.exitCode } },
        },
      ],
    },
  });

const framed = (...lines: string[]) => Buffer.from(lines.map((line) => line + '\n').join(''));

const outFrame = (bytes: Buffer) => `${preparationPodFramePrefix} OUT ${bytes.toString('base64')}`;
const errFrame = (bytes: Buffer) => `${preparationPodFramePrefix} ERR ${bytes.toString('base64')}`;
const exitFrame = (code: number) =>
  `${preparationPodFramePrefix} EXIT ${Buffer.from(String(code)).toString('base64')}`;

/** A fake API that removes the pod on delete, so the stop proof can finish. */
const controlledClient = (input: {
  exitCode?: number;
  waiting?: string;
  waitingMessage?: string;
  initExitCode?: number;
  initReason?: string;
  initMessage?: string;
  log?: Buffer;
  truncated?: boolean;
  onRead?: () => void;
}) => {
  const deletedUids: string[] = [];
  const state = { present: false, created: 0, deleted: 0, deletedUids };
  const client: PreparationPodClient = {
    namespace,
    create: () => {
      state.created += 1;
      state.present = true;
      return Promise.resolve({ uid: podUid });
    },
    read: (name) => {
      input.onRead?.();
      return Promise.resolve(
        state.present
          ? observation({
              name,
              uid: podUid,
              ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
              ...(input.waiting ? { waiting: input.waiting } : {}),
              ...(input.waitingMessage ? { waitingMessage: input.waitingMessage } : {}),
              ...(input.initExitCode === undefined ? {} : { initExitCode: input.initExitCode }),
              ...(input.initReason ? { initReason: input.initReason } : {}),
              ...(input.initMessage ? { initMessage: input.initMessage } : {}),
            })
          : null,
      );
    },
    logs: () =>
      Promise.resolve({
        bytes: input.log ?? Buffer.alloc(0),
        truncated: input.truncated ?? false,
      }),
    delete: (_name, uid) => {
      state.deleted += 1;
      state.deletedUids.push(uid);
      state.present = false;
      return Promise.resolve();
    },
  };
  return { client, state };
};

const parsedExecution = () =>
  parseContainerArguments([
    'run',
    '--rm',
    '--network',
    'none',
    '--platform',
    'linux/amd64',
    '--user',
    '1000',
    '--workdir',
    '/workspace',
    '--env',
    'MALM_MCP_URL=https://example.test',
    '--entrypoint',
    'sh',
    image,
    '-c',
    'exec "$@"',
    'readiness',
    'malm-proof',
  ]);

const helperEnvironment = (environment: Record<string, string> = {}) =>
  Buffer.from(
    JSON.stringify(
      Object.fromEntries(
        Object.entries(environment).sort(([left], [right]) => left.localeCompare(right)),
      ),
    ),
  ).toString('base64');

const exactPod = (
  preparation: Awaited<ReturnType<typeof preparationWith>>,
  input: {
    network: 'none' | 'networked';
    runAsUser: number;
    runAsGroup: number;
    fsGroup: number;
    arch?: string;
    entrypoint?: string;
    args?: string[];
    workdir?: string;
    environment?: Record<string, string>;
  },
) => {
  const metrics = { cpu: '1000m', memory: '2560Mi', 'ephemeral-storage': '8192Mi' };
  const helperMetrics = { cpu: '50m', memory: '64Mi', 'ephemeral-storage': '16Mi' };
  const writablePaths = [
    { name: 'tmp', mountPath: '/tmp' },
    { name: 'home-malm', mountPath: '/home/malm' },
    { name: 'workspace', mountPath: '/workspace' },
    { name: 'logs-agent', mountPath: '/logs/agent' },
  ];
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      namespace,
      name: podName,
      ownerReferences: [
        {
          apiVersion: 'v1',
          kind: 'Pod',
          name: coordinatorName,
          uid: coordinatorUid,
          controller: false,
          blockOwnerDeletion: false,
        },
      ],
      labels: {
        'malm.io/preparation': 'run',
        'malm.io/preparation-intent': operation,
        'malm.io/preparation-network': input.network,
      },
      annotations: {
        'malm.io/preparation-owner': canonicalJson(toJsonValue(preparation)).hash,
        'malm.io/preparation-create': create,
      },
    },
    spec: {
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: 'Never',
      terminationGracePeriodSeconds: 5,
      activeDeadlineSeconds: 1230,
      ...(input.arch ? { nodeSelector: { 'kubernetes.io/arch': input.arch } } : {}),
      securityContext: {
        runAsNonRoot: true,
        fsGroup: input.fsGroup,
        runAsUser: input.runAsUser,
        runAsGroup: input.runAsGroup,
        fsGroupChangePolicy: 'OnRootMismatch',
        seccompProfile: { type: 'RuntimeDefault' },
      },
      initContainers: [
        {
          name: 'helper',
          image: computeImage,
          command: ['/bin/cp', '/usr/local/bin/malm-run-helper', preparationPodHelperPath],
          resources: { requests: helperMetrics, limits: helperMetrics },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
          volumeMounts: [{ name: 'helper', mountPath: '/helper' }],
        },
      ],
      containers: [
        {
          name: 'run',
          image,
          ...(input.entrypoint
            ? {
                command: [
                  preparationPodHelperPath,
                  '--cap',
                  String(1024 ** 2),
                  '--env',
                  helperEnvironment(input.environment),
                  '--',
                  input.entrypoint,
                ],
                ...(input.args?.length ? { args: input.args } : {}),
              }
            : {
                args: [
                  preparationPodHelperPath,
                  '--cap',
                  String(1024 ** 2),
                  '--env',
                  helperEnvironment(input.environment),
                  '--',
                  ...(input.args ?? []),
                ],
              }),
          ...(input.workdir ? { workingDir: input.workdir } : {}),
          resources: { requests: metrics, limits: metrics },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
          volumeMounts: [
            { name: 'helper', mountPath: '/helper', readOnly: true },
            ...writablePaths,
          ],
        },
      ],
      volumes: [
        { name: 'helper', emptyDir: { sizeLimit: '16Mi' } },
        ...writablePaths.map(({ name: volume }) => ({
          name: volume,
          emptyDir: { sizeLimit: '64Mi' },
        })),
      ],
    },
  };
};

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

test('the run image needs no Node: the helper comes from the compute image', async () => {
  const preparation = await preparationWith();
  const pod = preparationExecutionPod({
    preparation,
    namespace,
    owner,
    operation,
    create,
    maxBuffer: 1024 ** 2,
    computeImage,
    parsed: parseContainerArguments(['run', '--rm', image, 'true']),
  });
  const manifest = JSON.stringify(pod);
  expect(manifest).toContain(`"image":"${computeImage}"`);
  expect(manifest).toContain('"/bin/cp","/usr/local/bin/malm-run-helper"');
  expect(manifest).not.toContain('/usr/local/bin/node');
  expect(manifest).not.toContain('NODE_OPTIONS');
});

test('an HTTP MCP readiness check without auth builds a run pod', async () => {
  const preparation = await preparationWith();
  const parsed = parseContainerArguments([
    'run',
    '--rm',
    '--platform',
    'linux/amd64',
    '--env',
    'MALM_MCP_URL=https://example.test/mcp',
    image,
    'node',
    '/opt/malm/mcp-readiness-check/inspect-http.mjs',
  ]);
  assertPreparationPodEnvironment(parsed);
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
  expect(pod).toStrictEqual(
    exactPod(preparation, {
      network: 'networked',
      runAsUser: preparationPodIdentity.uid,
      runAsGroup: preparationPodIdentity.gid,
      fsGroup: preparationPodIdentity.gid,
      arch: 'amd64',
      args: ['node', '/opt/malm/mcp-readiness-check/inspect-http.mjs'],
      environment: { MALM_MCP_URL: 'https://example.test/mcp' },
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

test('a same-name pod with another UID never counts as stopped', async () => {
  const other = '55555555-5555-4555-8555-555555555555';
  const client: PreparationPodClient = {
    namespace,
    create: () => Promise.reject(new Error('unused')),
    read: () => Promise.resolve(observation({ name: podName, uid: other })),
    logs: () => Promise.reject(new Error('unused')),
    delete: () => Promise.resolve(),
  };
  await expect(
    provePreparationPodAbsent(client, { name: podName, uid: podUid }),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_HELD' });
});

test('the stop proof requires the exact UID to be absent', async () => {
  let reads = 0;
  const client: PreparationPodClient = {
    namespace,
    create: () => Promise.reject(new Error('unused')),
    read: () => {
      reads += 1;
      return Promise.resolve(
        reads === 1
          ? observation({ name: podName, uid: podUid, deletionTimestamp: new Date().toISOString() })
          : null,
      );
    },
    logs: () => Promise.reject(new Error('unused')),
    delete: () => Promise.resolve(),
  };
  await provePreparationPodAbsent(
    client,
    { name: podName, uid: podUid },
    { intervalMilliseconds: 1 },
  );
  expect(reads).toBe(2);
});

test('cleanup deletes by UID, retries one transient failure and stays bounded', async () => {
  const deleted: string[] = [];
  let failures = 1;
  const transient: PreparationPodClient = {
    namespace,
    create: () => Promise.reject(new Error('unused')),
    read: () => Promise.resolve(null),
    logs: () => Promise.reject(new Error('unused')),
    delete: (_name, uid) => {
      deleted.push(uid);
      if (failures-- > 0) {
        return Promise.reject(new PreparationPodError('PREPARATION_POD_UNCERTAIN', 'transient'));
      }
      return Promise.resolve();
    },
  };
  await stopPreparationPod(transient, { name: podName, namespace, uid: podUid });
  expect(deleted).toStrictEqual([podUid, podUid]);

  const attempts: string[] = [];
  const failing: PreparationPodClient = {
    ...transient,
    delete: (_name, uid) => {
      attempts.push(uid);
      return Promise.reject(
        new PreparationPodError('PREPARATION_POD_UNCERTAIN', 'still transient'),
      );
    },
  };
  await expect(
    stopPreparationPod(failing, { name: podName, namespace, uid: podUid }),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_UNCERTAIN' });
  expect(attempts).toStrictEqual([podUid, podUid, podUid]);
});

test('a successful run returns separate framed output and deletes the pod by UID', async () => {
  const preparation = await preparationWith();
  const { client, state } = controlledClient({
    exitCode: 0,
    log: framed(outFrame(Buffer.from('hello\n')), errFrame(Buffer.from('warning\n')), exitFrame(0)),
  });
  const result = await runOwnedPreparationPod(
    preparation,
    ['run', '--rm', '--network', 'none', image, 'cat', '/etc/hostname'],
    {},
    { client: () => Promise.resolve(client) },
  );
  expect(result.stdout.toString()).toBe('hello\n');
  expect(result.stderr.toString()).toBe('warning\n');
  expect(state.present).toBe(false);
  expect(state.created).toBe(1);
  expect(state.deletedUids).toStrictEqual([podUid]);
});

test('a non-zero exit status rejects and the pod is still deleted', async () => {
  const preparation = await preparationWith();
  const { client, state } = controlledClient({ exitCode: 7, log: framed(exitFrame(7)) });
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['run', '--rm', '--network', 'none', image, 'false'],
      {},
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_FAILED' });
  expect(state.deletedUids).toStrictEqual([podUid]);
});

test('a log without a terminal frame is never read as a result', async () => {
  const preparation = await preparationWith();
  const { client, state } = controlledClient({
    exitCode: 0,
    log: framed(outFrame(Buffer.from('cut'))),
  });
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['run', '--rm', '--network', 'none', image, 'cat', '/etc/hostname'],
      {},
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_FAILED' });
  expect(state.deleted).toBe(1);
});

test('a terminal frame that disagrees with the pod status is uncertain', async () => {
  const preparation = await preparationWith();
  const { client } = controlledClient({ exitCode: 0, log: framed(exitFrame(4)) });
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['run', '--rm', '--network', 'none', image, 'true'],
      {},
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_UNCERTAIN' });
});

test('output over its allowance fails with the capped code and still stops the pod', async () => {
  const preparation = await preparationWith();
  const { client, state } = controlledClient({
    exitCode: 0,
    log: framed(`${preparationPodFramePrefix} LIMIT`),
  });
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['run', '--rm', '--network', 'none', image, 'cat', '/etc/hostname'],
      { maxBuffer: 3 },
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_OUTPUT_EXCEEDED' });
  expect(state.deleted).toBe(1);
});

test('a lost create reply is adopted only through this operation create fence', async () => {
  const preparation = await preparationWith();
  const state = { present: false, created: 0, deleted: 0 };
  const client: PreparationPodClient = {
    namespace,
    create: () => {
      state.created += 1;
      state.present = true;
      return Promise.reject(new Error('the reply was lost'));
    },
    read: async (name) => {
      if (!state.present) {
        return null;
      }
      const [entry] = await readdir(podsDirectory(preparation));
      if (!entry) {
        return null;
      }
      const facts = await readPreparationPodOperation(
        preparation,
        join(podsDirectory(preparation), entry),
      );
      return observation({
        name,
        uid: podUid,
        exitCode: 0,
        labels: {
          'malm.io/preparation': 'run',
          'malm.io/preparation-intent': facts.intent.value.operation_id,
        },
        annotations: {
          'malm.io/preparation-create': facts.intent.value.create_id,
          'malm.io/preparation-owner': facts.intent.value.preparation_sha256,
        },
      });
    },
    logs: () => Promise.resolve({ bytes: framed(exitFrame(0)), truncated: false }),
    delete: () => {
      state.deleted += 1;
      state.present = false;
      return Promise.resolve();
    },
  };
  const result = await runOwnedPreparationPod(
    preparation,
    ['run', '--rm', '--network', 'none', image, 'true'],
    {},
    { client: () => Promise.resolve(client) },
  );
  expect(result.stderr).toStrictEqual(Buffer.alloc(0));
  expect(state).toStrictEqual({ present: false, created: 1, deleted: 1 });
});

test('a pod with another create fence is never adopted', async () => {
  const preparation = await preparationWith();
  const state = { created: 0, deleted: 0 };
  const client: PreparationPodClient = {
    namespace,
    create: () => {
      state.created += 1;
      return Promise.reject(new Error('the reply was lost'));
    },
    read: (name) =>
      Promise.resolve(
        observation({
          name,
          uid: podUid,
          labels: { 'malm.io/preparation': 'run', 'malm.io/preparation-intent': operation },
          annotations: { 'malm.io/preparation-create': '99999999-9999-4999-8999-999999999999' },
        }),
      ),
    logs: () => Promise.reject(new Error('unused')),
    delete: () => {
      state.deleted += 1;
      return Promise.resolve();
    },
  };
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['run', '--rm', '--network', 'none', image, 'true'],
      {},
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_HELD' });
  expect(state.deleted).toBe(0);
});

test('an abort during the run deletes the pod and proves it gone', async () => {
  const preparation = await preparationWith();
  const controller = new AbortController();
  const { client, state } = controlledClient({
    waiting: 'ContainerCreating',
    onRead: () => {
      controller.abort();
    },
  });
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['run', '--rm', '--network', 'none', image, 'sleep', '120'],
      { signal: controller.signal },
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_FAILED' });
  expect(state.deleted).toBe(1);
});

test('an init failure keeps its real exit status instead of a helper-specific code', async () => {
  const preparation = await preparationWith();
  const { client, state } = controlledClient({ initExitCode: 127 });
  const run = runOwnedPreparationPod(
    preparation,
    ['run', '--rm', '--network', 'none', image, 'true'],
    {},
    { client: () => Promise.resolve(client) },
  );
  await expect(run).rejects.toMatchObject({ code: 'PREPARATION_POD_FAILED' });
  await expect(run).rejects.toThrow(
    'The preparation init container failed (exit code 127). No candidate was saved.',
  );
  expect(state.deleted).toBe(1);
});

test('an OOMKilled init container keeps its Kubernetes reason', async () => {
  const preparation = await preparationWith();
  const { client } = controlledClient({
    initExitCode: 137,
    initReason: 'OOMKilled',
    initMessage: 'The init container exceeded its memory limit.',
  });
  const run = runOwnedPreparationPod(
    preparation,
    ['run', '--rm', '--network', 'none', image, 'true'],
    {},
    { client: () => Promise.resolve(client) },
  );
  await expect(run).rejects.toMatchObject({ code: 'PREPARATION_POD_FAILED' });
  await expect(run).rejects.toThrow(
    'The preparation init container failed (OOMKilled): The init container exceeded its memory limit.',
  );
});

test('a startup failure reports the Kubernetes reason, not an access problem', async () => {
  const preparation = await preparationWith();
  const { client } = controlledClient({
    waiting: 'CreateContainerConfigError',
    waitingMessage: 'configmap "missing" not found',
  });
  const run = runOwnedPreparationPod(
    preparation,
    ['run', '--rm', '--network', 'none', image, 'true'],
    {},
    { client: () => Promise.resolve(client) },
  );
  await expect(run).rejects.toMatchObject({ code: 'PREPARATION_POD_FAILED' });
  await expect(run).rejects.toThrow(
    'The preparation pod could not be configured (CreateContainerConfigError): configmap "missing" not found.',
  );
});

test('an invalid run leaves no pod journal', async () => {
  const preparation = await preparationWith();
  const { client } = controlledClient({});
  await expect(
    runOwnedPreparationPod(
      preparation,
      ['run', '--user', '0', image, 'true'],
      {},
      { client: () => Promise.resolve(client) },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_INVALID' });
  await expect(readdir(podsDirectory(preparation))).rejects.toThrow('ENOENT');
});

test('a host log path receives the decoded streams', async () => {
  const preparation = await preparationWith();
  const { client } = controlledClient({
    exitCode: 0,
    log: framed(outFrame(Buffer.from('out\n')), errFrame(Buffer.from('err\n')), exitFrame(0)),
  });
  const logPath = join(preparation.directory, 'run.log');
  await writeFile(logPath, '');
  await runOwnedPreparationPod(
    preparation,
    ['run', '--rm', '--network', 'none', image, 'true'],
    { logPath },
    { client: () => Promise.resolve(client) },
  );
  expect(await readFile(logPath, 'utf8')).toBe('out\nerr\n');
});
