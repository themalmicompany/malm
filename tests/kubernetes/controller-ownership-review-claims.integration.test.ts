import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import { controllerSavedIdentity } from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  claimAutomaticJudge,
  pendingAutomaticJudges,
  renewAutomaticJudge,
} from '../../apps/api/src/evals/executions/controller/actions/automatic-judge.ts';
import {
  finishControllerSavedAction,
  readControllerSavedWork,
} from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import {
  closeControllerSavedGrade,
  grantControllerSavedGrade,
  grantControllerSavedTransfer,
} from '../../apps/api/src/evals/executions/controller/actions/saved-grade.ts';
import {
  useControllerDatabase,
  evaluation,
  admin,
  controller,
  seed,
  enqueueAutomaticReview,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)('controller ownership on actual isolated PostgreSQL: review claims', () => {
  useControllerDatabase();

  test('claims one automatic review per released attempt and never reissues an interrupted launch', async () => {
    const trial = await seed(randomUUID(), 'kubernetes_v1');
    const scope = {
      org_id: trial.org_id,
      evaluation_id: evaluation,
      execution_id: trial.execution_id,
      request_id: trial.request_id,
      controller_id: trial.controller_id,
      action_revision: 1,
    };
    const checkpoint = { key: 'fixture/capture.json', bytes: 256, sha256: 'e'.repeat(64) };
    const capture = {
      protocol: 'trial_capture_state_v1',
      release_receipt_pending: false,
      verified: checkpoint,
      manifest: {
        redaction_checked: true,
        attempts: [{ judge_state: { path: 'judge/state.json', sha256: 'f'.repeat(64) } }],
      },
    };
    await admin.execute(sql`UPDATE malm.executions
    SET status='running',
      config=jsonb_set(config,'{scenarios,0,expectations}', '[{"id":"outcome","text":"Check the task result."}]'::jsonb)
    WHERE id=${scope.execution_id}`);
    const enqueue = () => enqueueAutomaticReview(scope, trial);
    await enqueue();
    expect(await pendingAutomaticJudges(controller, scope.controller_id)).toStrictEqual([]);
    await admin.execute(sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp(),
    retention_state='released',controller_id=${scope.controller_id},controller_epoch=1,
    lease_expires_at=clock_timestamp(),checkpoint=${toJsonValue(checkpoint)}::jsonb,
    capture=${toJsonValue(capture)}::jsonb WHERE execution_id=${scope.execution_id}`);
    await enqueue();
    await enqueue();
    expect(await pendingAutomaticJudges(controller, scope.controller_id)).toStrictEqual([
      { ...scope, trial_id: trial.trial_id, recovering: false },
    ]);
    expect(
      await pendingAutomaticJudges(controller, scope.controller_id, {
        executions: [scope.execution_id],
        reviews: [],
      }),
    ).toStrictEqual([]);
    const action = await claimAutomaticJudge(
      controller,
      { scope, trial: trial.trial_id },
      { artifact: 'a'.repeat(64), admitting: true },
    );
    expect.assert(action);
    expect(action).toMatchObject({
      automatic_trial_id: trial.trial_id,
    });
    expect(
      (
        await admin.execute(sql`SELECT automatic_action FROM malm.trial_actions
        WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
      ).rows,
    ).toStrictEqual([{ automatic_action: action }]);
    const siblingTrialId = 'scenario-0-coding-agent-0-repeat-2';
    await admin.execute(sql`INSERT INTO malm.attempts(
    org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,
    repetition,status,model_budget,controller_id,controller_epoch,lease_expires_at,
    released_at,retention_state,checkpoint,capture)
    SELECT org_id,execution_id,${siblingTrialId},attempt,request_id,request_sha256,0,0,2,status,model_budget,
    controller_id,controller_epoch,lease_expires_at,
    released_at,retention_state,checkpoint,capture
    FROM malm.attempts WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);
    await enqueueAutomaticReview(scope, { trial_id: siblingTrialId, attempt: trial.attempt });
    const sibling = await claimAutomaticJudge(
      controller,
      { scope, trial: siblingTrialId },
      { artifact: 'f'.repeat(64), admitting: true },
    );
    expect.assert(sibling);
    expect(sibling).toMatchObject({
      automatic_trial_id: siblingTrialId,
    });
    expect(controllerSavedIdentity(sibling).unit).not.toBe(controllerSavedIdentity(action).unit);
    expect(
      (
        await admin.execute(sql`SELECT trial_id,automatic_action->>'automatic_trial_id' AS owner FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} ORDER BY trial_id`)
      ).rows,
    ).toStrictEqual([
      { trial_id: trial.trial_id, owner: trial.trial_id },
      { trial_id: siblingTrialId, owner: siblingTrialId },
    ]);
    const [allocated] = (await readControllerSavedWork(controller, scope, trial.trial_id)).trials;
    expect.assert(allocated);
    expect(
      await grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'b'.repeat(64)),
    ).toBe(true);
    expect((await readControllerSavedWork(controller, scope, siblingTrialId)).trials).toStrictEqual(
      [expect.objectContaining({ trial_id: siblingTrialId, state: 'queued' })],
    );
    const recovered = await claimAutomaticJudge(
      controller,
      { scope, trial: trial.trial_id },
      { artifact: 'c'.repeat(64), admitting: true },
    );
    expect(recovered).toMatchObject({ state: 'unknown', artifact_sha256: action.artifact_sha256 });
    const work = await readControllerSavedWork(controller, scope, trial.trial_id);
    expect(work.trials[0]).toMatchObject({
      grade_id: allocated.grade_id,
      state: 'requested',
      request_sha256: 'b'.repeat(64),
    });
    await expect(
      grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'b'.repeat(64)),
    ).rejects.toMatchObject({
      code: 'EXECUTION_OWNERSHIP_STALE',
    });
    await closeControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'failed');
    const unit = controllerSavedIdentity(action).unit;
    await finishControllerSavedAction(
      controller,
      { scope, trial: trial.trial_id },
      {
        protocol: 'controller_saved_stop_v1',
        scope,
        host: {
          unit,
          group: '/system.slice/' + unit + '.service',
          cgroup_absent: true,
          descendants_absent: true,
          boot_id: randomUUID(),
          observed_at: new Date().toISOString(),
        },
      },
    );
    expect(await pendingAutomaticJudges(controller, scope.controller_id)).toStrictEqual([
      { ...scope, trial_id: siblingTrialId, recovering: true },
    ]);
    expect(
      (
        await admin.execute(sql`SELECT automatic_action FROM malm.trial_actions
    WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
      ).rows,
    ).toStrictEqual([{ automatic_action: null }]);
    expect(
      await claimAutomaticJudge(
        controller,
        { scope, trial: siblingTrialId },
        { artifact: 'f'.repeat(64), admitting: true },
      ),
    ).toMatchObject({ automatic_trial_id: siblingTrialId });
  });

  test('a review row owns its claim and refuses sibling, expired-lease and transfer mutations', async () => {
    const trial = await seed(randomUUID(), 'kubernetes_v1');
    const scope = {
      org_id: trial.org_id,
      evaluation_id: evaluation,
      execution_id: trial.execution_id,
      request_id: trial.request_id,
      controller_id: trial.controller_id,
      action_revision: 1,
    };
    const checkpoint = { key: 'fixture/capture.json', bytes: 256, sha256: 'e'.repeat(64) };
    const capture = {
      protocol: 'trial_capture_state_v1',
      release_receipt_pending: false,
      verified: checkpoint,
      manifest: {
        redaction_checked: true,
        attempts: [{ judge_state: { path: 'judge/state.json', sha256: 'f'.repeat(64) } }],
      },
    };
    await admin.execute(sql`UPDATE malm.executions
    SET status='running',
      config=jsonb_set(config,'{scenarios,0,expectations}', '[{"id":"outcome","text":"Check the task result."}]'::jsonb)
    WHERE id=${scope.execution_id}`);
    await admin.execute(sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp(),
    retention_state='released',controller_id=${scope.controller_id},controller_epoch=1,
    lease_expires_at=clock_timestamp(),checkpoint=${toJsonValue(checkpoint)}::jsonb,
    capture=${toJsonValue(capture)}::jsonb WHERE execution_id=${scope.execution_id}`);
    await enqueueAutomaticReview(scope, { trial_id: trial.trial_id, attempt: trial.attempt });
    const action = await claimAutomaticJudge(
      controller,
      { scope, trial: trial.trial_id },
      { artifact: 'a'.repeat(64), admitting: true },
    );
    expect.assert(action);
    const claimedAt = (
      await admin.execute(
        sql`SELECT claimed_at FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
      )
    ).rows[0]?.['claimed_at'];
    expect(claimedAt).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    const siblingTrialId = 'scenario-0-coding-agent-0-repeat-2';
    await admin.execute(sql`INSERT INTO malm.attempts(
    org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,
    repetition,status,model_budget,controller_id,controller_epoch,lease_expires_at,
    released_at,retention_state,checkpoint,capture)
    SELECT org_id,execution_id,${siblingTrialId},attempt,request_id,request_sha256,0,0,2,status,model_budget,
    controller_id,controller_epoch,lease_expires_at,
    released_at,retention_state,checkpoint,capture
    FROM malm.attempts WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);
    await enqueueAutomaticReview(scope, { trial_id: siblingTrialId, attempt: trial.attempt });
    expect(
      (await pendingAutomaticJudges(controller, scope.controller_id)).filter(
        ({ execution_id }) => execution_id === scope.execution_id,
      ),
    ).toStrictEqual([
      { ...scope, trial_id: trial.trial_id, recovering: true },
      { ...scope, trial_id: siblingTrialId, recovering: false },
    ]);
    const siblingAction = await claimAutomaticJudge(
      controller,
      { scope, trial: siblingTrialId },
      { artifact: 'f'.repeat(64), admitting: true },
    );
    expect.assert(siblingAction);
    expect(siblingAction).toMatchObject({ automatic_trial_id: siblingTrialId });
    expect(
      await grantControllerSavedGrade(controller, { scope, trial: siblingTrialId }, 'b'.repeat(64)),
    ).toBe(true);
    expect(
      (
        await admin.execute(sql`SELECT state FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} AND trial_id=${siblingTrialId}`)
      ).rows,
    ).toStrictEqual([{ state: 'requested' }]);
    expect(
      (
        await admin.execute(sql`SELECT automatic_action FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
      ).rows[0]?.['automatic_action'],
    ).toMatchObject({ state: 'claimed', lease_expires_at: action.lease_expires_at });
    await admin.execute(sql`UPDATE malm.trial_actions
    SET automatic_action=jsonb_set(automatic_action,'{saved,active}','true')
    WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);
    await admin.execute(sql`UPDATE malm.trial_actions
    SET automatic_action=jsonb_set(automatic_action,'{saved,active}','false')
    WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);
    const expired = new Date(Date.now() - 60000).toISOString();
    await admin.execute(sql`UPDATE malm.trial_actions
    SET automatic_action=jsonb_set(automatic_action,'{lease_expires_at}',to_jsonb(${expired}::text))
    WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);
    expect(await renewAutomaticJudge(controller, scope, trial.trial_id)).toBe(false);
    expect(await renewAutomaticJudge(controller, scope, siblingTrialId)).toBe(true);
    await expect(
      grantControllerSavedTransfer(
        controller,
        { scope, trial: trial.trial_id },
        { bytes: 10, operations: 1 },
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'b'.repeat(64)),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    const recovered = await claimAutomaticJudge(
      controller,
      { scope, trial: trial.trial_id },
      { artifact: 'c'.repeat(64), admitting: true },
    );
    expect.assert(recovered);
    expect(recovered).toMatchObject({
      state: 'unknown',
      artifact_sha256: action.artifact_sha256,
      automatic_trial_id: trial.trial_id,
      lease_expires_at: expired,
    });
    expect(recovered.saved).toStrictEqual({ active: false });
    expect(
      (
        await admin.execute(sql`SELECT claimed_at FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
      ).rows,
    ).toStrictEqual([{ claimed_at: claimedAt }]);
    expect(
      (
        await admin.execute(sql`SELECT model_budget FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
      ).rows,
    ).toStrictEqual([{ model_budget: { calls: 16, tokens: 524288 } }]);
    await closeControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'cancelled');
    const unit = controllerSavedIdentity(action).unit;
    await finishControllerSavedAction(
      controller,
      { scope, trial: trial.trial_id },
      {
        protocol: 'controller_saved_stop_v1',
        scope,
        host: {
          unit,
          group: '/system.slice/' + unit + '.service',
          cgroup_absent: true,
          descendants_absent: true,
          boot_id: randomUUID(),
          observed_at: new Date().toISOString(),
        },
      },
    );
    expect(
      (
        await admin.execute(sql`SELECT automatic_action FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
      ).rows,
    ).toStrictEqual([{ automatic_action: null }]);
    expect(
      (
        await admin.execute(sql`SELECT automatic_action->>'automatic_trial_id' AS owner FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} AND trial_id=${siblingTrialId}`)
      ).rows,
    ).toStrictEqual([{ owner: siblingTrialId }]);
  });
});
