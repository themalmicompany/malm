import { expect, test } from 'vitest';
import {
  evalConfigSchema,
  trialAt,
  trialRecordSchema,
  type TrialRecord,
} from '@malm/eval-contracts';
import { readTrialExecutionFailure, trialExecutionFailureCause } from './trial-failure.ts';

const executionId = '88888888-8888-4888-8888-888888888888';
const config = evalConfigSchema.parse({
  name: 'Task failure fixture',
  evaluation_id: 'task-failure',
  company: {
    id: 'malm',
    name: 'Malm',
    logo_url: 'https://malm.fi/logo.png',
    product: { id: 'malm', name: 'Malm' },
  },
  source: { kind: 'npm', package: 'semver', version: '7.8.6' },
  interface: { kind: 'cli', command: 'semver' },
  agents: [
    {
      kind: 'claude',
      model: 'claude-sonnet-5-5',
      auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' },
    },
  ],
  env: { ANTHROPIC_API_KEY: { kind: 'env', from_env: 'ANTHROPIC_API_KEY' } },
  settings: { concurrency: 1, repetitions: 1 },
  scenarios: [
    {
      id: 'call-semver',
      prompt: 'Run semver.',
      requirements: [
        {
          id: 'fixture-output',
          kind: 'cli',
          match: { any_of: [{ prefix: ['semver', '1.2.3'] }] },
          expect: { exit_code: 0 },
        },
      ],
    },
  ],
});
const identity = trialAt(executionId, config, 0);
const trialId = identity.trial_id;
const harborTrialId = '66666666-6666-4666-8666-666666666666';
const harbor = `trials/${trialId}/attempts/1/evidence/harbor/${harborTrialId}__a1`;

const trial = (status: TrialRecord['status']): TrialRecord =>
  trialRecordSchema.parse({
    ...identity,
    status,
    ...(status === 'failed' ? { reason: 'The runtime recorded an execution exception.' } : {}),
    harbor_trial_id: harborTrialId,
    harbor_directory: `/var/lib/malm-controller/${harbor}`,
  });

/** The compact JSON the Python task handoff writes, including Harbor's ExceptionInfo. */
const pythonHandoff = (outcome: 'completed' | 'failed', exception: unknown) =>
  Buffer.from(
    JSON.stringify({
      version: 1,
      execution_id: '88888888-8888-4888-8888-888888888888',
      trial_id: trialId,
      task_execution_id: harborTrialId,
      task_finished_at: '2026-12-05T01:53:05.000Z',
      outcome,
      capture_gaps: [],
      step_result: {
        step_name: 'task',
        agent_result: null,
        verifier_result: null,
        exception_info: exception,
        agent_execution: null,
        verifier: null,
      },
    }),
  );

test('a failed task step keeps the diagnostic tail instead of the command echo', async () => {
  const cause = await readTrialExecutionFailure({
    read: (path) =>
      Promise.resolve(
        path === `${harbor}/steps/task/malm-outcome.json`
          ? pythonHandoff('failed', {
              exception_type: 'NetworkConnectionError',
              exception_message:
                'Command failed (exit 1): export PATH=…; printf … | claude --verbose --output-format=stream-json\nstdout: None\nstderr: connect ECONNREFUSED 10.43.0.10:3110\n',
              exception_traceback: 'Traceback (most recent call last): ...',
              occurred_at: '2026-12-05T01:53:04.000Z',
            })
          : null,
      ),
    trial: trial('failed'),
    harbor,
  });
  expect(cause).toStrictEqual({
    code: 'TRIAL_TASK_EXECUTION_FAILED',
    message: 'NetworkConnectionError: stdout: None stderr: connect ECONNREFUSED 10.43.0.10:3110',
    next: 'Inspect the retained task evidence for this trial, then retry the execution if its outcome is still needed.',
  });
});

test('the exception text is redacted with the per-trial secrets before it is bounded', () => {
  const cause = trialExecutionFailureCause({
    exception: {
      exception_type: 'NetworkConnectionError',
      exception_message:
        'Command failed (exit 1): claude --api-key sk-trial-secret\nstderr: Authorization: Bearer sk-trial-secret\n',
    },
    secrets: ['sk-trial-secret'],
  });
  expect(cause.message).toStrictEqual('NetworkConnectionError: stderr: Authorization: [redacted]');
  expect(cause.message).not.toContain('sk-trial-secret');
});

