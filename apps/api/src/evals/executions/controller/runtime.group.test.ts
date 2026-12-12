import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import './runtime-group-mocks.fixture.ts';
import { host } from './runtime-group-host.fixture.ts';
import {
  completeGroup,
  config,
  configSha,
  declaring,
  dispatchStarts,
  executionId,
  failed,
  frozen,
  ordinary,
  pool,
  replies,
  resetHost,
  resources,
  scopes,
  store,
  workFor,
} from './runtime-group.fixture.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import {
  evalConfigSchema,
  controllerRuntimeGroupResultSchema,
  controllerRuntimeResultSchema,
} from '@malm/eval-contracts';
import { ControllerLaunchSkippedError } from './diagnostics.ts';
import { LinearObservationError } from './observation.ts';
import { runControllerTrials } from './runtime.ts';

beforeEach(resetHost);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await pool.$client.end();
});

test('one member observation failure denies only that member and siblings continue', async () => {
  const local = { ...config, CONTROLLER_TRIAL_APPARMOR: 'local-unavailable' as const };
  await expect(
    runControllerTrials({
      config: local,
      pool,
      store,
      claims: scopes.map((scope) => ({ scope, claimedAt: 0 })),
      shutdown: new AbortController().signal,
      waitForPlacement: () => Promise.resolve(),
      stdio: true,
    }),
  ).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'granted', 'granted']);
  expect(host.markTrialUncertain).not.toHaveBeenCalled();
  const stopped = host.kubernetesControl.mock.calls
    .filter(([, request]) => request.operation === 'stop')
    .map(([, request]) => request.scope?.trial_id);
  expect(stopped).toStrictEqual([ordinary.trial_id, declaring.trial_id]);
  // The trial AppArmor mode reaches every placement and the control child's assignment.
  expect(host.place.mock.calls.map(([input]) => input.environment.apparmor)).toStrictEqual([
    'local-unavailable',
    'local-unavailable',
    'local-unavailable',
  ]);
  expect(host.runBoundedChild.mock.calls[0]?.[1].invocation.assignment.kubernetes).toStrictEqual(
    expect.objectContaining({ apparmor: 'local-unavailable' }),
  );
  // The eval's sealed network setting reaches every placement.
  expect(host.place.mock.calls.map(([input]) => input.environment.network)).toStrictEqual([
    'sealed',
    'sealed',
    'sealed',
  ]);
});

test('a Connection-backed trial assignment carries the target credential variable', async () => {
  host.controllerTargetCredentials.mockImplementation((_config, { scope }) =>
    Promise.resolve({
      scope,
      config_sha256: configSha,
      environment: { LINEAR_API_KEY: 'target-secret' },
      candidate_env: ['LINEAR_API_KEY'],
      secrets: ['target-secret'],
      policy: [],
      egress: [],
    }),
  );
  await runControllerTrials({
    config,
    pool,
    store,
    claims: scopes.map((scope) => ({ scope, claimedAt: 0 })),
    shutdown: new AbortController().signal,
    waitForPlacement: () => Promise.resolve(),
    stdio: true,
  });

  const assignment = host.runBoundedChild.mock.calls[0]?.[1].invocation.assignment;
  expect(assignment?.environment).toStrictEqual(
    expect.objectContaining({ LINEAR_API_KEY: 'target-secret' }),
  );
  expect(assignment?.kubernetes).toStrictEqual(
    expect.objectContaining({ candidate_env: ['LINEAR_API_KEY'] }),
  );
});

