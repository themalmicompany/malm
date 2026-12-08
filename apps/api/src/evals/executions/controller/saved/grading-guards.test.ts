import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { ApiError } from '@malm/contracts';
import './grading-mocks.fixture.ts';
import { host, model, pool, resetHost, state, store } from './grading-host.fixture.ts';
import {
  gradeAction,
  gradeScope,
  intentFor,
  reviewed,
  launched,
  manifestFor,
  mark,
  parallelAction,
  placed,
  run,
  seen,
  siteOf,
  sources,
  spool,
  withTrial,
} from './grading-flow.fixture.ts';
import { config, queuedTrialId, savedWork, scope, serialAction } from './saved.fixture.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';

/** Where runControllerSaved refuses or fails, and what it settles before it throws. */

beforeEach(() => {
  resetHost(savedWork());
});

afterAll(async () => {
  store.close();
  await pool.$client.end();
});

const guards: [string, string, () => void][] = [
  [
    'a manifest of another action',
    'Saved output differs from its original accepted inputs.',
    () => {
      state.facts.manifest = JSON.stringify(manifestFor(gradeScope, 'judge'));
    },
  ],
  [
    'an oversized manifest',
    'Saved checkpoint exceeds its bound.',
    () => {
      state.facts.manifest = 'x'.repeat(1024 ** 2 + 1);
    },
  ],
  [
    'a grade the verifier did not produce',
    'Saved grading lacks a verified grade.',
    () => {
      host.verifyNative.mockResolvedValue({ outcomes: [{}] });
    },
  ],
  [
    'a checkpoint that changed while it was published',
    'Saved checkpoint changed during publication.',
    () => {
      vi.spyOn(store, 'putJson').mockResolvedValue({
        bucket: 'test',
        key: 'k',
        sha256: 'f'.repeat(64),
        bytes: 1,
      });
    },
  ],
  [
    'a launch marker of other input',
    'Saved grading changed its original input or launch marker.',
    () => {
      state.facts['grade-requested.json'] = intentFor(gradeScope, 'c'.repeat(64));
    },
  ],
  [
    'a review request of other input',
    'Saved grading changed its original input or launch marker.',
    () => {
      state.work = withTrial({ request_sha256: 'c'.repeat(64) });
    },
  ],
  [
    'an uncertain launch grant',
    'Saved launch grant is uncertain; inspect the original revision.',
    () => {
      host.grantGrade.mockResolvedValue(false);
    },
  ],
  [
    'a launch that is no longer eligible',
    'Saved grading stopped before its launch was granted.',
    () => {
      state.work = savedWork({ eligible: false });
    },
  ],
];

test.each(guards)('%s ends the attempt without committing', async (_name, message, arrange) => {
  state.facts.manifest = JSON.stringify(manifestFor(gradeScope, 'grade'));
  arrange();

  await expect(run(gradeAction)).rejects.toThrow(message);

  expect(host.commit).not.toHaveBeenCalled();
  expect(host.finish).not.toHaveBeenCalled();
  expect(host.markAction).toHaveBeenCalledTimes(1);
});

test.each([
  {
    name: 'an unplanned reviewer agent',
    message: 'Saved reviewer does not match the frozen trial.',
    work: { review_agents: [] },
    credential: model,
  },
  {
    name: 'a short model nonce',
    message: 'The isolated reviewer rehearsal needs its scoped model nonce.',
    work: {},
    credential: { ...model, nonce: 'short' },
  },
])('$name refuses to start a review', async ({ message, work, credential }) => {
  state.work = savedWork({ judging: true, ...work });
  host.credential.mockResolvedValue(credential);

  await expect(run()).rejects.toThrow(message);

  expect(host.grantGrade).not.toHaveBeenCalled();
});

test('a reviewer launch that was already granted is never granted twice', async () => {
  reviewed();
  host.grantLaunch.mockResolvedValue(false);

  await expect(run()).rejects.toThrow(
    'Reviewer launch was already granted; preserve the original session.',
  );

  expect(host.child).not.toHaveBeenCalled();
});

const failing = (reviewer: unknown) => {
  state.work = withTrial({ reviewer });
  host.stage.mockRejectedValue(new Error('storage down'));
};
const afterStageFailure = ['read-work', 'read-work', ...mark, ...sources, 'confirm <unit>'];

test('a failed attempt marks a launched reviewer uncertain, then stops it', async () => {
  failing(launched);

  await expect(run()).rejects.toThrow('storage down');

  expect(seen()).toStrictEqual([
    ...afterStageFailure,
    'mark-action-uncertain',
    'read-work',
    `mark-reviewer-uncertain ${queuedTrialId}`,
    'confirm <unit>',
    `stop-reviewer ${queuedTrialId}`,
  ]);
});

test('a failed attempt leaves a reviewer that never asked for placement alone', async () => {
  failing({ placement_requested: false, launch_requested: false, release_proof: null });

  await expect(run()).rejects.toThrow('storage down');

  expect(seen()).toStrictEqual([
    ...afterStageFailure,
    'mark-action-uncertain',
    'read-work',
    'confirm <unit>',
  ]);
});

