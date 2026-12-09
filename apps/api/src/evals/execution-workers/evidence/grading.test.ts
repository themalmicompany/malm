import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  basis,
  checksPath,
  cite,
  directory,
  first,
  harbor,
  review,
  reviewId,
  sourcePath,
  trialId,
  verify,
  type Case,
} from './grading.fixture.ts';

test('retained grading that matches its frozen evidence verifies', async () => {
  await expect(verify({})).resolves.toBeUndefined();
});

test('a grade without frozen checks verifies only when every finding is an error', async () => {
  const unchecked = (failed: boolean): Case => ({
    edit: (w) => (first(w.config.scenarios).expectations = []),
    tamper: ({ grade }) => {
      grade.basis = {
        task_execution_id: harbor,
        task_outcome: 'completed',
        evidence: null,
        checks: null,
      };
      grade.reviews = [];
      grade.checks.findings = [
        failed
          ? {
              requirement_id: 'output',
              verdict: 'error',
              observation: null,
              explanation: 'Checks failed.',
              evidence: [],
              error: { code: 'CHECKS_FAILED', message: 'Checks failed.', hint: 'Retry.' },
            }
          : first(grade.checks.findings),
      ];
    },
  });
  await expect(verify(unchecked(true))).resolves.toBeUndefined();
  await expect(verify(unchecked(false))).rejects.toMatchObject({
    code: 'TRIAL_CHECKPOINT_GRADE_INVALID',
  });
});

const relocate = (path: string): Case => ({
  edit: (w) => {
    w.directory = path;
    first(w.config.scenarios).expectations = [];
    first(w.frozen.checks.findings).evidence = [{ path: `${path}/sources/source-0.json` }];
  },
  tamper: ({ grade }) => (grade.reviews = []),
});

test('an unreviewed grade may keep its snapshot under any judgment id', async () => {
  await expect(
    verify(relocate(`judgments/${trialId}/${randomUUID()}/evidence`)),
  ).resolves.toBeUndefined();
});

const big = 2 * 1024 ** 2;
test.each<[string, Case]>([
  ['an unknown scenario', { edit: (w) => (w.trial.scenario_id = 'scenario-9') }],
  ['a grade without basis', { tamper: ({ grade }) => delete grade.basis }],
  ['another execution', { tamper: ({ grade }) => (grade.execution_id = randomUUID()) }],
  [
    'another trial',
    { tamper: ({ grade }) => (grade.trial_id = 'scenario-0-coding-agent-0-repeat-2') },
  ],
  [
    'another task execution',
    { tamper: ({ grade }) => (basis(grade).task_execution_id = randomUUID()) },
  ],
  ['changed requirements', { tamper: ({ grade }) => (grade.checks.requirements = []) }],
  [
    'changed expectations',
    { tamper: ({ grade }) => (review(grade).review.expectation = 'Other.') },
  ],
  ['a snapshot outside its evidence directory', relocate(`judgments/${trialId}/${reviewId}/other`)],
  ['a snapshot below its evidence directory', relocate(`${directory}/more`)],
  ['a snapshot of another trial', relocate(`judgments/other/${reviewId}/evidence`)],
  ['a snapshot without a judgment id', relocate(`judgments/${trialId}/judgment/evidence`)],
  [
    'a changed evidence hash',
    {
      tamper: ({ grade }) => (basis(grade).evidence = { path: directory, sha256: 'a'.repeat(64) }),
    },
  ],
  ['a snapshot of another execution', { edit: (w) => (w.snapshot.execution_id = randomUUID()) }],
  [
    'a source missing from the checkpoint',
    { tamper: (s) => (s.listing = s.listing.filter((f) => f.path !== sourcePath)) },
  ],
  [
    'a source whose size differs from the checkpoint',
    {
      tamper: (s) =>
        (s.listing = s.listing.map((f) =>
          f.path === sourcePath ? { ...f, bytes: f.bytes + 1 } : f,
        )),
    },
  ],
  [
    'an oversized frozen file',
    {
      tamper: (s) =>
        (s.listing = s.listing.map((f) => (f.path === checksPath ? { ...f, bytes: big } : f))),
    },
  ],
  ['checks without evidence', { tamper: ({ grade }) => (basis(grade).evidence = null) }],
  [
    'checks without a task execution',
    {
      edit: (w) => (w.trial.harbor_trial_id = undefined),
      tamper: ({ grade }) => (basis(grade).task_execution_id = null),
    },
  ],
  [
    'checks at another path',
    {
      tamper: ({ grade }) =>
        (basis(grade).checks = { path: 'judgments/x/checks.json', sha256: 'a'.repeat(64) }),
    },
  ],
  ['a changed task outcome', { edit: (w) => (w.frozen.task_outcome = 'failed') }],
  [
    'an extra grade finding',
    { tamper: ({ grade }) => grade.checks.findings.push(...grade.checks.findings) },
  ],
  [
    'a rewritten finding',
    { tamper: ({ grade }) => (first(grade.checks.findings).explanation = 'Rewritten.') },
  ],
  [
    'evidence outside the snapshot',
    { edit: (w) => (first(w.frozen.checks.findings).evidence = [{ path: checksPath }]) },
  ],
  [
    'evidence missing from the checkpoint',
    {
      tamper: ({ grade }) =>
        (review(grade).review.evidence = [{ path: `${directory}/sources/other.json` }]),
    },
  ],
  [
    'a judgment at another path',
    { tamper: ({ grade }) => (review(grade).judgment.path = `${directory}/attempt.json`) },
  ],
  [
    'a changed attempt hash',
    { tamper: ({ grade }) => (review(grade).judgment.sha256 = 'a'.repeat(64)) },
  ],
  ['a changed review grade', { edit: (w) => (w.attempt.judgment.grade = 'failed') }],
  ['a changed expectation hash', { edit: (w) => (w.attempt.expectation_sha256 = 'a'.repeat(64)) }],
  ['an unknown citation source', { edit: (w) => (cite(w, 0).source_id = 'other.json') }],
  ['a line past the end', { edit: (w) => (cite(w, 2).line = 6) }],
  ['a pointer into a binary source', { edit: (w) => (w.binary = true) }],
  ['a pointer without a leading slash', { edit: (w) => (cite(w, 1).pointer = 'a') }],
  ['a pointer with a bad escape', { edit: (w) => (cite(w, 1).pointer = '/x~2') }],
  ['a pointer with a trailing escape', { edit: (w) => (cite(w, 1).pointer = '/x~') }],
  ['a pointer to a missing key', { edit: (w) => (cite(w, 1).pointer = '/missing') }],
  ['a pointer past an array', { edit: (w) => (cite(w, 1).pointer = '/a~1b/2') }],
  ['a non-numeric array index', { edit: (w) => (cite(w, 1).pointer = '/a~1b/01') }],
  ['a pointer into an invalid JSON source', { edit: (w) => (w.source = '{\n"result": \n') }],
  ['an exhausted citation budget', { budget: 2 }],
])('retained grading with %s is invalid', async (_name, input) => {
  await expect(verify(input)).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_GRADE_INVALID' });
});
