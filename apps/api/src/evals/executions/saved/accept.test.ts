import { describe, expect, test } from 'vitest';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import {
  checkpointReferenceSchema,
  controllerExecutionActionSchema,
  controllerExecutionResultHeadSchema,
  createTaskEnforcement,
  evalConfigSchema,
  executionResourcesSchema,
  trialSelectionManifestSchema,
  workRequestSchema,
} from '@malm/eval-contracts';
import { storedExecutionSelectionSchema } from '../../database/tables/schemas.schema.ts';
import {
  admissionDecision,
  admissionInputInvalid,
  selectionShapeInvalid,
} from './accept.guards.ts';
import { rerunResources } from './accept.plan.ts';
import type { AdmissionDecisionRow } from './accept.types.ts';

const org = 'b4000000-0000-4000-8000-000000000001';
const evaluation = 'b4000000-0000-4000-8000-000000000003';
const execution = 'b4000000-0000-4000-8000-000000000004';
const request = 'b4000000-0000-4000-8000-000000000005';
const prior = 'b4000000-0000-4000-8000-000000000006';
const controller = 'b4000000-0000-4000-8000-000000000007';
const hash = 'a'.repeat(64);
const baseline = 'b'.repeat(64);
const otherHash = 'c'.repeat(64);
const checkpoint = checkpointReferenceSchema.parse({
  key: `orgs/${org}/evaluations/${evaluation}/executions/${execution}/checkpoints/${baseline}/manifest.json`,
  bytes: 10,
  sha256: baseline,
});
const scope = {
  org_id: org,
  evaluation_id: evaluation,
  execution_id: execution,
  request_id: request,
  controller_id: controller,
  action_revision: 1,
};
const requestAt = '2026-12-04T00:00:00.000Z';
const manifestDefinition = {
  protocol: 'trial_selection_v1' as const,
  config_sha256: 'd'.repeat(64),
  matrix_size: 1,
  count: 1,
};
const storedSelection = storedExecutionSelectionSchema.parse({
  manifest: trialSelectionManifestSchema.parse({
    ...manifestDefinition,
    sha256: canonicalJson(toJsonValue(manifestDefinition)).hash,
  }),
  trials: [
    {
      trial_id: 'scenario-0-coding-agent-0-repeat-1',
      scenario_id: 'scenario-0',
      coding_agent_index: 0,
      repetition: 1,
      attempt: 1,
    },
  ],
});
const resources = executionResourcesSchema.parse({
  concurrency: 1,
  cpu_millis: 500,
  memory_mib: 768,
  disk_mib: 256,
  pids: 192,
  timeout_seconds: 0,
  model_calls: 0,
  model_tokens: 0,
});
const executeRequest = workRequestSchema.parse({
  request_id: request,
  request_hash: hash,
  action: 'execute',
  action_revision: 1,
  state: 'queued',
  requested_by: { kind: 'api-key' as const, id: 'key' },
  requested_at: requestAt,
});
const reportAction = controllerExecutionActionSchema.parse({
  protocol: 'controller_execution_action_v1',
  scope,
  phase: 'report',
  state: 'finished',
  artifact_sha256: 'f'.repeat(64),
  resources,
  lease_expires_at: requestAt,
  report: {
    before_ordinal: 0,
    head: null,
    final_checkpoint: checkpoint,
    entries: 1,
    bytes: 1,
    operations: 1,
    inflight: null,
  },
});
const resultHead = controllerExecutionResultHeadSchema.parse({
  ...scope,
  protocol: 'controller_execution_results_v1',
  manifest_sha256: baseline,
  checkpoint,
  status: 'completed',
});
const prepared = { prepared: true };
const preparedImage = { image: true };

const row = (overrides: Partial<AdmissionDecisionRow> = {}): AdmissionDecisionRow => ({
  status: 'completed',
  selection: storedSelection,
  is_materialized: true,
  request: executeRequest,
  organization_live: true,
  action: reportAction,
  preparation: null,
  prepared_image: null,
  checkpoint,
  result_head: resultHead,
  output_reserved: false,
  live_attempt: false,
  saved_actions_held: false,
  automatic_actions: false,
  ...overrides,
});