test('an intentional placement denial is not a skipped launch', async () => {
  host.place.mockRejectedValueOnce(
    new ApiError(409, 'ATTEMPT_NOT_STARTABLE', 'The attempt is no longer startable.'),
  );
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    const directory = input.invocation.assignment.directory;
    replies.push(
      await input.dispatch(
        JSON.stringify({
          protocol: 'controller_kubernetes_v1',
          request_id: randomUUID(),
          event: 'trial_start',
          trial_id: ordinary.trial_id,
          attempt: ordinary.attempt,
          harbor_trial_id: randomUUID(),
          harbor_directory: join(
            directory,
            'trials',
            ordinary.trial_id,
            'attempts',
            String(ordinary.attempt),
            'evidence',
            'harbor',
            `${ordinary.trial_id}__a${String(ordinary.attempt)}`,
          ),
        }),
      ),
    );
    return {
      code: 0,
      stdout: JSON.stringify(
        controllerRuntimeResultSchema.parse({
          execution_id: executionId,
          status: 'failed',
          resources,
        }),
      ),
      stderr: '',
    };
  });

  await expect(
    runControllerTrials({
      config,
      pool,
      store,
      claims: [{ scope: ordinary, claimedAt: 0 }],
      shutdown: new AbortController().signal,
      waitForPlacement: () => Promise.resolve(),
      stdio: true,
    }),
  ).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied']);
  expect(host.markTrialUncertain).not.toHaveBeenCalled();
});

test('a sibling denial leaves an unrequested member uncertain, not a skipped launch', async () => {
  host.place.mockRejectedValueOnce(
    new LinearObservationError(
      'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE',
      'The controller has no Linear read credential.',
    ),
  );
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    const directory = input.invocation.assignment.directory;
    replies.push(
      await input.dispatch(
        JSON.stringify({
          protocol: 'controller_kubernetes_v1',
          request_id: randomUUID(),
          event: 'trial_start',
          trial_id: ordinary.trial_id,
          attempt: ordinary.attempt,
          harbor_trial_id: randomUUID(),
          harbor_directory: join(
            directory,
            'trials',
            ordinary.trial_id,
            'attempts',
            String(ordinary.attempt),
            'evidence',
            'harbor',
            `${ordinary.trial_id}__a${String(ordinary.attempt)}`,
          ),
        }),
      ),
    );
    return {
      code: 0,
      stdout: JSON.stringify(
        controllerRuntimeGroupResultSchema.parse({
          execution_id: executionId,
          status: 'failed',
          resources,
          attempts: [ordinary, declaring].map((scope) => ({
            trial_id: scope.trial_id,
            attempt: scope.attempt,
            status: 'failed',
          })),
        }),
      ),
      stderr: '',
    };
  });

  await expect(
    runControllerTrials({
      config,
      pool,
      store,
      claims: [
        { scope: ordinary, claimedAt: 0 },
        { scope: declaring, claimedAt: 0 },
      ],
      shutdown: new AbortController().signal,
      waitForPlacement: () => Promise.resolve(),
      stdio: true,
    }),
  ).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied']);
  expect(host.markTrialUncertain.mock.calls).toStrictEqual([[pool, declaring]]);
});

test('runtime stdout nested too deep to validate still settles every member as unknown', async () => {
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    await dispatchStarts(input);
    return { code: 0, stdout: '['.repeat(5000) + ']'.repeat(5000), stderr: '' };
  });

  await expect(
    runControllerTrials({
      config,
      pool,
      store,
      claims: scopes.map((scope) => ({ scope, claimedAt: 0 })),
      shutdown: new AbortController().signal,
      waitForPlacement: () => Promise.resolve(),
      stdio: true,
    }),
  ).resolves.toBeUndefined();

  const facts = (name: string) =>
    host.saveControllerFact.mock.calls.filter(([path]) => path.endsWith(name));
  expect(facts('runtime-exit.json')).toHaveLength(scopes.length);
  expect(facts('outcome.json').map(([, fact]) => fact)).toMatchObject([
    { result: { status: 'unknown' } },
    { result: { status: 'unknown' } },
  ]);
  expect(host.holdTrialFinalization.mock.calls.map((call) => call[2])).toStrictEqual([
    expect.objectContaining({ uncertain: true }),
    expect.objectContaining({ uncertain: true }),
  ]);
});