test('a trial that failed outside the task step falls back to its recorded reason', async () => {
  const cause = await readTrialExecutionFailure({
    read: (path) =>
      Promise.resolve(
        path === `${harbor}/steps/task/malm-outcome.json` ? pythonHandoff('completed', null) : null,
      ),
    trial: trial('failed'),
    harbor,
  });
  expect(cause).toStrictEqual({
    code: 'TRIAL_EXECUTION_FAILED',
    message: 'The runtime recorded an execution exception.',
    next: 'Inspect the retained task evidence for this trial, then retry the execution if its outcome is still needed.',
  });
});

test('a missing task handoff still names the failed trial', async () => {
  await expect(
    readTrialExecutionFailure({
      read: () => Promise.resolve(null),
      trial: trial('failed'),
      harbor,
    }),
  ).resolves.toStrictEqual({
    code: 'TRIAL_EXECUTION_FAILED',
    message: 'The runtime recorded an execution exception.',
    next: 'Inspect the retained task evidence for this trial, then retry the execution if its outcome is still needed.',
  });
});

test('a completed or unreadable trial has no execution failure', async () => {
  await expect(
    readTrialExecutionFailure({
      read: () => Promise.resolve(null),
      trial: trial('completed'),
      harbor,
    }),
  ).resolves.toBeUndefined();
});

test('exception text is control-stripped and bounded from the tail', () => {
  const cause = trialExecutionFailureCause({
    exception: { exception_type: 'ValueError', exception_message: 'a\u0000b\tc'.repeat(200) },
  });
  expect(cause.code).toStrictEqual('TRIAL_TASK_EXECUTION_FAILED');
  expect(cause.message.length).toStrictEqual(448);
  expect(cause.message.startsWith('ValueError: ')).toStrictEqual(true);
  expect(cause.message.endsWith('a b c')).toStrictEqual(true);
  expect(/\p{Cc}/u.test(cause.message)).toStrictEqual(false);
});

test.each([
  ['401', 'MODEL_PROVIDER_AUTH_REJECTED'],
  ['403', 'MODEL_PROVIDER_PERMISSION_DENIED'],
])('a Claude %s result becomes %s with a fix-the-credential hint', (status, code) => {
  const cause = trialExecutionFailureCause({
    exception: {
      exception_type: 'UnknownApiError',
      exception_message: `ailed":0},"is_error":true,"api_error_status":${status},"result":"Failed to authenticate. API Error: ${status} Request could not be processed.","type":"result"}`,
    },
  });
  expect(cause).toStrictEqual({
    code,
    message: `The model provider rejected the trial's credentials (HTTP ${status}).`,
    next: 'Set a valid model key and run malm server down and malm server up, or reconnect the Claude plan with malm plan connect claude --container-token. Retrying will not help.',
  });
});

/** Claude Code 2.1.308's result fields, from is_error on, when the gateway answers 402. */
const noCreditResult =
  '{"is_error":true,"num_turns":1,"subtype":"success","api_error_status":402,"result":"Credit balance is too low","type":"result","duration_ms":128,"uuid":"00000000-0000-4000-8000-000000000402","queued_turn_count":0,"result_index":0}';

test('a Claude 402 result maps to no credit even when stderr follows it', () => {
  const cause = trialExecutionFailureCause({
    exception: {
      exception_type: 'NonZeroAgentExitCodeError',
      exception_message: `${noCreditResult}\nstderr: ${'x'.repeat(500)}`,
    },
  });
  expect(cause).toStrictEqual({
    code: 'MODEL_PROVIDER_CREDIT_EXHAUSTED',
    message: `The model provider account has no credit left: "api_error_status":402,"result":"Credit balance is too low","type":"result","duration_ms":128,"uuid":"00000000-0000-4000-8000-000000000402","queued_turn_count":0,"result_index":0} stderr: ${'x'.repeat(213)}`,
    next: 'Add credit to the provider account and run the execution again, or export another key and run malm server up.',
  });
});

test('credit words in the agent result text do not stop retries', () => {
  const message =
    '{"type":"result","subtype":"error_max_turns","is_error":true,"result":"Added the credit balance is too low banner"}';
  const cause = trialExecutionFailureCause({
    exception: { exception_type: 'NonZeroAgentExitCodeError', exception_message: message },
  });
  expect(cause.code).toBe('TRIAL_TASK_EXECUTION_FAILED');
});