const savedInput = (overrides: Partial<Parameters<typeof admissionDecision>[0]> = {}) => ({
  action: 'grade' as const,
  request_id: prior,
  request_hash: otherHash,
  action_revision: 1,
  baseline_sha256: baseline,
  row: row(),
  prior_request: null,
  ...overrides,
});

const gradeRequest = (requestId: string, action: 'grade' | 'render' | 'rerun') =>
  workRequestSchema.parse({
    request_id: requestId,
    request_hash: otherHash,
    action,
    action_revision: 2,
    state: 'queued',
    requested_by: { kind: 'api-key' as const, id: 'key' },
    requested_at: requestAt,
    baseline: { manifest_sha256: baseline, checkpoint },
    ...(action === 'rerun'
      ? {
          rerun_trials: [
            {
              trial_id: 'scenario-0-coding-agent-0-repeat-1',
              scenario_id: 'scenario-0',
              coding_agent_index: 0,
              repetition: 1,
              attempt: 2,
            },
          ],
        }
      : {
          grading_revisions:
            action === 'render'
              ? []
              : [
                  {
                    trial_id: 'scenario-0-coding-agent-0-repeat-1',
                    attempt: 1,
                    grade_id: 'b4000000-0000-4000-8000-000000000008',
                    created_at: requestAt,
                  },
                ],
        }),
  });

const refusalOf = (error: ApiError | null) =>
  error === null ? null : { code: error.code, status: error.status };
const failure = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    if (error instanceof ApiError) {
      return { code: error.code, status: error.status };
    }
    throw error;
  }
  throw new Error('Expected the guard to refuse.');
};

describe('admission input', () => {
  const codes = {
    input: 'EXECUTION_ACTION_INPUT_INVALID',
    selection: 'EXECUTION_ACTION_SELECTION_INVALID',
    conflict: 'EXECUTION_REQUEST_CONFLICT',
    stale: 'EXECUTION_BASELINE_STALE',
    held: 'EXECUTION_ACTION_HELD',
    denied: 'EXECUTION_ORG_DENIED',
    missing: 'EXECUTION_NOT_FOUND',
  } as const;
  const valid = {
    request_id: request,
    request_hash: hash,
    baseline_sha256: baseline,
    action_revision: 1,
    requested_by: { kind: 'api-key' as const, id: 'key' },
  };
  const invalid = { code: 'EXECUTION_ACTION_INPUT_INVALID', status: 409 };

  test('accepts a well-formed request', () => {
    expect(admissionInputInvalid(valid, codes)).toBeNull();
  });

  test('refuses a request id that is not a uuid', () => {
    expect(refusalOf(admissionInputInvalid({ ...valid, request_id: 'nope' }, codes))).toStrictEqual(
      invalid,
    );
  });

  test('refuses a hash of the wrong shape', () => {
    expect(
      refusalOf(admissionInputInvalid({ ...valid, request_hash: 'abc' }, codes)),
    ).toStrictEqual(invalid);
  });

  test('refuses a revision outside the stored range', () => {
    expect(refusalOf(admissionInputInvalid({ ...valid, action_revision: 0 }, codes))).toStrictEqual(
      invalid,
    );
  });

  test('refuses an empty api key id', () => {
    expect(
      refusalOf(
        admissionInputInvalid(
          { ...valid, requested_by: { kind: 'api-key' as const, id: '' } },
          codes,
        ),
      ),
    ).toStrictEqual(invalid);
  });
});

