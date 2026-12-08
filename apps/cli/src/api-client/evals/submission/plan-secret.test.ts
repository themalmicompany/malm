import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  createPlanSecret,
  deleteRecordedPlanSecret,
  planSecretManifest,
  planSecretName,
  readPlanSecretRecord,
  writePlanSecretRecord,
} from './plan-secret.ts';
import { executeEvaluation } from './execute.ts';
import { deleteOwnedSecrets } from '../../../server/lifecycle.ts';
import { serverStatePath, writeServerState } from '../../../server/state.ts';
import type { ServerState } from '../../../server/server.schema.ts';

const token = `sk-ant-oat01-${'a'.repeat(80)}-plan-token-sentinel`;
const executionId = '00000000-0000-4000-8000-000000000001';
const orgId = '00000000-0000-4000-8000-000000000002';
const evaluationId = '00000000-0000-4000-8000-000000000003';
const kubeconfig = '/private/kubeconfig';
const target = { kubeconfig, context: 'fixture-cluster' };

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'malm-plan-secret-'));
  vi.stubEnv('MALM_HOME', home);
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

const runner = () => {
  const calls: { argv: string[]; input?: string }[] = [];
  const run = (argv: string[], options: { input?: string } = {}) => {
    calls.push({ argv, ...(options.input === undefined ? {} : { input: options.input }) });
    return Promise.resolve({
      code: 0,
      stdout: argv.includes('deployment') ? deployment : '',
      stderr: '',
    });
  };
  return { calls, run };
};

test('the Secret manifest carries the token only in data', () => {
  expect(planSecretManifest({ executionId, orgId, token })).toStrictEqual({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: planSecretName(executionId),
      labels: {
        'app.kubernetes.io/managed-by': 'malm-cli',
        'malm.dev/execution-id': executionId,
        'malm.dev/org-id': orgId,
      },
    },
    type: 'Opaque',
    data: { 'oauth-token': Buffer.from(token, 'utf8').toString('base64') },
  });
  expect(planSecretName(executionId)).toStrictEqual(`malm-plan-${executionId}`);
});

/** The `oauth-token` value of the Secret manifest sent on stdin. */
const manifestToken = (input: string): unknown => {
  const body: unknown = JSON.parse(input);
  if (typeof body !== 'object' || body === null || !('data' in body)) {
    throw new Error('Expected a Secret manifest body.');
  }
  const data = body.data;
  if (typeof data !== 'object' || data === null || !('oauth-token' in data)) {
    throw new Error('Expected an oauth-token data key.');
  }
  return data['oauth-token'];
};

test('creating a Secret sends the token over stdin, never argv', async () => {
  const { calls, run } = runner();
  await createPlanSecret({
    run,
    target,
    namespace: 'malm-trials',
    executionId,
    orgId,
    token,
  });
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0]?.argv)).not.toContain(token);
  expect(manifestToken(calls[0]?.input ?? '')).toStrictEqual(Buffer.from(token).toString('base64'));
  // `-i` attaches stdin and `create` (never `apply`) keeps the token out of the
  // last-applied annotation; an existing Secret fails instead of overwriting.
  expect(calls[0]?.argv).toContain('-i');
  expect(calls[0]?.argv).toContain('create');
  expect(calls[0]?.argv).not.toContain('apply');
});

test('a recorded plan Secret is deleted in the trial namespace', async () => {
  await writeServerState(serverState());
  await writePlanSecretRecord({
    schema_version: 1,
    execution_id: executionId,
    evaluation_id: evaluationId,
    org_id: orgId,
  });
  const { calls, run } = runner();
  expect(
    await deleteRecordedPlanSecret({ profile: 'local', allowLoopbackHttp: false }, executionId, {
      run,
    }),
  ).toStrictEqual(true);
  expect(calls.some((call) => call.argv.includes(planSecretName(executionId)))).toStrictEqual(true);
  expect(calls.some((call) => call.argv.includes('malm-trials'))).toStrictEqual(true);
  expect(await readPlanSecretRecord(executionId)).toStrictEqual(undefined);
});

test('an execution without a recorded plan Secret touches no cluster', async () => {
  await writeServerState(serverState());
  const { calls, run } = runner();
  expect(
    await deleteRecordedPlanSecret({ profile: 'local', allowLoopbackHttp: false }, executionId, {
      run,
    }),
  ).toStrictEqual(false);
  expect(calls).toStrictEqual([]);
});

test('server teardown sweeps labelled plan Secrets from the trial namespace', async () => {
  const { calls, run } = runner();
  // A k3d server sweeps plan Secrets when its record owns a model gateway install.
  await deleteOwnedSecrets({
    run,
    target,
    state: { ...serverState(), model_config_secret_created: true },
    warnings: [],
  });
  const planDelete = calls.find((call) => call.argv.includes('--selector'));
  expect(planDelete).toBeDefined();
  expect(planDelete?.argv).toContain('malm-trials');
  expect(planDelete?.argv).toContain('app.kubernetes.io/managed-by=malm-cli,malm.dev/execution-id');
});

test('a plan run refuses a profile without a local server runtime', async () => {
  await expect(
    executeEvaluation(
      { apiOrigin: 'https://api.example.invalid', profile: 'cloud', allowLoopbackHttp: false },
      {
        evaluation: evaluationId,
        claudePlan: true,
      },
    ),
  ).rejects.toMatchObject({ code: 'CLAUDE_PLAN_SERVER_UNSUPPORTED' });
});

test('a plan run accepts a k3d local server and goes on to read the plan token', async () => {
  await writeServerState(serverState());
  await expect(
    executeEvaluation(
      { profile: 'local', allowLoopbackHttp: false },
      {
        evaluation: evaluationId,
        claudePlan: 'missing-profile',
      },
    ),
  ).rejects.toMatchObject({ code: 'CLAUDE_PLAN_TOKEN_MISSING' });
});

// Records from the retired k3s and existing runtimes no longer parse, so Malm stops
// before choosing a server instead of sending the plan run anywhere.
test.each(['k3s', 'existing'])('a plan run refuses a saved %s server record', async (runtime) => {
  await writeServerState(serverState());
  await writeFile(serverStatePath(), JSON.stringify({ ...serverState(), runtime }));
  await expect(
    executeEvaluation(
      { profile: 'local', allowLoopbackHttp: false },
      {
        evaluation: evaluationId,
        claudePlan: 'missing-profile',
      },
    ),
  ).rejects.toMatchObject({ code: 'SERVER_STATE_INVALID' });
});
