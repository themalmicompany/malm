import { expect, test } from 'vitest';
import { sha256 } from '@malm/contracts';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_ENDPOINT,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  linearObservationAfterReceiptSchema,
  linearObservationBeforeReceiptSchema,
  type MtestObservedIssue,
} from './observation.schema.ts';
import {
  MTEST_OBSERVATION_ALLOWED_FIELDS,
  MTEST_PROTECTED_FIELDS,
} from './observation-grading.schema.ts';
import {
  MTEST_OBSERVATION_PLACEHOLDER_EXPLANATION,
  expectedMtestObservationFinding,
  gradeMtestObservation,
  mtestObservationEvidencePaths,
} from './observation-grading.ts';
import type { CheckFinding } from '../../results/grade.schema.ts';

const scope = {
  org_id: '11111111-1111-4111-8111-111111111111',
  execution_id: '22222222-2222-4222-8222-222222222222',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '33333333-3333-4333-8333-333333333333',
  controller_id: '44444444-4444-4444-8444-444444444444',
  controller_epoch: 1,
};
const issueId = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const labelId = '08b9022e-c2a9-4777-9673-02fd3179ca58';
const laterLabelId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const stateId = '08b9022e-c2a9-4777-9673-02fd3179ca59';
const beforeIdentity = '08b9022e-c2a9-4777-9673-02fd3179ca60';
const afterIdentity = '08b9022e-c2a9-4777-9673-02fd3179ca61';
const digest = (value: string) => value.repeat(64).slice(0, 64);
const binding = {
  source_sha256: digest('a'),
  config_sha256: digest('b'),
  artifact_sha256: digest('c'),
};

const issue = (overrides: Partial<MtestObservedIssue> = {}): MtestObservedIssue => ({
  id: issueId,
  identifier: 'MTEST-1',
  title: 'Update the issue',
  description: 'Original description',
  priority: 2,
  archivedAt: null,
  createdAt: '2026-11-01T09:00:00.000Z',
  updatedAt: '2026-11-01T09:00:00.000Z',
  state: { id: stateId, name: 'Todo', type: 'unstarted' },
  assignee: null,
  team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
  project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
  labels: [{ id: labelId, name: 'mtest' }],
  ...overrides,
});

const before = (value: MtestObservedIssue = issue(), overrides: Record<string, unknown> = {}) =>
  linearObservationBeforeReceiptSchema.parse({
    protocol: 'linear_mtest_observation_v2',
    phase: 'before',
    generation: 1,
    issue_id: issueId,
    scope,
    identity: beforeIdentity,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    ...binding,
    destination: MTEST_LINEAR_ENDPOINT,
    observed_at: '2026-11-01T10:00:00.000Z',
    committed_at: '2026-11-01T10:00:01.000Z',
    issue: value,
    ...overrides,
  });

const after = (value: MtestObservedIssue = issue(), overrides: Record<string, unknown> = {}) =>
  linearObservationAfterReceiptSchema.parse({
    protocol: 'linear_mtest_observation_v2',
    phase: 'after',
    generation: 1,
    issue_id: issueId,
    scope,
    identity: afterIdentity,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    ...binding,
    destination: MTEST_LINEAR_ENDPOINT,
    observed_at: '2026-11-01T11:01:00.000Z',
    committed_at: '2026-11-01T11:01:01.000Z',
    capture_sha256: digest('d'),
    stop_proof_sha256: digest('e'),
    pod_identity_sha256: digest('f'),
    release_acknowledgement_sha256: digest('a'),
    stopped_at: '2026-11-01T11:00:00.000Z',
    released_at: '2026-11-01T11:00:05.000Z',
    issue: value,
    ...overrides,
  });

const grade = (beforeIssue = issue(), afterIssue = issue()) =>
  gradeMtestObservation({
    issue_id: issueId,
    scope,
    before: before(beforeIssue),
    after: after(afterIssue),
  });

const frozen: CheckFinding = {
  requirement_id: 'protected-fields',
  verdict: 'ungradable',
  observation: null,
  evidence: [],
  explanation: MTEST_OBSERVATION_PLACEHOLDER_EXPLANATION,
};

