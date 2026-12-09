import { expect, test } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  hostedEvalConfigSchema,
  runRecordSchema,
  trialRecordSchema,
  workerCheckpointSchema,
  checkpointRecoveryEnvelopeSchema,
} from '@malm/eval-contracts';
import { candidate, config } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import { inventory } from '../../../apps/evals/src/supervision/capture/inventory.ts';
import { retainRecoveryMinimum } from '../../../apps/evals/src/supervision/capture/minimum/recovery.ts';
import { digest } from '../../../apps/evals/src/supervision/capture/files.ts';
import { verifyNativeFiles } from '../../../apps/api/src/evals/execution-workers/evidence/native/files.ts';

const id = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const frozenConfig = hostedEvalConfigSchema.parse({
  ...config,
  evaluation_id: id(2),
  env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' } },
  agents: [
    {
      kind: 'opencode',
      model: 'deepseek/deepseek-flash',
      auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: config.scenarios.slice(0, 1),
});
const execution = runRecordSchema.parse({
  execution_id: id(3),
  evaluation_id: id(2),
  status: 'failed',
  created_at: '2026-11-01T00:00:00Z',
  finished_at: '2026-11-01T00:00:02Z',
  config: frozenConfig,
  candidate,
  grading_policy: 'independent-v1',
  harbor_directory: '/private/harbor',
});
const trial = trialRecordSchema.parse({
  execution_id: id(3),
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  scenario_id: 'scenario-0',
  coding_agent_index: 0,
  repetition: 1,
  status: 'failed',
  started_at: '2026-11-01T00:00:00Z',
  finished_at: '2026-11-01T00:00:02Z',
  harbor_trial_id: id(4),
});
const record = `trials/${trial.trial_id}/attempts/1/trial.json`;
const native = {
  id: id(4),
  trial_name: `${trial.trial_id}__a1`,
  started_at: '2026-11-01T00:00:00Z',
  finished_at: '2026-11-01T00:00:01Z',
  exception_info: {
    exception_type: 'RuntimeError',
    exception_message: 'Environment startup failed.',
  },
  agent_setup: null,
  agent_execution: null,
  agent_result: null,
  step_results: null,
};
const collect = async (result: unknown) => {
  const source = new Map([
    ['execution.json', Buffer.from(JSON.stringify(execution))],
    [record, Buffer.from(JSON.stringify(trial))],
    [
      record.replace('trial.json', `evidence/harbor/${trial.trial_id}__a1/result.json`),
      Buffer.from(JSON.stringify(result)),
    ],
  ]);
  const files = inventory({
    close: () => Promise.resolve(),
    list: () => Promise.resolve([]),
    read: (path) => Promise.resolve(source.get(path) ?? null),
  });
  const recovery = await retainRecoveryMinimum(files, execution, trial, 1);
  return { files, recovery };
};

test('a frozen pre-agent failure is recoverable without inventing an agent transcript', async () => {
  const { files, recovery } = await collect({
    ...native,
    config: { ignored: 'opaque Harbor configuration' },
  });
  const path = record.replace('trial.json', 'startup-failure.json');
  const snapshot = files.files.get(path);
  expect.assert(snapshot);
  expect(JSON.parse(snapshot.toString('utf8'))).toStrictEqual(native);
  expect(recovery).toStrictEqual({
    status: 'complete',
    envelope: record.replace('trial.json', 'recovery.json'),
    missing: [],
  });
  const envelope = checkpointRecoveryEnvelopeSchema.parse(
    JSON.parse((await files.required(recovery.envelope ?? '')).toString('utf8')),
  );
  expect({ trace: envelope.trace, startup_failure: envelope.startup_failure }).toStrictEqual({
    trace: null,
    startup_failure: { path, sha256: digest(snapshot) },
  });
  const manifest = workerCheckpointSchema.parse({
    schema_version: 1,
    org_id: id(1),
    evaluation_id: id(2),
    execution_id: id(3),
    worker_id: id(5),
    request_id: id(6),
    owner_epoch: 1,
    action_revision: 1,
    sequence: 1,
    status: 'failed',
    release_hash: 'a'.repeat(64),
    input_sha256: 'b'.repeat(64),
    config_sha256: canonicalJson(toJsonValue(frozenConfig)).hash,
    preparation_sha256: canonicalJson(toJsonValue(candidate)).hash,
    attempts: [
      {
        trial_id: trial.trial_id,
        attempt: 1,
        status: 'failed',
        record,
        grade: null,
        recovery,
      },
    ],
    files: [...files.files].map(([path, body]) => ({
      path,
      bytes: body.length,
      sha256: digest(body),
    })),
  });
  const unused = () => Promise.reject(new Error('Unexpected storage operation.'));
  const store: ObjectStore = {
    writeStaging: unused,
    verify: unused,
    seal: unused,
    deleteStaging: unused,
    putJson: unused,
    readVerified: unused,
    close: () => undefined,
    readJson: (ref, schema) => {
      const entry = [...files.files.values()].find((body) => ref.key.endsWith(digest(body)));
      expect.assert(entry);
      return Promise.resolve(schema.parse(JSON.parse(entry.toString('utf8'))));
    },
  };
  await expect(
    verifyNativeFiles({
      store,
      bucket: 'private',
      row: {
        id: id(3),
        org_id: id(1),
        evaluation_id: id(2),
        config_snapshot: frozenConfig,
        selected_trials: [
          {
            trial_id: trial.trial_id,
            scenario_id: trial.scenario_id,
            coding_agent_index: 0,
            repetition: 1,
            attempt: 1,
          },
        ],
      },
      manifest,
      signal: new AbortController().signal,
    }),
  ).resolves.toStrictEqual({
    diagnostic: { failure_code: null, failure_stage: null },
    outcomes: [
      {
        trial_id: trial.trial_id,
        attempt: 1,
        grade_sha256: null,
        verdict: 'incomplete',
      },
    ],
  });
});

test.each([
  { ...native, agent_setup: { started_at: native.started_at, finished_at: native.finished_at } },
  { ...native, step_results: [] },
  { ...native, id: id(7) },
  { ...native, trial_name: 'different-trial__a1' },
  { ...native, finished_at: null },
  { ...native, finished_at: '2026-11-01T00:01:00Z' },
])('missing or mismatched evidence still holds recovery', async (result) => {
  const { files, recovery } = await collect(result);
  expect(recovery).toStrictEqual({
    status: 'incomplete',
    envelope: record.replace('trial.json', 'recovery.json'),
    missing: ['trace'],
  });
  expect(files.files.has(record.replace('trial.json', 'startup-failure.json'))).toBe(false);
});
