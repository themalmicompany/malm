import { afterAll, beforeEach, expect, test } from 'vitest';
import './grading-mocks.fixture.ts';
import { host, pool, resetHost, state, store } from './grading-host.fixture.ts';
import {
  automaticAction,
  intentFor,
  mark,
  run,
  seen,
  siteOf,
  verifiedFact,
  withTrial,
} from './grading-flow.fixture.ts';
import { savedWork, scope, serialAction } from './saved.fixture.ts';

/** How runControllerSaved launches, acknowledges and closes one trial, pinned call by call. */

beforeEach(() => {
  resetHost(savedWork());
});

afterAll(async () => {
  store.close();
  await pool.$client.end();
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

test('an automatic acknowledgement of another invocation is refused', async () => {
  const site = siteOf(automaticAction);
  state.work = withTrial({ state: 'running', request_sha256: 'c'.repeat(64) }, { eligible: false });
  state.facts['grade-verified.json'] = verifiedFact(site, 'b'.repeat(64));

  await expect(run(automaticAction)).rejects.toThrow(
    'Saved grading acknowledgement belongs to another allocation.',
  );

  expect(host.recoverGrade).not.toHaveBeenCalled();
});

test('an ineligible automatic review without its original grant transfers nothing', async () => {
  state.work = savedWork({ eligible: false });

  await expect(run(automaticAction)).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });

  expect(host.transfer).not.toHaveBeenCalled();
  expect(host.recoverTransfer).not.toHaveBeenCalled();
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
