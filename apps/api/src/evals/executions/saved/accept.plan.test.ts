import { describe, expect, test } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  checkpointReferenceSchema,
  createTaskEnforcement,
  evalConfigSchema,
  executionResourcesSchema,
  trialSelectionManifestSchema,
  workRequestSchema,
} from '@malm/eval-contracts';
import { storedExecutionSelectionSchema } from '../../database/tables/schemas.schema.ts';
import { planRerun } from './accept.plan.ts';
import { admissionWorkRowSchema } from './admission.schema.ts';

const org = 'b4000000-0000-4000-8000-000000000001';
const evaluation = 'b4000000-0000-4000-8000-000000000003';
const execution = 'b4000000-0000-4000-8000-000000000004';
const request = 'b4000000-0000-4000-8000-000000000005';
const prior = 'b4000000-0000-4000-8000-000000000006';
const hash = 'a'.repeat(64);
const baseline = 'b'.repeat(64);
const requestAt = '2026-12-04T00:00:00.000Z';
const actor = { kind: 'api-key' as const, id: 'key' };
const checkpoint = checkpointReferenceSchema.parse({
  key: `orgs/${org}/evaluations/${evaluation}/executions/${execution}/checkpoints/${baseline}/manifest.json`,
  bytes: 10,
  sha256: baseline,
});
const trial = {
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  scenario_id: 'scenario-0',
  coding_agent_index: 0,
  repetition: 1,
  attempt: 1,
};
const manifestDefinition = {
  protocol: 'trial_selection_v1' as const,
  config_sha256: 'd'.repeat(64),
  matrix_size: 1,
  count: 1,
};
// The saved-action profile a grade, review or render request leaves on the execution.
const savedProfile = executionResourcesSchema.parse({
  concurrency: 1,
  cpu_millis: 500,
  memory_mib: 768,
  disk_mib: 256,
  pids: 192,
  timeout_seconds: 0,
  model_calls: 0,
  model_tokens: 0,
});

const rerunConfig = evalConfigSchema.parse({
  name: 'Fixture evaluation',
  evaluation_id: 'rerun-resources',
  company: {
    id: 'malm',
    name: 'Malm',
    logo_url: 'https://example.com/logo.svg',
    product: { id: 'fixture', name: 'Fixture' },
  },
  source: { kind: 'npm', package: 'fixture-cli', version: '1.2.3' },
  interface: { kind: 'cli', command: 'fixture' },
  env: { FIXTURE_KEY: { kind: 'env', from_env: 'FIXTURE_KEY' } },
  agents: [
    {
      kind: 'claude',
      model: 'claude-sonnet-5-5',
      auth: { kind: 'api-key', key_env: 'FIXTURE_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 4 },
  scenarios: [
    {
      id: 'scenario-0',
      prompt: 'Do the fixture task.',
      requirements: [
        {
          id: 'output',
          kind: 'cli',
          match: { any_of: [{ prefix: ['fixture', '--help'] }] },
          expect: { exit_code: 0 },
        },
      ],
    },
  ],
});

describe('rerun resources', () => {
  test('a rerun after a saved action keeps the full task profile', () => {
    const lockedTrial = {
      trial_id: trial.trial_id,
      attempt: 1,
      scenario_index: 0,
      agent_index: 0,
      repetition: 1,
    };
    const plan = planRerun({
      action: 'rerun',
      scope: { org, evaluation, execution },
      body: {
        request_id: request,
        expected_revision: 1,
        baseline_sha256: baseline,
        trials: [{ trial_id: lockedTrial.trial_id, attempt: 1 }],
      },
      hash,
      actor,
      traceparent: undefined,
      requestedAt: requestAt,
      baseline: { manifest_sha256: baseline, checkpoint },
      row: admissionWorkRowSchema.parse({
        org_id: org,
        evaluation_id: evaluation,
        execution_id: execution,
        status: 'completed',
        config: rerunConfig,
        selection: storedExecutionSelectionSchema.parse({
          manifest: trialSelectionManifestSchema.parse({
            ...manifestDefinition,
            sha256: canonicalJson(toJsonValue(manifestDefinition)).hash,
          }),
          trials: [trial],
        }),
        is_materialized: true,
        current_request_id: prior,
        request: workRequestSchema.parse({
          request_id: prior,
          request_hash: hash,
          action: 'execute',
          action_revision: 1,
          state: 'queued',
          requested_by: actor,
          requested_at: requestAt,
        }),
        resources: savedProfile,
        organization_live: true,
        action: null,
        preparation: null,
        prepared_image: null,
        checkpoint,
        result_head: null,
        output_reserved: false,
        live_attempt: false,
        saved_actions_held: false,
        automatic_actions: false,
      }),
      locked: [lockedTrial],
    });
    expect(plan.resources).toStrictEqual(
      executionResourcesSchema.parse({
        concurrency: 1,
        cpu_millis: 1000,
        memory_mib: 1792,
        disk_mib: 1024,
        pids: 256,
        timeout_seconds: 0,
        model_calls: 0,
        model_tokens: 0,
      }),
    );
    expect(() => createTaskEnforcement(plan.resources)).not.toThrow();
  });
});
