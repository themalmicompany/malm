import { describe, expect, test, vi } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import { releasedCapture, releasedCheckpoint } from './controller-ownership-capture.fixture.ts';
import { reviewLoop } from './controller-ownership-loop.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { automaticReviewKey } from '../../apps/api/src/evals/executions/controller/reviews.ts';
import { admitTrialAttempts } from '../../apps/api/src/evals/executions/controller/admission.ts';
import { claimNewParentAction } from '../../apps/api/src/evals/executions/controller/parent-claims.ts';
import { claimTrialWithinBudget } from '../../apps/api/src/evals/executions/controller/execution-budget.ts';
import {
  useControllerDatabase,
  evaluation,
  admin,
  controller,
  seed,
  enqueueAutomaticReview,
  trialId,
} from './controller-ownership.fixture.ts';

// The host's memory is not under test; only the execution's concurrency budget is.
vi.mock(
  import('../../apps/api/src/evals/executions/controller/runtime/capacity.ts'),
  async (original) => ({
    ...(await original()),
    controllerHasHeadroom: () => Promise.resolve(true),
    controllerBlockingLimit: () => Promise.resolve(null),
  }),
);

vi.mock(import('../../apps/api/src/evals/executions/controller/runtime.ts'), async (original) => ({
  ...(await original()),
  runControllerTrials: () => Promise.resolve(),
}));

const repeat = (n: number) => trialId.replace('repeat-1', `repeat-${String(n)}`);

/** An execution allowed `concurrency` at once with three released trials awaiting review and one queued. */
const reviewBacklog = async (concurrency: number) => {
  const first = await seed(randomUUID(), 'kubernetes_v1', concurrency);
  const scope = {
    org_id: first.org_id,
    evaluation_id: evaluation,
    execution_id: first.execution_id,
    request_id: first.request_id,
    controller_id: first.controller_id,
    action_revision: 1,
  };
  await admin.execute(sql`UPDATE malm.executions SET status='running',
    config=jsonb_set(config,'{scenarios,0,expectations}','[{"id":"outcome","text":"Check the task result."}]'::jsonb)
    WHERE id=${scope.execution_id}`);
  for (const n of [2, 3, 4]) {
    await admin.execute(sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status)
      VALUES (${scope.org_id},${scope.execution_id},${repeat(n)},1,${scope.request_id},${'a'.repeat(64)},0,0,${n},'queued')`);
  }
  // Repeats 1 to 3 finished and released; repeat 4 is still queued behind them.
  await admin.execute(sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp(),
    retention_state='released',controller_id=${scope.controller_id},controller_epoch=1,
    lease_expires_at=clock_timestamp(),checkpoint=${toJsonValue(releasedCheckpoint)}::jsonb,
    capture=${toJsonValue(releasedCapture)}::jsonb
    WHERE execution_id=${scope.execution_id} AND trial_id<>${repeat(4)}`);
  for (const n of [1, 2, 3]) {
    await enqueueAutomaticReview(scope, { trial_id: repeat(n), attempt: 1 });
  }
  const queued = {
    org_id: scope.org_id,
    execution_id: scope.execution_id,
    request_id: scope.request_id,
    controller_id: scope.controller_id,
    trial_id: repeat(4),
    attempt: 1,
  };
  // The controller's own claim path, as one loop pass takes it; a running review stays in its maps.
  const loop = reviewLoop(scope, vi.fn());
  const claim = async () => {
    const action = await claimNewParentAction(loop, true);
    const trial = action?.automatic_trial_id;
    if (trial) {
      loop.parentJobs.set(automaticReviewKey(scope.execution_id, trial), Promise.resolve());
    }
    return trial;
  };
  const finish = async (n: number) => {
    loop.parentJobs.delete(automaticReviewKey(scope.execution_id, repeat(n)));
    await admin.execute(sql`UPDATE malm.trial_actions SET state='verified',automatic_action=NULL
      WHERE execution_id=${scope.execution_id} AND trial_id=${repeat(n)}`);
  };
  return { claim, finish, queued, loop };
};

describe.skipIf(!dbUrl)('controller ownership on actual isolated PostgreSQL: review budget', () => {
  useControllerDatabase();

  test('reviews run side by side up to the execution concurrency, shared with trials', async () => {
    const { claim, finish, queued } = await reviewBacklog(2);

    // Two reviews run at once; the third waits unclaimed, and so does the queued trial.
    expect([await claim(), await claim()]).toStrictEqual([repeat(1), repeat(2)]);
    expect(await claim()).toBeUndefined();
    expect(await claimTrialWithinBudget(controller, queued)).toBeNull();

    // One review finishing frees exactly one slot; the waiting review takes it before the trial.
    await finish(1);
    expect(await claim()).toBe(repeat(3));
    expect(await claimTrialWithinBudget(controller, queued)).toBeNull();

    // With every review done, the queued trial is admitted.
    await finish(2);
    await finish(3);
    expect(await claimTrialWithinBudget(controller, queued)).toMatchObject({ trial_id: repeat(4) });
  });

  test('a held trial and a running review use the same budget', async () => {
    const { claim, queued } = await reviewBacklog(2);
    expect(await claimTrialWithinBudget(controller, queued)).toMatchObject({ trial_id: repeat(4) });
    expect(await claim()).toBe(repeat(1));
    expect(await claim()).toBeUndefined();
  });

  test('trial admission leaves a queued trial waiting while reviews hold every slot', async () => {
    const { claim, finish, loop, queued } = await reviewBacklog(2);
    const status = async () =>
      (
        await admin.execute(sql`SELECT status FROM malm.attempts
          WHERE execution_id=${queued.execution_id} AND trial_id=${repeat(4)}`)
      ).rows[0]?.['status'];
    // Trial admission only considers an execution that finished preparing; review claims read
    // the stored preparation, which this fixture does not fill in, so admit in a separate step.
    const admit = async () => {
      await admin.execute(sql`UPDATE malm.execution_states SET preparation='{}'::jsonb
        WHERE execution_id=${queued.execution_id}`);
      await admitTrialAttempts(loop, true, {
        closed: Promise.resolve(),
        wait: () => Promise.resolve(),
      });
      await admin.execute(sql`UPDATE malm.execution_states SET preparation=NULL
        WHERE execution_id=${queued.execution_id}`);
    };
    await claim();
    await claim();
    await admit();
    expect(await status()).toBe('queued');

    // A loop pass claims a waiting review before it admits trials, so the freed slot goes to it.
    await finish(1);
    expect(await claim()).toBe(repeat(3));
    await admit();
    expect(await status()).toBe('queued');

    await finish(2);
    await finish(3);
    await admit();
    expect(await status()).toBe('preparing');
  });
});