test('a failed attempt keeps its own error when discarding a placed reviewer fails', async () => {
  failing(placed);
  host.recoverUnstarted.mockRejectedValue(new ApiError(409, 'REVIEW_GRANT_STALE', 'stale'));
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  await expect(run()).rejects.toThrow('storage down');

  expect(logged.mock.calls).toStrictEqual([
    [
      JSON.stringify({
        event: 'controller_reviewer_discard_failed',
        execution_id: scope.execution_id,
        trial_id: queuedTrialId,
        code: 'REVIEW_GRANT_STALE',
      }),
    ],
  ]);
});

const parallelFailure = (retained: unknown) => {
  failing(null);
  state.facts.retained = retained;
};
const parallelHead = [
  'read-work',
  'read-work',
  ...mark,
  ...sources,
  'confirm <trial-unit>',
  'confirm <trial-unit>',
  `owner-read ${queuedTrialId}`,
];
const parallelTail = ['mark-action-uncertain', 'read-work', 'confirm <trial-unit>'];

test.each([
  [
    'launched',
    { reviewer: launched },
    [`mark-reviewer-uncertain ${queuedTrialId}`, `stop-reviewer ${queuedTrialId}`],
  ],
  ['placed', { reviewer: placed }, [`recover-unstarted ${queuedTrialId}`]],
  ['absent', undefined, []],
])(
  'a failed parallel trial settles its %s reviewer before freeing the slot',
  async (_name, retained, steps) => {
    parallelFailure(retained);

    await expect(run(parallelAction, 4)).rejects.toThrow('storage down');

    expect(seen(siteOf(parallelAction))).toStrictEqual([
      ...parallelHead,
      ...steps,
      ...parallelTail,
    ]);
  },
);

test('queued work resumes an unknown action before it runs, and waits when the host has no headroom', async () => {
  state.work = savedWork({ controller_action: { state: 'unknown' } });
  state.facts.noOutput = true;

  await run();

  expect(seen().slice(0, 3)).toStrictEqual([
    'read-work',
    'confirm <unit> ["<unit>"]',
    'resume <unit>',
  ]);

  state.trace.length = 0;
  state.work = savedWork();
  await expect(run(serialAction, 0)).rejects.toThrow(
    'Saved reviewer admission is waiting for host headroom.',
  );
  expect(seen()).toStrictEqual([
    'read-work',
    'mark-action-uncertain',
    'read-work',
    'confirm <unit>',
  ]);
});

test('a finished action returns without finishing it again', async () => {
  state.work = savedWork({ controller_action: { state: 'finished' } });

  await run();

  expect(seen()).toStrictEqual(['read-work']);
});

test.each([
  {
    name: 'a missing grading runtime',
    message: 'This saved action requires its original sealed grading runtime.',
    work: {},
    files: {},
    expected: [],
  },
  {
    name: 'a missing reviewer runtime',
    message: 'Saved judging requires its original sealed reviewer runtime.',
    work: { judging: true },
    files: { 'dist/controller-grade.js': {} },
    expected: ['read-work', 'mark-action-uncertain', 'read-work', 'confirm <unit>'],
  },
])('$name stops before any trial work', async ({ message, work, files, expected }) => {
  state.work = savedWork(work);
  host.pinned.mockResolvedValue({ runtime: config, manifest: { files } });

  await expect(run()).rejects.toThrow(message);

  expect(seen()).toStrictEqual(expected);
});

test('a state directory the runtime could write is refused', async () => {
  runtimeHost().seed('/controller/saved', 'directory', { mode: 0o770 });

  await expect(run()).rejects.toThrow(
    'Saved work requires its private installed controller directories.',
  );

  expect(seen()).toStrictEqual([]);
});

test('a trial directory the runtime could write is refused', async () => {
  spool();
  runtimeHost().seed(siteOf(serialAction).directory, 'directory', { mode: 0o770 });

  await expect(run()).rejects.toThrow('Saved trial directory is redirected or writable.');

  expect(seen().slice(0, 3)).toStrictEqual(['read-work', 'read-work', 'mark-action-uncertain']);
});

test('an aborted shutdown stops before the next trial and keeps the action uncertain', async () => {
  const shutdown = new AbortController();
  shutdown.abort();

  await expect(run(serialAction, 1, shutdown.signal)).rejects.toThrow();

  expect(seen()).toStrictEqual([
    'read-work',
    'mark-action-uncertain',
    'read-work',
    'confirm <unit>',
  ]);
});

test('a lost lease aborts the work signal before any launch is granted', async () => {
  state.lost = true;

  await expect(run()).rejects.toThrow('Saved grading stopped before its launch was granted.');

  expect(seen()).toContain('renew');
  expect(host.grantGrade).not.toHaveBeenCalled();
  expect(host.child).not.toHaveBeenCalled();
});
