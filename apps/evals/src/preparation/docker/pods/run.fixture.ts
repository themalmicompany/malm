import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { preparationOptionsSchema, preparationOwnerSchema } from '../../prepare.schema.ts';
import { parseContainerArguments } from '../containers/arguments.ts';
import { sealResourceFile } from '../resource-files.ts';
import { preparationPodComputeImageEnvironment } from './pod-spec.ts';
import { preparationPodObservationSchema } from './pods.schema.ts';
import { preparationPodFramePrefix } from './helper.ts';
import type { PreparationPodClient } from './client.ts';

export const id = '11111111-1111-4111-8111-111111111111';
export const operation = '22222222-2222-4222-8222-222222222222';
export const namespace = 'malm-preparation';
export const image = `registry.example.test/malm/eval/runtime@sha256:${'c'.repeat(64)}`;
export const computeImage = `registry.example.test/malm/eval/compute@sha256:${'d'.repeat(64)}`;
export const create = '33333333-3333-4333-8333-333333333333';
export const podUid = '44444444-4444-4444-8444-444444444444';
export const podName = `malm-prep-${id}-1-${operation}`;
export const coordinatorName = `preparation-${'a'.repeat(32)}`;
export const coordinatorUid = '99999999-9999-4999-8999-999999999999';
export const owner = { name: coordinatorName, uid: coordinatorUid };

export const roots: string[] = [];

export const resetExecutionEnvironment = () => {
  process.env['MALM_RUNTIME_POD_NAME'] = coordinatorName;
  process.env['MALM_RUNTIME_POD_UID'] = coordinatorUid;
  process.env[preparationPodComputeImageEnvironment] = computeImage;
};

export const cleanupExecutionRoots = async () => {
  delete process.env['MALM_RUNTIME_POD_NAME'];
  delete process.env['MALM_RUNTIME_POD_UID'];
  delete process.env['MALM_PREPARATION_COMPUTE_IMAGE'];
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
};

export const preparationWith = async () => {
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

export type Preparation = Awaited<ReturnType<typeof preparationWith>>;

const compact = (record: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));

const phase = (exitCode: number | undefined) => {
  if (exitCode === undefined) {
    return 'Running';
  }
  return exitCode === 0 ? 'Succeeded' : 'Failed';
};

const containerState = (input: {
  exitCode?: number | undefined;
  waiting?: string | undefined;
  waitingMessage?: string | undefined;
}) => {
  if (input.exitCode !== undefined) {
    return { terminated: { exitCode: input.exitCode } };
  }
  if (input.waiting === undefined) {
    return { running: {} };
  }
  return { waiting: compact({ reason: input.waiting, message: input.waitingMessage }) };
};

export const observation = (input: {
  name: string;
  uid: string;
  exitCode?: number | undefined;
  waiting?: string | undefined;
  waitingMessage?: string | undefined;
  initExitCode?: number | undefined;
  initReason?: string | undefined;
  initMessage?: string | undefined;
  deletionTimestamp?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}) =>
  preparationPodObservationSchema.parse({
    metadata: compact({
      name: input.name,
      namespace,
      uid: input.uid,
      deletionTimestamp: input.deletionTimestamp,
      labels: input.labels ?? { 'malm.io/preparation': 'run' },
      annotations: input.annotations ?? {},
    }),
    spec: { containers: [{ name: 'run', image }] },
    status: compact({
      phase: phase(input.exitCode),
      initContainerStatuses:
        input.initExitCode === undefined
          ? undefined
          : [
              {
                state: {
                  terminated: compact({
                    exitCode: input.initExitCode,
                    reason: input.initReason,
                    message: input.initMessage,
                  }),
                },
              },
            ],
      containerStatuses: [{ state: containerState(input) }],
    }),
  });

export const framed = (...lines: string[]) =>
  Buffer.from(lines.map((line) => line + '\n').join(''));

export const outFrame = (bytes: Buffer) =>
  `${preparationPodFramePrefix} OUT ${bytes.toString('base64')}`;
export const errFrame = (bytes: Buffer) =>
  `${preparationPodFramePrefix} ERR ${bytes.toString('base64')}`;
export const exitFrame = (code: number) =>
  `${preparationPodFramePrefix} EXIT ${Buffer.from(String(code)).toString('base64')}`;

/** A fake API that removes the pod on delete, so the stop proof can finish. */
export const controlledClient = (input: {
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
              exitCode: input.exitCode,
              waiting: input.waiting,
              waitingMessage: input.waitingMessage,
              initExitCode: input.initExitCode,
              initReason: input.initReason,
              initMessage: input.initMessage,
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

export const parsedExecution = () =>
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

export const helperEnvironment = (environment: Record<string, string> = {}) =>
  Buffer.from(
    JSON.stringify(
      Object.fromEntries(
        Object.entries(environment).sort(([left], [right]) => left.localeCompare(right)),
      ),
    ),
  ).toString('base64');