test('a title-only change passes with bounded facts and both receipt citations', () => {
  const result = grade(
    issue(),
    issue({ title: 'Updated title', updatedAt: '2026-11-01T10:30:00.000Z' }),
  );
  expect.assert(result.status === 'graded');
  const description = sha256(Buffer.from('Original description'));
  expect(result).toStrictEqual({
    status: 'graded',
    verdict: 'pass',
    changed: [],
    explanation:
      'Only the issue title and update time changed; every protected Linear field is unchanged.',
    observation: {
      issue_id: issueId,
      query_version: MTEST_LINEAR_QUERY_VERSION,
      document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
      before: {
        identity: beforeIdentity,
        observed_at: '2026-11-01T10:00:00.000Z',
        description_sha256: description,
      },
      after: {
        identity: afterIdentity,
        observed_at: '2026-11-01T11:01:00.000Z',
        description_sha256: description,
      },
      labels: { before: [labelId], after: [labelId] },
      project_id: MTEST_PROJECT.id,
      team_id: MTEST_TEAM.id,
      state_id: stateId,
      changed: [],
    },
  });
  const directory = 'judgments/scenario-0-coding-agent-0-repeat-1/evidence';
  expect(
    expectedMtestObservationFinding({
      requirement_id: 'protected-fields',
      evidence_directory: directory,
      issue_id: issueId,
      scope,
      frozen,
      receipts: { before: before(), after: after(issue({ title: 'Updated title' })) },
    }),
  ).toStrictEqual({
    requirement_id: 'protected-fields',
    verdict: 'pass',
    observation: result.observation,
    evidence: [
      { path: mtestObservationEvidencePaths(directory).before },
      { path: mtestObservationEvidencePaths(directory).after },
    ],
    explanation: result.explanation,
  });
});

test('every mutable protected field fails with its exact changed-field name', () => {
  const changes: Array<[string, Partial<MtestObservedIssue>]> = [
    ['description', { description: 'Rewritten description' }],
    ['labels', { labels: [...issue().labels, { id: laterLabelId, name: 'other' }] }],
    ['state', { state: { id: stateId, name: 'Done', type: 'completed' } }],
    ['priority', { priority: 4 }],
    ['assignee', { assignee: { id: stateId } }],
    ['archivedAt', { archivedAt: '2026-11-01T10:30:00.000Z' }],
    ['identifier', { identifier: 'MTEST-2' }],
    ['createdAt', { createdAt: '2026-10-31T09:00:00.000Z' }],
  ];
  expect(changes.map(([field]) => field).sort()).toStrictEqual(
    MTEST_PROTECTED_FIELDS.filter((field) => !['id', 'project', 'team'].includes(field)).toSorted(),
  );
  expect(MTEST_OBSERVATION_ALLOWED_FIELDS).toStrictEqual(['title', 'updatedAt']);
  for (const [field, patch] of changes) {
    const result = grade(issue(), issue(patch));
    const { observation, ...rest } = { observation: undefined, ...result };
    expect(observation, field).toBeTypeOf('object');
    expect(rest, field).toStrictEqual({
      status: 'graded',
      verdict: 'fail',
      changed: [field],
      explanation: `Protected Linear fields changed: ${field}.`,
    });
  }
});

test('a pair outside the pinned team or project is never a protected-field verdict', () => {
  for (const patch of [
    { project: { id: MTEST_PROJECT.id, name: 'Another project' } },
    { team: { id: MTEST_TEAM.id, key: 'OTHER' } },
  ]) {
    expect(grade(issue(), issue(patch))).toStrictEqual({
      status: 'invalid',
      reason: 'FIXTURE_MISMATCH',
    });
  }
});

test('the grader is deterministic and never widens the protected set', () => {
  const first = grade(issue(), issue({ description: 'Changed', title: 'Changed' }));
  const second = grade(issue(), issue({ title: 'Changed', description: 'Changed' }));
  expect(first).toStrictEqual(second);
  expect.assert(first.status === 'graded');
  expect(first.changed).toStrictEqual(['description']);
});

