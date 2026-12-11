import { afterAll, beforeEach, expect, test } from 'vitest';
import './grading-mocks.fixture.ts';
import { host, pool, resetHost, state, store, verifiedGrade } from './grading-host.fixture.ts';
import {
  automaticAction,
  finished,
  gradeAction,
  gradeFingerprint,
  gradeScope,
  intentFor,
  reviewed,
  reviewFingerprint,
  manifestFor,
  mark,
  placed,
  published,
  run,
  seen,
  siteOf,
  sources,
  verifiedFact,
  withTrial,
} from './grading-flow.fixture.ts';
import {
  gradeId,
  queuedTrial,
  queuedTrialId,
  savedWork,
  scope,
  serialAction,
  sourceCheckpoint,
} from './saved.fixture.ts';

/** How runControllerSaved launches, acknowledges and closes one trial, pinned call by call. */

beforeEach(() => {
  resetHost(savedWork());
});

afterAll(async () => {
  store.close();
  await pool.$client.end();
});

test('a queued grade grants its launch once, publishes its evidence, then commits and finishes', async () => {
  const site = siteOf(gradeAction);
  const fingerprint = gradeFingerprint(gradeScope, site);
  state.facts.manifest = JSON.stringify(manifestFor(gradeScope, 'grade'));

  await run(gradeAction);

  expect(seen(site)).toStrictEqual([
    'read-work',
    'read-work',
    ...mark,
    ...sources,
    'confirm <unit>',
    'stage <target> 2 fresh',
    `save-fact grade-requested.json ${fingerprint}`,
    `stage-observation <target> ${queuedTrialId}`,
    `grant-grade ${queuedTrialId} ${fingerprint}`,
    `save-fact launch-requested.json ${fingerprint}`,
    'child <target> controller-grade.js <unit> false controller_saved_grade_v1',
    'save-fact grade-exit-<id>.json',
    'confirm <unit>',
    'confirm <unit>',
    'read-work',
    expect.stringMatching(/^open-output \d+$/u),
    ...published('grade', gradeScope),
    `save-fact grade-verified.json ${fingerprint} head`,
    `commit ${verifiedGrade.grade_sha256.slice(0, 8)}`,
    `release-reviewer ${queuedTrialId}`,
    ...finished,
  ]);
});

test('a queued review places its reviewer, grants the launch, then publishes like a grade', async () => {
  const fingerprint = reviewFingerprint();
  reviewed();

  await run();

  expect(seen()).toStrictEqual([
    'read-work',
    'read-work',
    ...mark,
    ...sources,
    `model-credential judge <dir> false`,
    `plan-reviewer ${gradeId} <dir> claude`,
    'confirm <unit>',
    'stage <target> 2 fresh',
    `save-fact grade-requested.json ${fingerprint}`,
    `stage-observation <target> ${queuedTrialId}`,
    `grant-grade ${queuedTrialId} ${fingerprint}`,
    `save-fact launch-requested.json ${fingerprint}`,
    `place-reviewer ${queuedTrialId}`,
    `grant-launch ${queuedTrialId}`,
    'child <target> controller-judge.js <unit> trial-a false controller_saved_judge_v1 nonce',
    'save-fact grade-exit-<id>.json',
    'confirm <unit>',
    'confirm <unit>',
    'read-work',
    expect.stringMatching(/^open-output \d+$/u),
    ...published('judge'),
    `save-fact grade-verified.json ${fingerprint} head`,
    `commit ${verifiedGrade.grade_sha256.slice(0, 8)}`,
    `release-reviewer ${queuedTrialId}`,
    ...finished,
  ]);
});

test('a queued review of a plan execution runs on its own copy of the plan token, then deletes it', async () => {
  reviewed();
  expect.assert(typeof state.work === 'object' && state.work !== null);
  Object.assign(state.work, { plan_reviews: true });

  await run();

  expect(
    seen().filter((entry) =>
      /^(copy-plan|remove-plan|child|plan-reviewer|place-reviewer)\b/u.test(entry),
    ),
  ).toStrictEqual([
    `copy-plan ${gradeId}`,
    `plan-reviewer ${gradeId} <dir> claude`,
    `place-reviewer ${queuedTrialId}`,
    expect.stringMatching(/^child /u),
    `remove-plan ${gradeId}`,
  ]);
});

test('a verified acknowledgement is committed, its reviewer released, and nothing is replayed', async () => {
  state.work = withTrial({ state: 'running' });
  state.facts['grade-verified.json'] = verifiedFact(siteOf(serialAction), 'b'.repeat(64));

  await run();

  expect(seen()).toStrictEqual([
    'read-work',
    'read-work',
    'read-fact grade-verified.json',
    'confirm <unit>',
    `commit ${verifiedGrade.grade_sha256.slice(0, 8)}`,
    `release-reviewer ${queuedTrialId}`,
    ...finished,
  ]);
});

test('an automatic review that lost its eligibility recovers its verified grade', async () => {
  const site = siteOf(automaticAction);
  state.work = withTrial({ state: 'running', request_sha256: 'b'.repeat(64) }, { eligible: false });
  state.facts['grade-verified.json'] = verifiedFact(site, 'b'.repeat(64));

  await run(automaticAction);

  expect(seen(site)).toStrictEqual([
    'read-work automatic',
    'read-work automatic',
    'read-fact grade-verified.json',
    'confirm <unit>',
    `recover-grade ${verifiedGrade.grade_sha256.slice(0, 8)} bbbbbbbb`,
    `release-reviewer ${queuedTrialId}`,
    'confirm <unit> ["<unit>"]',
    `finish <unit> ${queuedTrialId}`,
  ]);
});