test('a runtime that closes without requesting a launch names the skipped cause', async () => {
  host.runBoundedChild.mockResolvedValue({
    code: 1,
    stdout: '',
    stderr: 'unrelated\nruntime job exited 1: KeyError: attempt_no\n',
  });
  let thrown: unknown;
  try {
    await runControllerTrials({
      config,
      pool,
      store,
      claims: [{ scope: ordinary, claimedAt: 0 }],
      shutdown: new AbortController().signal,
      waitForPlacement: () => Promise.resolve(),
      stdio: true,
    });
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof ControllerLaunchSkippedError)) {
    throw thrown;
  }
  expect({
    name: thrown.name,
    code: thrown.code,
    message: thrown.message,
    scopes: thrown.scopes,
  }).toStrictEqual({
    name: 'ControllerLaunchSkippedError',
    code: 'CONTROLLER_LAUNCH_SKIPPED',
    message:
      'The runtime finished without launching the claimed attempt: no launch was requested: runtime job exited 1: KeyError: attempt_no.',
    scopes: [ordinary],
  });
  expect(host.markTrialUncertain.mock.calls).toStrictEqual([[pool, ordinary]]);
});

test.each([
  [{ plan_auth: true }, [['claude-plan'], undefined]],
  [{ chatgpt_plan: true }, [undefined, ['chatgpt-plan']]],
  [{ plan_auth: true, chatgpt_plan: true }, [['claude-plan'], ['chatgpt-plan']]],
])('a plan execution %j mounts each plan only on its own agent trials', async (plans, expected) => {
  const mixed = evalConfigSchema.parse({
    ...frozen,
    agents: [
      {
        kind: 'claude',
        model: 'claude-opus-4-7',
        auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' },
      },
      frozen.agents[0],
    ],
  });
  const members = [0, 1].map((index) => ({
    ...failed,
    trial_id: failed.trial_id.replace('agent-0', `agent-${String(index)}`),
  }));
  host.readControllerWork.mockImplementation((_pool, scope) => {
    return Promise.resolve({ ...workFor(scope), config: mixed, ...plans });
  });
  host.controllerTargetCredentials.mockImplementation((_config, { scope }) =>
    Promise.resolve({
      scope,
      config_sha256: canonicalJson(toJsonValue(mixed)).hash,
      environment: {},
      candidate_env: [],
      secrets: [],
      policy: [],
      egress: [],
    }),
  );
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    for (const scope of members) {
      await input.dispatch(
        JSON.stringify({
          protocol: 'controller_kubernetes_v1',
          request_id: randomUUID(),
          event: 'trial_start',
          trial_id: scope.trial_id,
          attempt: scope.attempt,
          harbor_trial_id: randomUUID(),
          harbor_directory: join(
            input.invocation.assignment.directory,
            'trials',
            scope.trial_id,
            'attempts',
            String(scope.attempt),
            'evidence',
            'harbor',
            `${scope.trial_id}__a${String(scope.attempt)}`,
          ),
        }),
      );
    }
    return {
      ...completeGroup(),
      stdout: JSON.stringify(
        controllerRuntimeGroupResultSchema.parse({
          execution_id: executionId,
          status: 'completed',
          resources,
          attempts: members.map((scope) => ({
            trial_id: scope.trial_id,
            attempt: scope.attempt,
            status: 'completed',
          })),
        }),
      ),
    };
  });
  await runControllerTrials({
    config: { ...config, LOCAL_PLAN_SECRETS: '1' },
    pool,
    store,
    claims: members.map((scope) => ({ scope, claimedAt: 0 })),
    shutdown: new AbortController().signal,
    waitForPlacement: () => Promise.resolve(),
    stdio: true,
  });

  // Agent 0 is Claude Code and agent 1 is Codex: neither pod sees the other plan's credential.
  expect(
    host.place.mock.calls.map(([input]) => [
      input.scope.trial_id,
      input.environment.plan_auth?.plans,
    ]),
  ).toStrictEqual([
    [members[0]?.trial_id, expected[0]],
    [members[1]?.trial_id, expected[1]],
  ]);
});
