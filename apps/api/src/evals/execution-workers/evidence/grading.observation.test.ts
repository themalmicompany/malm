import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  gradeMtestObservation,
  linearObservationAfterReceiptSchema,
  linearObservationBeforeReceiptSchema,
  mtestEvalConfigSchema,
  mtestObservationFinding,
  type CheckFinding,
} from '@malm/eval-contracts';
import { directory, execution, first, org, trialId, verify, type Case } from './grading.fixture.ts';

// verify() binds the checkpoint to config_sha256 c… and input_sha256 d….
const configSha = 'c'.repeat(64);
const sourceSha = 'd'.repeat(64);
const issue = randomUUID();
const requirement = { id: 'protected-fields', kind: 'linear-observation' } as const;
const placeholder: CheckFinding = {
  requirement_id: requirement.id,
  verdict: 'ungradable',
  observation: null,
  explanation: 'Graded after release.',
  evidence: [],
};
const provenance = {
  protocol: 'linear_mtest_observation_v2',
  generation: 1,
  scope: {
    org_id: org,
    execution_id: execution,
    trial_id: trialId,
    attempt: 1,
    request_id: randomUUID(),
    controller_id: randomUUID(),
    controller_epoch: 1,
  },
  issue_id: issue,
  query_version: MTEST_LINEAR_QUERY_VERSION,
  document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
  source_sha256: sourceSha,
  config_sha256: configSha,
  artifact_sha256: 'a'.repeat(64),
  destination: 'https://api.linear.app/graphql',
  issue: {
    id: issue,
    identifier: 'MTEST-1',
    title: 'Synthetic MTEST-1',
    description: 'Synthetic guarded MTEST verification issue.',
    priority: 2,
    archivedAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    state: null,
    assignee: null,
    team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
    project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
    labels: [],
  },
};
const before = linearObservationBeforeReceiptSchema.parse({
  ...provenance,
  phase: 'before',
  identity: randomUUID(),
  observed_at: '2026-11-25T00:00:00.000Z',
  committed_at: '2026-11-25T00:00:01.000Z',
});
const after = linearObservationAfterReceiptSchema.parse({
  ...provenance,
  phase: 'after',
  identity: randomUUID(),
  observed_at: '2026-11-25T00:02:00.000Z',
  committed_at: '2026-11-25T00:02:01.000Z',
  capture_sha256: 'e'.repeat(64),
  stop_proof_sha256: 'f'.repeat(64),
  pod_identity_sha256: 'f'.repeat(64),
  release_acknowledgement_sha256: 'e'.repeat(64),
  stopped_at: '2026-11-25T00:01:00.000Z',
  released_at: '2026-11-25T00:03:00.000Z',
});
const receipts = { before: JSON.stringify(before), after: JSON.stringify(after) };
const bound = JSON.stringify({ config_sha256: configSha, source_sha256: sourceSha });
const unbound = JSON.stringify({ config_sha256: 'e'.repeat(64), source_sha256: sourceSha });
/** The finding the saved grading revision records for these receipts. */
const graded = (evidenceDirectory: string) =>
  mtestObservationFinding({
    requirement_id: requirement.id,
    evidence_directory: evidenceDirectory,
    grade: gradeMtestObservation({
      issue_id: issue,
      scope: { org_id: org, execution_id: execution, trial_id: trialId, attempt: 1 },
      before,
      after,
      binding: { source_sha256: sourceSha, config_sha256: configSha },
    }),
  });

/** An MTEST scenario that observes one issue; its frozen finding is the pre-release placeholder. */
const observe = (
  staged: Record<string, string>,
  options: { finding?: CheckFinding; extraSources?: string[] } = {},
): Case => ({
  edit: (w) => {
    const scenario = first(w.config.scenarios);
    w.config = mtestEvalConfigSchema.parse({
      ...w.config,
      scenarios: [
        {
          ...scenario,
          requirements: [...(scenario.requirements ?? []), requirement],
          observation: {
            kind: 'linear_mtest_update',
            read_connection: {
              kind: 'connection',
              name: 'mtest-linear-read',
              field: 'read_token',
              id: randomUUID(),
              revision: 1,
            },
            allocations: [{ agent_index: 0, repetition: 1, issue_id: issue }],
          },
        },
      ],
    });
    w.frozen.checks.requirements = first(w.config.scenarios).requirements ?? [];
    w.frozen.checks.findings.push(placeholder);
    w.receipts = staged;
    w.extraSources = options.extraSources ?? [];
  },
  tamper: ({ grade }) => {
    grade.checks.findings[grade.checks.findings.length - 1] = options.finding ?? placeholder;
  },
});

test('both receipts grade the observation, so only the recomputed finding verifies', async () => {
  expect(graded(directory).verdict).toBe('pass');
  await expect(verify(observe(receipts, { finding: graded(directory) }))).resolves.toBeUndefined();
  await expect(verify(observe(receipts))).rejects.toMatchObject({
    code: 'TRIAL_CHECKPOINT_GRADE_INVALID',
  });
});

test.each<[string, Case]>([
  ['no receipts', observe({})],
  ['only a before receipt', observe({ before: receipts.before })],
  ['only an after receipt', observe({ after: receipts.after })],
  ['a receipt that is not JSON', observe({ before: 'not json', after: unbound })],
  [
    'receipts shadowed by a task source',
    observe({ after: unbound }, { extraSources: ['controller-observation/before.json'] }),
  ],
  ['bound receipts that are not Linear receipts', observe({ before: bound, after: bound })],
])('an observation finding with %s keeps its frozen placeholder', async (_name, input) => {
  await expect(verify(input)).resolves.toBeUndefined();
});

test.each<[string, Case]>([
  ['a before receipt bound to another config', observe({ before: unbound, after: bound })],
  ['an after receipt bound to another config', observe({ before: bound, after: unbound })],
  [
    'a recomputed finding citing another snapshot',
    observe(receipts, { finding: graded(`judgments/${trialId}/${randomUUID()}/evidence`) }),
  ],
  [
    'a rewritten placeholder',
    observe({}, { finding: { ...placeholder, explanation: 'Changed.' } }),
  ],
])('an observation finding with %s is invalid', async (_name, input) => {
  await expect(verify(input)).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_GRADE_INVALID' });
});