test('an acknowledgement from another allocation is refused', async () => {
  state.work = withTrial({ state: 'running' });
  state.facts['grade-verified.json'] = {
    ...verifiedFact(siteOf(serialAction), 'b'.repeat(64)),
    trial_id: 'scenario-0-coding-agent-0-repeat-2',
  };

  await expect(run()).rejects.toThrow(
    'Saved grading acknowledgement belongs to another allocation.',
  );

  expect(seen()).toStrictEqual([
    'read-work',
    'read-work',
    'read-fact grade-verified.json',
    'mark-action-uncertain',
    'read-work',
    'confirm <unit>',
  ]);
  expect(host.commit).not.toHaveBeenCalled();
});

test('a started trial without its launch marker releases its unstarted reviewer and closes failed', async () => {
  state.work = withTrial({ state: 'running', reviewer: placed });
  state.facts['grade-requested.json'] = intentFor(scope, 'c'.repeat(64));

  await run();

  expect(seen()).toStrictEqual([
    'read-work',
    'read-work',
    ...mark,
    'confirm <unit>',
    `recover-unstarted ${queuedTrialId}`,
    `close ${queuedTrialId} failed`,
    ...finished,
  ]);
});

test('a started trial whose launch markers differ releases its unstarted reviewer and closes failed', async () => {
  state.work = withTrial({ state: 'running', reviewer: placed });
  state.facts['grade-requested.json'] = intentFor(scope, 'c'.repeat(64));
  state.facts['launch-requested.json'] = intentFor(scope, 'd'.repeat(64));

  await run();

  expect(seen()).toStrictEqual([
    'read-work',
    'read-work',
    ...mark,
    'confirm <unit>',
    `recover-unstarted ${queuedTrialId}`,
    `close ${queuedTrialId} failed`,
    ...finished,
  ]);
});

test('an automatic acknowledgement of another invocation is refused', async () => {
  const site = siteOf(automaticAction);
  state.work = withTrial({ state: 'running', request_sha256: 'c'.repeat(64) }, { eligible: false });
  state.facts['grade-verified.json'] = verifiedFact(site, 'b'.repeat(64));

  await expect(run(automaticAction)).rejects.toThrow(
    'Saved grading acknowledgement belongs to another allocation.',
  );

  expect(host.recoverGrade).not.toHaveBeenCalled();
});

test('an ineligible automatic review spends transfer budget only from its original grant', async () => {
  const site = siteOf(automaticAction);
  const fingerprint = gradeFingerprint(scope, site);
  const intent = { ...intentFor(scope, fingerprint), unit: site.unit };
  state.work = withTrial({ state: 'running', request_sha256: fingerprint }, { eligible: false });
  state.facts['grade-requested.json'] = intent;
  state.facts['launch-requested.json'] = intent;
  state.facts.noOutput = true;

  await run(automaticAction);

  expect(seen(site)).toStrictEqual([
    'read-work automatic',
    'read-work automatic',
    ...mark,
    'confirm <unit>',
    `recover-transfer ${fingerprint.slice(0, 8)} ${String(sourceCheckpoint.bytes)} 1`,
    'read-metadata captures/source.json',
    'confirm <unit>',
    'read-work automatic',
    'read-work automatic',
    `close ${queuedTrialId} failed`,
    'confirm <unit> ["<unit>"]',
    `finish <unit> ${queuedTrialId}`,
  ]);
});

test('an ineligible automatic review without its original grant transfers nothing', async () => {
  state.work = savedWork({ eligible: false });

  await expect(run(automaticAction)).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });

  expect(host.transfer).not.toHaveBeenCalled();
  expect(host.recoverTransfer).not.toHaveBeenCalled();
});

test('a cancelled started trial without a reviewer closes cancelled', async () => {
  state.work = withTrial({ state: 'running' }, { cancelled: true });

  await run();

  expect(seen()).toStrictEqual([
    'read-work',
    'read-work',
    ...mark,
    'confirm <unit>',
    `close ${queuedTrialId} cancelled`,
    ...finished,
  ]);
});

test('a queued trial whose launch marker already exists keeps the original grant', async () => {
  state.facts['launch-requested.json'] = intentFor(scope, 'c'.repeat(64));

  await expect(run()).rejects.toThrow(
    'Saved launch history contradicts the database; preserve the original grant.',
  );

  expect(seen()).toStrictEqual([
    'read-work',
    'read-work',
    ...mark,
    'mark-action-uncertain',
    'read-work',
    'confirm <unit>',
  ]);
});

test('a queued trial of a cancelled or departed organization only confirms, then closes', async () => {
  state.work = savedWork({ organization_live: false });

  await run();

  expect(seen()).toStrictEqual([
    'read-work',
    'read-work',
    ...mark,
    'confirm <unit>',
    `close ${queuedTrialId} failed`,
    ...finished,
  ]);
});

test('terminal trials only release the reviewer of a verified one', async () => {
  const done = (state: string, id: string) => ({
    ...queuedTrial,
    trial_id: id,
    state,
    reviewer: null,
  });
  state.work = savedWork({
    trials: [done('verified', 'v'), done('failed', 'f'), done('cancelled', 'c')],
  });

  await run();

  expect(seen()).toStrictEqual(['read-work', 'release-reviewer v', ...finished]);
});
