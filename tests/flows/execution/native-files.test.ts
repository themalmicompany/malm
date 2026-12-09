import { beforeEach, expect, test, vi } from 'vitest';
import { capturePrefix } from '../../../apps/api/src/evals/execution-workers/evidence/allocation.ts';
import {
  gradeId,
  id,
  run,
  trialId,
  signal,
  type Case,
  withAttempt,
} from './native-files.fixture.ts';

const grading = vi.hoisted(() => ({ verify: vi.fn<(input: unknown) => Promise<void>>() }));
vi.mock('../../../apps/api/src/evals/execution-workers/evidence/grading.ts', () => ({
  verifyRetainedGrading: grading.verify,
}));

beforeEach(() => {
  grading.verify.mockReset();
  grading.verify.mockResolvedValue();
});

const error = {
  code: 'EVAL_FIXTURE',
  stage: 'execution' as const,
  message: 'Failed.',
  hint: 'Retry.',
};
const refused = (code: string, message: string) => ({ status: 409, code, message });
const incomplete = (message: string) => refused('TRIAL_CHECKPOINT_INCOMPLETE', message);
const scopeInvalid = (message: string) => refused('TRIAL_CHECKPOINT_SCOPE_INVALID', message);
const outcome = (verdict: string, manifest: { files: { path: string; sha256: string }[] }) => ({
  trial_id: trialId,
  attempt: 1,
  grade_sha256:
    manifest.files.find((file) => file.path === `grades/${trialId}/${gradeId}.json`)?.sha256 ??
    null,
  verdict,
});

test('a completed graded attempt verifies and grades through retained grading', async () => {
  const { result, store, row, manifest } = run();
  await expect(result).resolves.toStrictEqual({
    outcomes: [outcome('passed', manifest)],
    diagnostic: { failure_code: null, failure_stage: null },
  });
  expect(grading.verify.mock.calls).toHaveLength(1);
  const [input] = grading.verify.mock.calls[0] ?? [];
  expect(input).toMatchObject({
    store,
    bucket: 'private',
    prefix: capturePrefix(row),
    org_id: row.org_id,
    manifest,
    trial: { trial_id: trialId },
    grade: { grade_id: gradeId },
    config: row.config_snapshot,
    signal,
    citationBudget: { remaining: 128 },
  });
});

const missingMetadata = incomplete('Required checkpoint metadata is missing or oversized.');
const executionDiffers = scopeInvalid('Execution record differs from its frozen inputs.');
const trialDiffers = scopeInvalid('Trial record differs from its assigned identity.');
const gradeDiffers = scopeInvalid('Grade differs from accepted grading requirements.');
test.each<[string, Case, object]>([
  [
    'a missing record',
    { tamper: (m) => (m.files = m.files.filter((f) => f.path !== 'execution.json')) },
    missingMetadata,
  ],
  [
    'an oversized record',
    {
      tamper: (m) =>
        (m.files = m.files.map((f) =>
          f.path === 'execution.json' ? { ...f, bytes: 1024 ** 2 + 1 } : f,
        )),
    },
    missingMetadata,
  ],
  ['another execution id', { edit: (w) => (w.execution.execution_id = id(7)) }, executionDiffers],
  ['another evaluation', { edit: (w) => (w.execution.evaluation_id = id(7)) }, executionDiffers],
  ['another config', { tamper: (m) => (m.config_sha256 = 'f'.repeat(64)) }, executionDiffers],
  [
    'another candidate',
    { tamper: (m) => (m.preparation_sha256 = 'f'.repeat(64)) },
    executionDiffers,
  ],
  ['a redaction claim without digests', { edit: (w) => (w.redaction = true) }, executionDiffers],
  [
    'a completed checkpoint of a failed run',
    { edit: (w) => (w.execution.status = 'failed') },
    executionDiffers,
  ],
  ['another trial execution', { edit: (w) => (w.trial.execution_id = id(7)) }, trialDiffers],
  [
    'another trial id',
    { edit: (w) => (w.trial.trial_id = 'scenario-0-coding-agent-0-repeat-2') },
    trialDiffers,
  ],
  ['another attempt', { edit: (w) => (w.trial.attempt = 2) }, trialDiffers],
  ['another status', { tamper: withAttempt({ status: 'failed' }) }, trialDiffers],
  ['another scenario', { edit: (w) => (w.trial.scenario_id = 'scenario-1') }, trialDiffers],
  ['another coding agent', { edit: (w) => (w.trial.coding_agent_index = 1) }, trialDiffers],
  ['another repetition', { edit: (w) => (w.trial.repetition = 2) }, trialDiffers],
  [
    'a completed trial without a grade',
    { edit: (w) => (w.grade = null) },
    incomplete('Completed trial requires retained grading.'),
  ],
  [
    'a grade outside its attempt',
    { edit: (w) => (w.gradePath = `grades/other/${gradeId}.json`) },
    scopeInvalid('Grade is outside its selected attempt.'),
  ],
  [
    'a grade of another execution',
    { edit: (w) => w.grade && (w.grade.execution_id = id(7)) },
    gradeDiffers,
  ],
  [
    'a grade of another trial',
    { edit: (w) => w.grade && (w.grade.trial_id = 'other') },
    gradeDiffers,
  ],
  [
    'a grade under another name',
    { edit: (w) => (w.gradePath = `grades/${trialId}/other.json`) },
    gradeDiffers,
  ],
  [
    'a grade of other requirements',
    { edit: (w) => w.grade && (w.grade.checks = { requirements: [], findings: [] }) },
    gradeDiffers,
  ],
  [
    'finding evidence outside the inventory',
    {
      edit: (w) =>
        w.grade?.checks.findings.forEach((finding) => {
          finding.evidence = [{ path: 'missing.json' }];
        }),
    },
    incomplete('Required grading evidence is missing from the retained inventory.'),
  ],
  [
    'review evidence outside the inventory',
    {
      edit: (w) =>
        void w.grade?.reviews.push({
          expectation_id: 'wrote',
          expectation: 'It wrote the result.',
          explanation: 'Pending.',
          supporting_interaction: null,
          evidence: [{ path: 'missing.json' }],
          grade: 'pending',
          attribution: 'independent_judge',
          judgment: null,
        }),
    },
    incomplete('Required grading evidence is missing from the retained inventory.'),
  ],
])('refuses %s', async (_name, edits, expected) => {
  await expect(run(edits).result).rejects.toMatchObject(expected);
});

test.each<[string, Case, object]>([
  [
    'a failed checkpoint',
    { edit: (w) => (w.status = 'failed') },
    { failure_code: null, failure_stage: null },
  ],
  [
    'a run failure',
    { edit: (w) => (w.execution.failure = error) },
    { failure_code: 'EVAL_FIXTURE', failure_stage: 'execution' },
  ],
  [
    'finalization errors',
    { edit: (w) => (w.execution.finalization_errors = [error]) },
    { failure_code: null, failure_stage: null },
  ],
  [
    'grading errors',
    { edit: (w) => (w.execution.grading_errors = ['review failed']) },
    { failure_code: null, failure_stage: null },
  ],
])('keeps the grade but no verdict after %s', async (_name, edits, diagnostic) => {
  const { result, manifest } = run(edits);
  await expect(result).resolves.toStrictEqual({
    outcomes: [outcome('incomplete', manifest)],
    diagnostic,
  });
  expect(grading.verify).toHaveBeenCalledOnce();
});
