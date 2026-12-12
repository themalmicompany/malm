import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { analysisPreviewQuerySchema, analysisRequestSchema } from '@malm/eval-contracts';
import { analysisReadyRowSchema } from './analysis.schema.ts';
import { readyAnalysisSelection } from './ready.ts';
import { analysisReviewer } from './admission.ts';

test('analysis preview accepts HTTP query strings and retains the request reviewer bounds', () => {
  expect(analysisPreviewQuerySchema.parse({ reviewer_index: '0' })).toStrictEqual({
    source: 'finalized',
    reviewer_index: 0,
    include_inventory: false,
  });
  expect(analysisPreviewQuerySchema.parse({})).toStrictEqual({
    source: 'finalized',
    reviewer_index: 0,
    include_inventory: false,
  });
  expect(
    analysisPreviewQuerySchema.parse({ reviewer_index: '0', include_inventory: 'true' }),
  ).toStrictEqual({ source: 'finalized', reviewer_index: 0, include_inventory: true });
  expect(analysisPreviewQuerySchema.parse({ include_inventory: '1' })).toStrictEqual({
    source: 'finalized',
    reviewer_index: 0,
    include_inventory: true,
  });
  expect(analysisPreviewQuerySchema.parse({ source: 'ready' })).toStrictEqual({
    source: 'ready',
    reviewer_index: 0,
    include_inventory: false,
  });
  for (const reviewer_index of ['-1', '8', 'invalid', '0.5']) {
    expect(analysisPreviewQuerySchema.safeParse({ reviewer_index }).success).toBe(false);
  }
  expect(analysisPreviewQuerySchema.safeParse({ source: 'partial' }).success).toBe(false);
  expect(analysisPreviewQuerySchema.parse({ include_inventory: 'false' })).toStrictEqual({
    source: 'finalized',
    reviewer_index: 0,
    include_inventory: false,
  });
});

test('analysis submission keeps its exact body and the ready selection digest covers selected trials', () => {
  const request = {
    request_id: randomUUID(),
    baseline_sha256: 'a'.repeat(64),
    settings_sha256: 'b'.repeat(64),
    reviewer_index: 0,
    replaces_existing: false,
  };
  expect(analysisRequestSchema.parse(request)).toStrictEqual(request);
  // The source kind is never a request field; the baseline digest selects the source.
  expect(analysisRequestSchema.safeParse({ ...request, source: 'ready' }).success).toBe(false);
  expect(analysisRequestSchema.safeParse({ ...request, baseline_sha256: undefined }).success).toBe(
    false,
  );

  const empty = readyAnalysisSelection(2, [
    {
      trial_id: 'slot-0',
      attempt: 1,
      has_attempt: false,
      active: false,
      current: false,
      sanitized: false,
      released: false,
      checkpoint: null,
      grading_checkpoint_sha256: null,
      status: null,
      task_may_have_started: false,
      ordinal: null,
      outcome: null,
      grading_revision: null,
    },
  ]);
  expect(empty).toStrictEqual({
    source: 'ready',
    selected: 0,
    total: 2,
    sha256: canonicalJson(toJsonValue([])).hash,
    trials: [],
    unavailable: [{ trial_id: 'slot-0', reason: 'no_attempt' }],
  });
});

test('the ready preview row keeps stored grade fields opaque for older rows', () => {
  const row = {
    trial_id: 'slot-0',
    attempt: 1,
    has_attempt: true,
    active: false,
    current: true,
    sanitized: true,
    released: true,
    checkpoint: { key: 'fixture/native', bytes: 128, sha256: 'a'.repeat(64) },
    grading_checkpoint_sha256: 'b'.repeat(64),
    status: 'completed',
    task_may_have_started: true,
    ordinal: 0,
    outcome: null,
    // An older saved head with string numbers and no evaluation, controller or grade scope.
    grading_revision: { protocol: 'controller_saved_trial_head_v1', attempt: '1' },
  };
  expect(analysisReadyRowSchema.parse(row)).toStrictEqual(row);
});

const reviewer = {
  kind: 'claude' as const,
  model: 'claude-sonnet-5-5',
  auth: { kind: 'api-key' as const, key_env: 'ANTHROPIC_API_KEY' },
};

test('the chosen analyst is its own agent, whatever plan it ran on', () => {
  expect(analysisReviewer({ config: { agents: [reviewer] }, reviewerIndex: 0 })).toStrictEqual(
    reviewer,
  );
  const codex = {
    kind: 'codex' as const,
    model: 'gpt-5.5',
    auth: { kind: 'api-key' as const, key_env: 'OPENAI_API_KEY' },
  };
  expect(analysisReviewer({ config: { agents: [codex] }, reviewerIndex: 0 })).toStrictEqual(codex);
});

test('an unknown reviewer index is refused', () => {
  expect(() => analysisReviewer({ config: { agents: [reviewer] }, reviewerIndex: 1 })).toThrow(
    expect.objectContaining({ code: 'ANALYSIS_REVIEWER_INVALID', status: 400 }),
  );
});
