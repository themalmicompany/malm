import { afterAll, beforeEach, expect, test } from 'vitest';
import './grading-mocks.fixture.ts';
import { host, pool, resetHost, state, store } from './grading-host.fixture.ts';
import {
  intentFor,
  reviewFingerprint,
  launched,
  manifestFor,
  mark,
  run,
  seen,
  siteOf,
  sources,
  spool,
  withTrial,
} from './grading-flow.fixture.ts';
import { queuedTrialId, savedWork, scope, serialAction } from './saved.fixture.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';

/** How runControllerSaved recovers a reviewer or a child that left no output, call by call. */

beforeEach(() => {
  resetHost(savedWork());
});

afterAll(async () => {
  store.close();
  await pool.$client.end();
});

const stoppedReviewer = [`stop-reviewer ${queuedTrialId}`, 'capture-reviewer <dir>'];
const recoveringReviewer = () => {
  const intent = intentFor(scope, reviewFingerprint());
  state.work = withTrial({ state: 'running', reviewer: launched }, { judging: true });
  state.facts['grade-requested.json'] = intent;
  state.facts['launch-requested.json'] = intent;
  state.facts.manifest = JSON.stringify(manifestFor(scope, 'judge'));
};
const inspected = ['read-work', 'read-work', ...mark, 'confirm <unit>', ...stoppedReviewer];
const seedRecovery = (name: string, output: boolean) => {
  runtimeHost().seed(`${siteOf(serialAction).directory}/${name}`, 'directory', { mode: 0o700 });
  if (output) {
    runtimeHost().seed(`${siteOf(serialAction).directory}/${name}/saved-grading.json`, 'file', {
      body: Buffer.from(JSON.stringify(manifestFor(scope, 'judge'))),
    });
  }
};
const attempt = (index: number) =>
  `recovery-${index.toString(16).padStart(8, '0')}-aaaa-4aaa-8aaa-${'b'.repeat(12)}`;

test('two completed offline attempts need inspection and keep the reviewer', async () => {
  recoveringReviewer();
  spool();
  seedRecovery(attempt(1), true);
  seedRecovery(attempt(2), true);

  await expect(run()).rejects.toThrow(
    'More than one recovered reviewer checkpoint needs inspection.',
  );

  expect(seen()).toStrictEqual([
    ...inspected,
    'mark-action-uncertain',
    'read-work',
    `mark-reviewer-uncertain ${queuedTrialId}`,
    'confirm <unit>',
    `stop-reviewer ${queuedTrialId}`,
  ]);
});

test('sixty-four spent offline attempts refuse another one', async () => {
  recoveringReviewer();
  spool();
  for (let index = 0; index < 64; index += 1) {
    seedRecovery(attempt(index), false);
  }

  await expect(run()).rejects.toThrow(
    'Offline reviewer recovery exhausted its retained spool allowance.',
  );

  expect(host.child).not.toHaveBeenCalled();
  expect(host.markReviewer).toHaveBeenCalledTimes(1);
});

const throughChild: unknown[] = [
  'read-work',
  'read-work',
  ...mark,
  ...sources,
  'confirm <unit>',
  'stage <target> 2 fresh',
  expect.stringMatching(/^save-fact grade-requested\.json /u),
  `stage-observation <target> ${queuedTrialId}`,
  expect.stringMatching(/^grant-grade /u),
  expect.stringMatching(/^save-fact launch-requested\.json /u),
  'child <target> controller-grade.js <unit> false controller_saved_grade_v1',
  'save-fact grade-exit-<id>.json',
  'confirm <unit>',
  'confirm <unit>',
  'read-work',
];
const silentChild = (...works: unknown[]) => {
  state.facts.noOutput = true;
  state.queue = [savedWork(), savedWork(), ...works];
};

test('a child that left no output after launching a reviewer keeps it and asks for recovery', async () => {
  silentChild(withTrial({ state: 'running', reviewer: launched }));

  await expect(run()).rejects.toMatchObject({ code: 'REVIEW_RECOVERY_REQUIRED' });

  expect(seen()).toStrictEqual([
    ...throughChild,
    `stop-reviewer ${queuedTrialId}`,
    `mark-reviewer-uncertain ${queuedTrialId}`,
    'mark-action-uncertain',
    'read-work',
    'confirm <unit>',
  ]);
});
