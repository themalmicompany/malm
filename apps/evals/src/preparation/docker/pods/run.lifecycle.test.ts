import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { provePreparationPodAbsent, stopPreparationPod } from './lifecycle.ts';
import { podsDirectory, readPreparationPodOperation } from './journal.ts';
import { runOwnedPreparationPod } from './run.ts';
import { PreparationPodError } from './pods.schema.ts';
import { preparationPodFramePrefix } from './helper.ts';
import type { PreparationPodClient } from './client.ts';
import {
  cleanupExecutionRoots,
  controlledClient,
  errFrame,
  exitFrame,
  framed,
  image,
  namespace,
  observation,
  operation,
  outFrame,
  podName,
  podUid,
  preparationWith,
  resetExecutionEnvironment,
} from './run.fixture.ts';

beforeEach(resetExecutionEnvironment);
afterEach(cleanupExecutionRoots);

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
