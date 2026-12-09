import { beforeEach, expect, test, vi } from 'vitest';
import {
  envelopePath,
  reviewDirectory,
  reviewRoot,
  id,
  publicPath,
  publicTraceOf,
  run,
  trialId,
  type Case,
  withAttempt,
  type World,
  world,
} from './native-files.fixture.ts';

const grading = vi.hoisted(() => ({ verify: vi.fn<(input: unknown) => Promise<void>>() }));
vi.mock('../../../apps/api/src/evals/execution-workers/evidence/grading.ts', () => ({
  verifyRetainedGrading: grading.verify,
}));

beforeEach(() => {
  grading.verify.mockReset();
  grading.verify.mockResolvedValue();
});

const invalid = {
  status: 409,
  code: 'TRIAL_CHECKPOINT_INCOMPLETE',
  message: 'Started trial recovery evidence is missing or its completeness is inconsistent.',
};
const notStarted = (w: World) => {
  w.trial.status = 'cancelled';
  delete w.trial.started_at;
  delete w.trial.harbor_trial_id;
  w.grade = null;
  w.kind = 'none';
};
const startup = (w: World) => {
  w.kind = 'startup';
  w.status = 'failed';
  w.trial.status = 'failed';
  w.grade = null;
};
const frozen = (w: World) => (w.kind = 'frozen');
const reviewed = (path: string): Case => ({
  edit: (w) => {
    w.kind = 'frozen';
    w.manifestPath = path;
  },
});
const unrecovered = { status: 'not_started' as const, envelope: null, missing: [] };
const verdictOf = async (edits: Case) => {
  const { result } = run(edits);
  const { outcomes } = await result;
  return outcomes.map(({ trial_id, attempt, verdict }) => ({ trial_id, attempt, verdict }));
};

test.each<[string, Case, string]>([
  ['a usable public trace', {}, 'passed'],
  ['a usable frozen trajectory', { edit: frozen }, 'passed'],
  ['a matching startup failure', { edit: startup }, 'incomplete'],
  [
    'an attempt that never started',
    {
      edit: notStarted,
      tamper: withAttempt({ recovery: unrecovered }),
    },
    'incomplete',
  ],
  [
    'a truncated public trace declared missing',
    {
      edit: (w) => {
        w.publicTrace.truncated = true;
        w.missing = ['trace'];
      },
    },
    'incomplete',
  ],
  [
    'an empty frozen trajectory declared missing',
    {
      edit: (w) => {
        frozen(w);
        w.trajectory.steps = [];
        w.missing = ['trace'];
      },
    },
    'incomplete',
  ],
])('accepts %s', async (_name, edits, verdict) => {
  expect(await verdictOf(edits)).toStrictEqual([{ trial_id: trialId, attempt: 1, verdict }]);
});

test('does not read a frozen trajectory over the recovery JSON limit', async () => {
  const size = 1024 ** 2 + 1;
  const { result, reads } = run({
    edit: (w) => {
      frozen(w);
      w.source = { bytes: size };
      w.missing = ['trace'];
    },
    tamper: (m) =>
      (m.files = m.files.map((f) =>
        f.path.endsWith('/sources/trajectory.json') ? { ...f, bytes: size } : f,
      )),
  });
  await expect(result).resolves.toMatchObject({ outcomes: [{ verdict: 'incomplete' }] });
  expect(reads.filter((path) => path.endsWith('/sources/trajectory.json'))).toStrictEqual([]);
});

test('a startup failure outcome carries no grade', async () => {
  await expect(run({ edit: startup }).result).resolves.toStrictEqual({
    outcomes: [{ trial_id: trialId, attempt: 1, grade_sha256: null, verdict: 'incomplete' }],
    diagnostic: { failure_code: null, failure_stage: null },
  });
});

test('does not read a public trace over the recovery JSON limit', async () => {
  const { result, reads } = run({
    edit: (w) => (w.missing = ['trace']),
    tamper: (m) =>
      (m.files = m.files.map((f) => (f.path === publicPath ? { ...f, bytes: 1024 ** 2 + 1 } : f))),
  });
  await expect(result).resolves.toMatchObject({ outcomes: [{ verdict: 'incomplete' }] });
  expect(reads).not.toContain(publicPath);
  expect(reads).toContain(envelopePath);
});