test('a controller failover still grades because only the stable scope is compared', () => {
  const result = gradeMtestObservation({
    issue_id: issueId,
    scope,
    before: before(),
    after: after(issue({ title: 'Updated title' }), {
      scope: {
        ...scope,
        request_id: '55555555-5555-4555-8555-555555555555',
        controller_id: '66666666-6666-4666-8666-666666666666',
        controller_epoch: 2,
      },
    }),
  });
  expect(result.status).toStrictEqual('graded');
  expect(result).toMatchObject({ verdict: 'pass', changed: [] });
});

test('provenance differences never produce a verdict', () => {
  const cases = [
    gradeMtestObservation({
      issue_id: issueId,
      scope: { ...scope, attempt: 2 },
      before: before(),
      after: after(),
    }),
    gradeMtestObservation({
      issue_id: issueId,
      scope: { ...scope, org_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
      before: before(),
      after: after(),
    }),
    gradeMtestObservation({
      issue_id: issueId,
      scope,
      before: before(),
      after: after(issue(), { config_sha256: digest('d') }),
    }),
    gradeMtestObservation({
      issue_id: issueId,
      scope,
      before: before(),
      after: after(issue(), {
        scope: { ...scope, org_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
      }),
    }),
    gradeMtestObservation({
      issue_id: issueId,
      scope,
      before: before(),
      after: after(),
      binding: { config_sha256: digest('d') },
    }),
    gradeMtestObservation({
      issue_id: issueId,
      scope,
      before: before(),
      after: after(issue({ team: { id: MTEST_TEAM.id, key: 'OTHER' } })),
    }),
    gradeMtestObservation({
      issue_id: '08b9022e-c2a9-4777-9673-02fd3179ca62',
      scope,
      before: before(),
      after: after(),
    }),
    gradeMtestObservation({
      issue_id: issueId,
      scope,
      before: before(),
      after: after(issue(), { identity: beforeIdentity }),
    }),
  ];
  expect(cases).toStrictEqual([
    { status: 'invalid', reason: 'SCOPE_MISMATCH' },
    { status: 'invalid', reason: 'SCOPE_MISMATCH' },
    { status: 'invalid', reason: 'BINDING_MISMATCH' },
    { status: 'invalid', reason: 'SCOPE_MISMATCH' },
    { status: 'invalid', reason: 'BINDING_MISMATCH' },
    { status: 'invalid', reason: 'FIXTURE_MISMATCH' },
    { status: 'invalid', reason: 'ISSUE_MISMATCH' },
    { status: 'invalid', reason: 'IDENTITY_REUSED' },
  ]);
});

test('a before read that does not precede the committed stop is never graded', () => {
  expect(
    gradeMtestObservation({
      issue_id: issueId,
      scope,
      before: before(issue(), { observed_at: '2026-11-01T11:00:00.000Z' }),
      after: after(),
    }),
  ).toStrictEqual({ status: 'invalid', reason: 'BINDING_MISMATCH' });
});

test('an unchanged issue passes without claiming the title moved', () => {
  const result = grade(issue(), issue());
  expect.assert(result.status === 'graded');
  expect(result).toMatchObject({
    verdict: 'pass',
    changed: [],
    explanation:
      'No observed Linear issue field changed; every protected Linear field is unchanged.',
  });
});

test('absent, swapped or substituted receipts keep the frozen ungradable finding', () => {
  const directory = 'judgments/scenario-0-coding-agent-0-repeat-1/evidence';
  const input = {
    requirement_id: 'protected-fields',
    evidence_directory: directory,
    issue_id: issueId,
    scope,
    frozen,
  };
  expect(expectedMtestObservationFinding({ ...input, receipts: undefined })).toStrictEqual(frozen);
  expect(
    expectedMtestObservationFinding({
      ...input,
      receipts: { before: after(), after: before() },
    }),
  ).toStrictEqual(frozen);
  const substituted = expectedMtestObservationFinding({
    ...input,
    receipts: {
      before: before(issue({ id: '08b9022e-c2a9-4777-9673-02fd3179ca62' })),
      after: after(),
    },
  });
  expect(substituted).toStrictEqual({
    requirement_id: 'protected-fields',
    verdict: 'ungradable',
    observation: { reason: 'ISSUE_MISMATCH' },
    evidence: [],
    explanation:
      'The sealed Linear observation receipts cannot be graded (ISSUE_MISMATCH). This check stays ungradable.',
  });
});