describe('selection shape', () => {
  const trial = { trial_id: 'scenario-0-coding-agent-0-repeat-1', attempt: 1 };

  test('accepts one distinct trial per entry', () => {
    expect(selectionShapeInvalid('rerun', [trial])).toBeNull();
  });

  test('refuses an empty grade selection', () => {
    expect(refusalOf(selectionShapeInvalid('grade', []))).toStrictEqual({
      code: 'EXECUTION_ACTION_SELECTION_INVALID',
      status: 409,
    });
  });

  test('refuses a render selection with trials', () => {
    expect(refusalOf(selectionShapeInvalid('render', [trial]))).toStrictEqual({
      code: 'EXECUTION_ACTION_SELECTION_INVALID',
      status: 409,
    });
  });

  test('refuses an entry with an extra field', () => {
    expect(refusalOf(selectionShapeInvalid('grade', [{ ...trial, extra: true }]))).toStrictEqual({
      code: 'EXECUTION_ACTION_SELECTION_INVALID',
      status: 409,
    });
  });

  test('refuses a trial id longer than 120 characters', () => {
    expect(
      refusalOf(selectionShapeInvalid('grade', [{ trial_id: 't'.repeat(121), attempt: 1 }])),
    ).toStrictEqual({ code: 'EXECUTION_ACTION_SELECTION_INVALID', status: 409 });
  });

  test('refuses a repeated trial', () => {
    expect(refusalOf(selectionShapeInvalid('grade', [trial, trial]))).toStrictEqual({
      code: 'EXECUTION_ACTION_SELECTION_INVALID',
      status: 409,
    });
  });

  test('refuses an attempt number below one', () => {
    expect(
      refusalOf(selectionShapeInvalid('grade', [{ trial_id: trial.trial_id, attempt: 0 }])),
    ).toStrictEqual({ code: 'EXECUTION_ACTION_SELECTION_INVALID', status: 409 });
  });
});

describe('saved admission guards', () => {
  test('accepts a finished report with a released baseline', () => {
    expect(admissionDecision(savedInput())).toStrictEqual('accepted');
  });

  test('replays the current request with the same action and hash', () => {
    const current = workRequestSchema.parse({
      ...gradeRequest(request, 'grade'),
      request_hash: hash,
    });
    expect(
      admissionDecision(
        savedInput({ request_id: request, request_hash: hash, row: row({ request: current }) }),
      ),
    ).toStrictEqual('current');
  });

  test('refuses the current request id with different work', () => {
    const current = workRequestSchema.parse({
      ...gradeRequest(request, 'grade'),
      request_hash: hash,
    });
    expect(
      failure(() =>
        admissionDecision(
          savedInput({
            request_id: request,
            request_hash: otherHash,
            row: row({ request: current }),
          }),
        ),
      ),
    ).toStrictEqual({ code: 'EXECUTION_REQUEST_CONFLICT', status: 409 });
  });

  test('returns a retired request with the same action and hash', () => {
    expect(
      admissionDecision(savedInput({ prior_request: gradeRequest(prior, 'grade') })),
    ).toStrictEqual('retired');
  });

  test('refuses a retired request id reused for different work', () => {
    expect(
      failure(() =>
        admissionDecision(savedInput({ prior_request: gradeRequest(prior, 'render') })),
      ),
    ).toStrictEqual({ code: 'EXECUTION_REQUEST_CONFLICT', status: 409 });
  });

  test('refuses an inactive organization', () => {
    expect(
      failure(() => admissionDecision(savedInput({ row: row({ organization_live: false }) }))),
    ).toStrictEqual({ code: 'EXECUTION_ORG_DENIED', status: 404 });
  });

  test('refuses a different acknowledged parent', () => {
    expect(
      failure(() => admissionDecision(savedInput({ baseline_sha256: 'd'.repeat(64) }))),
    ).toStrictEqual({ code: 'EXECUTION_BASELINE_STALE', status: 409 });
  });

  test('refuses a mismatched action revision', () => {
    expect(failure(() => admissionDecision(savedInput({ action_revision: 2 })))).toStrictEqual({
      code: 'EXECUTION_BASELINE_STALE',
      status: 409,
    });
  });

  test('refuses a checkpoint that is not the report final checkpoint', () => {
    const head = controllerExecutionResultHeadSchema.parse({
      ...scope,
      protocol: 'controller_execution_results_v1',
      manifest_sha256: baseline,
      checkpoint: { ...checkpoint, sha256: '9'.repeat(64) },
      status: 'completed',
    });
    expect(
      failure(() => admissionDecision(savedInput({ row: row({ result_head: head }) }))),
    ).toStrictEqual({ code: 'EXECUTION_BASELINE_STALE', status: 409 });
  });

  test('refuses a report action that is not finished', () => {
    expect(
      failure(() =>
        admissionDecision(
          savedInput({ row: row({ action: { ...reportAction, state: 'requested' } }) }),
        ),
      ),
    ).toStrictEqual({ code: 'EXECUTION_BASELINE_STALE', status: 409 });
  });

  test('refuses work while the execution is queued', () => {
    expect(
      failure(() => admissionDecision(savedInput({ row: row({ status: 'queued' }) }))),
    ).toStrictEqual({ code: 'EXECUTION_ACTION_HELD', status: 409 });
  });

  test('refuses work before materialization', () => {
    expect(
      failure(() => admissionDecision(savedInput({ row: row({ is_materialized: false }) }))),
    ).toStrictEqual({ code: 'EXECUTION_ACTION_HELD', status: 409 });
  });

  test('refuses work with an unmaterialized selection manifest', () => {
    const selection = storedExecutionSelectionSchema.parse({
      manifest: null,
      trials: storedSelection.trials,
    });
    expect(failure(() => admissionDecision(savedInput({ row: row({ selection }) })))).toStrictEqual(
      { code: 'EXECUTION_ACTION_HELD', status: 409 },
    );
  });

  test('refuses work while the output budget is reserved', () => {
    expect(
      failure(() => admissionDecision(savedInput({ row: row({ output_reserved: true }) }))),
    ).toStrictEqual({ code: 'EXECUTION_ACTION_HELD', status: 409 });
  });

  test('refuses work while a live attempt is retained', () => {
    expect(
      failure(() => admissionDecision(savedInput({ row: row({ live_attempt: true }) }))),
    ).toStrictEqual({ code: 'EXECUTION_ACTION_HELD', status: 409 });
  });

  test('refuses work while a queued or automatic saved action is open', () => {
    expect(
      failure(() => admissionDecision(savedInput({ row: row({ saved_actions_held: true }) }))),
    ).toStrictEqual({ code: 'EXECUTION_ACTION_HELD', status: 409 });
  });
});

