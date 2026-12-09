import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Access from '../execution/access.ts';
import type * as Account from '../../account.ts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ServerState } from '../../../server/server.schema.ts';

const boundary = vi.hoisted(() => ({
  account: vi.fn(),
  read: vi.fn<
    (
      account: unknown,
      ids: { evaluation: string; execution: string },
    ) => Promise<{ status: string }>
  >(),
}));

vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: boundary.account,
  accountArguments: () => [],
}));
vi.mock('../execution/access.ts', async (original) => ({
  ...(await original<typeof Access>()),
  readExecution: boundary.read,
}));

import {
  deleteRecordedPlanSecret,
  planSecretName,
  readPlanSecretRecord,
  sweepTerminalPlanSecrets,
  writePlanSecretRecord,
} from './plan-secret.ts';
import { kubectlContainer } from '../../../server/lifecycle.ts';
import { writeServerState } from '../../../server/state.ts';

const terminal = '00000000-0000-4000-8000-000000000001';
const running = '00000000-0000-4000-8000-000000000002';
const unrecorded = '00000000-0000-4000-8000-000000000003';
const evaluation = '00000000-0000-4000-8000-000000000004';
const org = '00000000-0000-4000-8000-000000000005';
const otherOrg = '00000000-0000-4000-8000-000000000006';
const foreign = '00000000-0000-4000-8000-000000000007';
const account = { profile: 'local', allowLoopbackHttp: false };

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'malm-plan-sweep-'));
  vi.stubEnv('MALM_HOME', home);
  boundary.account.mockReset();
  boundary.read.mockReset();
  boundary.account.mockResolvedValue({
    origin: 'https://fixture.invalid',
    profile: 'local',
    identity: { organization: { id: org } },
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const serverState = (): ServerState => ({
  schema_version: 2,
  runtime: 'k3d',
  cluster: 'malm',
  registry: 'malm-registry',
  registry_created: false,
  status: 'ready',
  port: 3100,
  origin: 'http://127.0.0.1:3100',
  profile: 'local',
});

const deployment = JSON.stringify({
  spec: {
    template: {
      spec: {
        containers: [{ env: [{ name: 'CONTROLLER_NAMESPACE', value: 'malm-trials' }] }],
      },
    },
  },
});

const runner = (names: string[]) => {
  const calls: string[][] = [];
  const run = (argv: string[]) => {
    calls.push(argv);
    if (argv.includes('get') && argv.includes('--selector')) {
      return Promise.resolve({ code: 0, stdout: names.join('\n') + '\n', stderr: '' });
    }
    return Promise.resolve({
      code: 0,
      stdout: argv.includes('deployment') ? deployment : '',
      stderr: '',
    });
  };
  return {
    calls,
    run,
    deleted: () =>
      calls
        .filter((argv) => argv.includes('delete') && argv.includes('secret'))
        .map((argv) => argv.find((argument) => argument.startsWith('malm-plan-'))),
  };
};

const record = async (executionId: string, organization = org) =>
  writePlanSecretRecord({
    schema_version: 1,
    execution_id: executionId,
    evaluation_id: evaluation,
    org_id: organization,
  });

const statusError = (status: number) =>
  Object.assign(new Error('The execution could not be read.'), { details: { status } });

const kubectl = (namespace: string, ...args: string[]): string[] => [
  ...kubectlContainer(namespace),
  ...args,
];

test('the sweep never reads or deletes a Secret recorded for another organization', async () => {
  await writeServerState(serverState());
  await record(foreign, otherOrg);
  await record(terminal);
  boundary.read.mockRejectedValue(statusError(404));
  const { calls, run } = runner([planSecretName(foreign), planSecretName(terminal)]);
  expect(await sweepTerminalPlanSecrets(account, { run })).toStrictEqual({ deleted: 1 });
  expect(calls).toStrictEqual([
    kubectl('malm', 'get', 'deployment', 'malm-controller', '--output', 'json'),
    kubectl(
      'malm-trials',
      'get',
      'secret',
      '--selector',
      'app.kubernetes.io/managed-by=malm-cli,malm.dev/execution-id',
      '--output',
      'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}',
    ),
    kubectl('malm-trials', 'delete', 'secret', planSecretName(terminal), '--ignore-not-found'),
  ]);
  expect(boundary.read.mock.calls.map((call) => call[1])).toStrictEqual([
    { evaluation, execution: terminal },
  ]);
  expect(await readPlanSecretRecord(foreign)).toStrictEqual({
    schema_version: 1,
    execution_id: foreign,
    evaluation_id: evaluation,
    org_id: otherOrg,
  });
});

test('every existing execution keeps its plan Secret for its AI analysis', async () => {
  await writeServerState(serverState());
  const cancelled = '00000000-0000-4000-8000-000000000007';
  const completed = '00000000-0000-4000-8000-000000000008';
  const statuses = new Map([
    [terminal, 'failed'],
    [cancelled, 'cancelled'],
    [completed, 'completed'],
    [running, 'running'],
  ]);
  for (const execution of statuses.keys()) {
    await record(execution);
  }
  boundary.read.mockImplementation((_account: unknown, ids: { execution: string }) =>
    Promise.resolve({ status: statuses.get(ids.execution) ?? 'unknown' }),
  );
  const sweep = runner([...statuses.keys(), unrecorded].map(planSecretName));
  expect(await sweepTerminalPlanSecrets(account, { run: sweep.run })).toStrictEqual({
    deleted: 0,
  });
  // `malm execution watch` releases a finished execution's Secret through the same rule.
  const watch = runner([]);
  expect(await deleteRecordedPlanSecret(account, completed, { run: watch.run })).toStrictEqual(
    false,
  );
  expect([...sweep.deleted(), ...watch.deleted()]).toStrictEqual([]);
  for (const kept of statuses.keys()) {
    expect(await readPlanSecretRecord(kept)).toStrictEqual({
      schema_version: 1,
      execution_id: kept,
      evaluation_id: evaluation,
      org_id: org,
    });
  }
});

test('watch releases the recorded Secret of a definitely missing execution', async () => {
  await writeServerState(serverState());
  await record(terminal);
  boundary.read.mockRejectedValue(statusError(404));
  const { run, deleted } = runner([]);
  expect(await deleteRecordedPlanSecret(account, terminal, { run })).toStrictEqual(true);
  expect(deleted()).toStrictEqual([planSecretName(terminal)]);
  expect(await readPlanSecretRecord(terminal)).toStrictEqual(undefined);
});

test('a definitely missing execution releases its recorded Secret', async () => {
  await writeServerState(serverState());
  await record(terminal);
  boundary.read.mockRejectedValue(statusError(404));
  const { run, deleted } = runner([planSecretName(terminal)]);
  expect(await sweepTerminalPlanSecrets(account, { run })).toStrictEqual({ deleted: 1 });
  expect(deleted()).toStrictEqual([planSecretName(terminal)]);
});

test('an uncertain read keeps the Secret for a later sweep', async () => {
  await writeServerState(serverState());
  for (const exec of [terminal, running]) {
    await record(exec);
  }
  const missing = runner([planSecretName(terminal)]);
  boundary.read.mockRejectedValue(new Error('socket hang up'));
  expect(await sweepTerminalPlanSecrets(account, { run: missing.run })).toStrictEqual({
    deleted: 0,
  });
  expect(missing.deleted()).toStrictEqual([]);

  const unavailable = runner([planSecretName(running)]);
  boundary.read.mockRejectedValue(statusError(503));
  expect(await sweepTerminalPlanSecrets(account, { run: unavailable.run })).toStrictEqual({
    deleted: 0,
  });
  expect(unavailable.deleted()).toStrictEqual([]);

  const unauthorized = runner([planSecretName(running)]);
  boundary.read.mockRejectedValue(statusError(401));
  expect(await sweepTerminalPlanSecrets(account, { run: unauthorized.run })).toStrictEqual({
    deleted: 0,
  });
  expect(unauthorized.deleted()).toStrictEqual([]);
  expect(await readPlanSecretRecord(terminal)).not.toBeUndefined();
  expect(await readPlanSecretRecord(running)).not.toBeUndefined();
});