const other = 'f'.repeat(64);
test.each<[string, Case]>([
  ['an unstarted attempt claiming recovery', { edit: notStarted }],
  ['a started attempt without recovery', { tamper: withAttempt({ recovery: unrecovered }) }],
  [
    'a started attempt without an envelope',
    {
      tamper: withAttempt({ recovery: { status: 'complete', envelope: null, missing: [] } }),
    },
  ],
  ['another owner epoch', { envelope: (e) => (e.owner_epoch = 2) }],
  ['another native status', { envelope: (e) => (e.native_status = 'failed') }],
  ['another harbor trial', { envelope: (e) => (e.harbor_trial_id = id(7)) }],
  ['another execution digest', { envelope: (e) => (e.execution_sha256 = other) }],
  ['another record digest', { envelope: (e) => (e.record_sha256 = other) }],
  ['another finish time', { envelope: (e) => (e.finished_at = null) }],
  [
    'another diagnostic',
    { envelope: (e) => (e.diagnostic = { failure_code: 'EVAL_X', failure_stage: null }) },
  ],
  [
    'a public trace with another digest',
    { envelope: (e) => e.trace && (e.trace.file.sha256 = other) },
  ],
  [
    'a public trace outside the inventory',
    { envelope: (e) => e.trace && (e.trace.file.path = 'absent.json') },
  ],
  [
    'a public trace outside revisions',
    { edit: (w) => (w.publicPath = `results/other/traces/${trialId}.json`) },
  ],
  [
    'a public trace of another file name',
    { edit: (w) => (w.publicPath = 'results/revisions/r1/traces/other.json') },
  ],
  ['a public trace of another execution', { edit: (w) => (w.publicTrace.execution_id = id(7)) }],
  ['a public trace of another evaluation', { edit: (w) => (w.publicTrace.evaluation_id = id(7)) }],
  ['a public trace of another trial', { edit: (w) => (w.publicTrace.trial_id = 'other') }],
  ['a public trace of another attempt', { edit: (w) => (w.publicTrace.attempt = 2) }],
  ['a public trace of another scenario', { edit: (w) => (w.publicTrace.scenario_id = 'other') }],
  ['an unusable public trace declared complete', { edit: (w) => (w.publicTrace.truncated = true) }],
  [
    'a review manifest with another digest',
    {
      edit: frozen,
      envelope: (e) => e.trace?.kind === 'frozen_trajectory' && (e.trace.manifest.sha256 = other),
    },
  ],
  [
    'a review manifest at extra depth',
    reviewed(`${reviewRoot}/${trialId}/${id(8)}/evidence/x/manifest.json`),
  ],
  [
    'a review manifest outside the review directory',
    reviewed(`other/${trialId}/${id(8)}/evidence/manifest.json`),
  ],
  [
    'a review manifest of another trial',
    reviewed(`${reviewRoot}/other/${id(8)}/evidence/manifest.json`),
  ],
  [
    'a review manifest without a review id',
    reviewed(`${reviewRoot}/${trialId}/review/evidence/manifest.json`),
  ],
  [
    'a review manifest outside evidence',
    reviewed(`${reviewRoot}/${trialId}/${id(8)}/other/manifest.json`),
  ],
  [
    'a review manifest under another name',
    reviewed(`${reviewRoot}/${trialId}/${id(8)}/evidence/other.json`),
  ],
  [
    'a review state of another execution',
    { edit: (w) => (frozen(w), (w.state.execution_id = id(7))) },
  ],
  ['a review state of another trial', { edit: (w) => (frozen(w), (w.state.trial_id = 'other')) }],
  [
    'a review state of another task',
    { edit: (w) => (frozen(w), (w.state.task_execution_id = id(7))) },
  ],
  ['a superseded review state', { edit: (w) => (frozen(w), (w.state.status = 'superseded')) }],
  [
    'a review state of another snapshot',
    { edit: (w) => (frozen(w), (w.snapshot = { path: 'other' })) },
  ],
  [
    'a review state of another snapshot digest',
    {
      edit: (w) => (frozen(w), (w.snapshot = { sha256: other })),
    },
  ],
  [
    'a snapshot that does not cite the trajectory',
    { edit: (w) => (frozen(w), (w.trajectoryRole = 'artifact')) },
  ],
  [
    'a frozen trace that is not the cited source',
    {
      edit: frozen,
      envelope: (e, keep) =>
        e.trace?.kind === 'frozen_trajectory' &&
        (e.trace.file = keep(`${reviewDirectory}/copy.json`, world().trajectory)),
    },
  ],
  [
    'a review manifest past its depth',
    reviewed(`${reviewRoot}/${trialId}/${id(8)}/evidence/manifest.json/x`),
  ],
  [
    'a snapshot of another execution',
    { edit: (w) => (frozen(w), (w.snapshotOwner.execution_id = id(7))) },
  ],
  [
    'a snapshot of another trial',
    { edit: (w) => (frozen(w), (w.snapshotOwner.trial_id = 'other')) },
  ],
  [
    'a trajectory source in another format',
    { edit: (w) => (frozen(w), (w.source = { format: 'jsonl' })) },
  ],
  [
    'a trajectory source with another digest',
    { edit: (w) => (frozen(w), (w.source = { sha256: other })) },
  ],
  ['a trajectory source of another size', { edit: (w) => (frozen(w), (w.source = { bytes: 1 })) }],
  [
    'a review manifest with another digest the state also names',
    {
      edit: (w) => (frozen(w), (w.snapshot = { sha256: other })),
      envelope: (e) => e.trace?.kind === 'frozen_trajectory' && (e.trace.manifest.sha256 = other),
    },
  ],
  [
    'an unusable frozen trajectory declared complete',
    { edit: (w) => (frozen(w), (w.trajectory.steps = [])) },
  ],
  [
    'a startup failure next to a trace',
    {
      edit: startup,
      envelope: (e, keep) =>
        (e.trace = { kind: 'public_trace', file: keep(publicPath, publicTraceOf()) }),
    },
  ],
  [
    'a startup failure at another path',
    {
      edit: startup,
      envelope: (e) => e.startup_failure && (e.startup_failure.path = 'other.json'),
    },
  ],
  [
    'a startup failure with another digest',
    {
      edit: startup,
      envelope: (e) => e.startup_failure && (e.startup_failure.sha256 = other),
    },
  ],
  ['a startup failure of another pod', { edit: (w) => (startup(w), (w.startup.id = id(7))) }],
  ['an envelope declaring other missing parts', { envelope: (e) => (e.missing = ['trace']) }],
  [
    'an attempt declaring other missing parts',
    {
      tamper: withAttempt({
        recovery: { status: 'complete', envelope: envelopePath, missing: ['trace'] },
      }),
    },
  ],
  [
    'an attempt status that differs from its missing parts',
    {
      tamper: withAttempt({
        recovery: { status: 'incomplete', envelope: envelopePath, missing: [] },
      }),
    },
  ],
])('refuses %s', async (_name, edits) => {
  await expect(run(edits).result).rejects.toMatchObject(invalid);
});