describe('rerun admission guards', () => {
  const rerunInput = (overrides: Partial<Parameters<typeof admissionDecision>[0]> = {}) => ({
    ...savedInput({ action: 'rerun' }),
    ...overrides,
  });

  test('accepts a terminal execution with prepared evidence', () => {
    expect(
      admissionDecision(
        rerunInput({ row: row({ preparation: prepared, prepared_image: preparedImage }) }),
      ),
    ).toStrictEqual('accepted');
  });

  test('refuses a running execution', () => {
    expect(
      failure(() =>
        admissionDecision(
          rerunInput({
            row: row({ status: 'running', preparation: prepared, prepared_image: preparedImage }),
          }),
        ),
      ),
    ).toStrictEqual({ code: 'EXECUTION_RERUN_ACTION_HELD', status: 409 });
  });

  test('refuses a rerun without prepared evidence', () => {
    expect(
      failure(() => admissionDecision(rerunInput({ row: row({ preparation: null }) }))),
    ).toStrictEqual({ code: 'EXECUTION_RERUN_ACTION_HELD', status: 409 });
  });

  test('refuses a rerun while an attempt is retained', () => {
    expect(
      failure(() =>
        admissionDecision(
          rerunInput({
            row: row({ live_attempt: true, preparation: prepared, prepared_image: preparedImage }),
          }),
        ),
      ),
    ).toStrictEqual({ code: 'EXECUTION_RERUN_ACTION_HELD', status: 409 });
  });

  test('accepts a rerun while a saved action is queued, as the retired rerun guard did', () => {
    expect(
      admissionDecision(
        rerunInput({
          row: row({
            saved_actions_held: true,
            preparation: prepared,
            prepared_image: preparedImage,
          }),
        }),
      ),
    ).toStrictEqual('accepted');
  });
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
    const resources = rerunResources(rerunConfig, 2);
    expect(resources.concurrency).toBe(2);
    expect(() => createTaskEnforcement({ ...resources, concurrency: 1 })).not.toThrow();
  });
});
