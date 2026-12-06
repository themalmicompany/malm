import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import {
  controllerSavedIdentity,
  controllerSavedReviewerSchema,
  controllerSavedTrialHeadSchema,
  kubernetesReviewerResources,
} from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  claimAutomaticJudge,
  markAutomaticJudgeUncertain,
  pendingAutomaticJudges,
  renewAutomaticJudge,
} from '../../apps/api/src/evals/executions/controller/actions/automatic-judge.ts';
import {
  closeControllerSavedGrade,
  commitControllerSavedGrade,
  finishControllerSavedAction,
  grantControllerSavedGrade,
  grantControllerSavedTransfer,
  readControllerSavedWork,
  recoverControllerSavedGrade,
  recoverControllerSavedTransfer,
  resumeControllerSavedAction,
} from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import {
  grantControllerReviewerLaunch,
  pinControllerReviewer,
  recordControllerReviewerPod,
  releaseControllerReviewer,
  requestControllerReviewerPlacement,
} from '../../apps/api/src/evals/executions/controller/actions/reviewer.ts';

import {
  useControllerDatabase,
  org,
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
      await pendingAutomaticJudges(controller, scope.controller_id, [scope.execution_id]),
    ).toStrictEqual([]);
    const action = await claimAutomaticJudge(
      controller,
      scope,
      trial.trial_id,
      'a'.repeat(64),
      true,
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
      scope,
      siblingTrialId,
      'f'.repeat(64),
      true,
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
    expect(await grantControllerSavedGrade(controller, scope, trial.trial_id, 'b'.repeat(64))).toBe(
      true,
    );
    expect((await readControllerSavedWork(controller, scope, siblingTrialId)).trials).toStrictEqual(
      [expect.objectContaining({ trial_id: siblingTrialId, state: 'queued' })],
    );
    const recovered = await claimAutomaticJudge(
      controller,
      scope,
      trial.trial_id,
      'c'.repeat(64),
      true,
    );
    expect(recovered).toMatchObject({ state: 'unknown', artifact_sha256: action.artifact_sha256 });
    const work = await readControllerSavedWork(controller, scope, trial.trial_id);
    expect(work.trials[0]).toMatchObject({
      grade_id: allocated.grade_id,
      state: 'requested',
      request_sha256: 'b'.repeat(64),
    });
    await expect(
      grantControllerSavedGrade(controller, scope, trial.trial_id, 'b'.repeat(64)),
    ).rejects.toMatchObject({
      code: 'EXECUTION_OWNERSHIP_STALE',
    });
    await closeControllerSavedGrade(controller, scope, trial.trial_id, 'failed');
    const unit = controllerSavedIdentity(action).unit;
    await finishControllerSavedAction(
      controller,
      scope,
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
      trial.trial_id,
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
      await claimAutomaticJudge(controller, scope, siblingTrialId, 'f'.repeat(64), true),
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
      scope,
      trial.trial_id,
      'a'.repeat(64),
      true,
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
      scope,
      siblingTrialId,
      'f'.repeat(64),
      true,
    );
    expect.assert(siblingAction);
    expect(siblingAction).toMatchObject({ automatic_trial_id: siblingTrialId });
    expect(await grantControllerSavedGrade(controller, scope, siblingTrialId, 'b'.repeat(64))).toBe(
      true,
    );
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
      grantControllerSavedTransfer(controller, scope, trial.trial_id, 10, 1),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      grantControllerSavedGrade(controller, scope, trial.trial_id, 'b'.repeat(64)),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    const recovered = await claimAutomaticJudge(
      controller,
      scope,
      trial.trial_id,
      'c'.repeat(64),
      true,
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
    await closeControllerSavedGrade(controller, scope, trial.trial_id, 'cancelled');
    const unit = controllerSavedIdentity(action).unit;
    await finishControllerSavedAction(
      controller,
      scope,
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
      trial.trial_id,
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

  test('records saved review claim, launch and grade commit once without using the grade request', async () => {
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
    const timing = async () =>
      (
        await admin.execute(
          sql`SELECT claimed_at,launch_granted_at,committed_at AS grade_committed_at FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
        )
      ).rows[0];
    expect(await timing()).toStrictEqual({
      claimed_at: null,
      launch_granted_at: null,
      grade_committed_at: null,
    });
    const action = await claimAutomaticJudge(
      controller,
      scope,
      trial.trial_id,
      'a'.repeat(64),
      true,
    );
    expect.assert(action);
    const claimed = await timing();
    expect(claimed?.['claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(claimed).toStrictEqual({
      claimed_at: claimed?.['claimed_at'],
      launch_granted_at: null,
      grade_committed_at: null,
    });
    expect(await renewAutomaticJudge(controller, scope, trial.trial_id)).toBe(true);
    expect(await timing()).toStrictEqual(claimed);

    const saved = (
      await admin.execute(
        sql`SELECT grade_id AS grade_id FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
      )
    ).rows[0];
    expect.assert(saved);
    const gradeId = String(saved['grade_id']);
    const intentId = randomUUID();
    const image = 'fixture@sha256:' + 'f'.repeat(64);
    const reviewer = controllerSavedReviewerSchema.parse({
      protocol: 'controller_saved_reviewer_v1',
      operation: {
        protocol: 'controller_kubernetes_v1',
        operation: 'place',
        directory: '/fixture/control',
        context_id: gradeId,
        scope: {
          org_id: scope.org_id,
          execution_id: scope.execution_id,
          request_id: scope.request_id,
          controller_id: scope.controller_id,
          controller_epoch: scope.action_revision,
          trial_id: trial.trial_id,
          attempt: trial.attempt,
        },
        intent_id: intentId,
        environment: {
          kubeconfig: '/fixture/kubeconfig',
          namespace: 'malm-rehearsal',
          purpose: 'reviewer',
          controller_managed: true,
          image,
          disk_mib: 1024,
          resources: kubernetesReviewerResources,
          allow_fixture: true,
        },
      },
      intent: {
        protocol: 'kubernetes_attempt_v1',
        intent_id: intentId,
        pod_name: 'trial-' + gradeId.replaceAll('-', ''),
        namespace: 'malm-rehearsal',
        image,
        artifact_sha256: 'f'.repeat(64),
        pod_spec_sha256: 'e'.repeat(64),
        created_at: new Date().toISOString(),
      },
      identity: null,
      placement_requested: false,
      launch_requested: false,
      stop_proof: null,
      release_proof: null,
    });
    await pinControllerReviewer(controller, scope, trial.trial_id, reviewer);
    expect(await timing()).toStrictEqual(claimed);
    expect(await grantControllerSavedGrade(controller, scope, trial.trial_id, 'b'.repeat(64))).toBe(
      true,
    );
    expect(await timing()).toStrictEqual(claimed);
    expect(await requestControllerReviewerPlacement(controller, scope, trial.trial_id)).toBe(true);
    await recordControllerReviewerPod(controller, scope, trial.trial_id, {
      namespace: reviewer.intent.namespace,
      name: reviewer.intent.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
      node_name: 'malm-k3s-a',
      node_uid: randomUUID(),
      volume_uid: randomUUID(),
    });
    expect(await timing()).toStrictEqual(claimed);
    expect(await grantControllerReviewerLaunch(controller, scope, trial.trial_id)).toBe(true);
    const launched = await timing();
    expect(launched?.['launch_granted_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(launched).toStrictEqual({
      claimed_at: claimed?.['claimed_at'],
      launch_granted_at: launched?.['launch_granted_at'],
      grade_committed_at: null,
    });
    expect(await grantControllerReviewerLaunch(controller, scope, trial.trial_id)).toBe(false);
    expect(await timing()).toStrictEqual(launched);

    const sha = 'd'.repeat(64);
    const head = controllerSavedTrialHeadSchema.parse({
      ...scope,
      protocol: 'controller_saved_trial_head_v1',
      grade_id: randomUUID(),
      trial_id: trial.trial_id,
      attempt: 1,
      source_sha256: checkpoint.sha256,
      checkpoint: {
        key: `orgs/${org}/evaluations/${evaluation}/executions/${scope.execution_id}/controller-saved/${scope.request_id}/${trial.trial_id}/1/${sha}/manifest.json`,
        bytes: 64,
        sha256: sha,
      },
      grade_sha256: 'e'.repeat(64),
      verdict: 'passed',
    });
    await commitControllerSavedGrade(controller, scope, head);
    const committed = await timing();
    expect(committed?.['grade_committed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(committed).toStrictEqual({
      claimed_at: claimed?.['claimed_at'],
      launch_granted_at: launched?.['launch_granted_at'],
      grade_committed_at: committed?.['grade_committed_at'],
    });
    await commitControllerSavedGrade(controller, scope, head);
    expect(await timing()).toStrictEqual(committed);
  });

  test('an absence proof settles only a requested reviewer that never launched', async () => {
    const prepareRequestedReviewer = async () => {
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
      await enqueueAutomaticReview(scope, {
        trial_id: trial.trial_id,
        attempt: trial.attempt,
      });
      expect.assert(
        await claimAutomaticJudge(controller, scope, trial.trial_id, 'a'.repeat(64), true),
      );
      const saved = (
        await admin.execute(
          sql`SELECT grade_id AS grade_id FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
        )
      ).rows[0];
      expect.assert(saved);
      const gradeId = String(saved['grade_id']);
      const intentId = randomUUID();
      const image = 'fixture@sha256:' + 'f'.repeat(64);
      const reviewer = controllerSavedReviewerSchema.parse({
        protocol: 'controller_saved_reviewer_v1',
        operation: {
          protocol: 'controller_kubernetes_v1',
          operation: 'place',
          directory: '/fixture/control',
          context_id: gradeId,
          scope: {
            org_id: scope.org_id,
            execution_id: scope.execution_id,
            request_id: scope.request_id,
            controller_id: scope.controller_id,
            controller_epoch: scope.action_revision,
            trial_id: trial.trial_id,
            attempt: trial.attempt,
          },
          intent_id: intentId,
          environment: {
            kubeconfig: '/fixture/kubeconfig',
            namespace: 'malm-rehearsal',
            purpose: 'reviewer',
            controller_managed: true,
            image,
            disk_mib: 1024,
            resources: kubernetesReviewerResources,
            allow_fixture: true,
          },
        },
        intent: {
          protocol: 'kubernetes_attempt_v1',
          intent_id: intentId,
          pod_name: 'trial-' + gradeId.replaceAll('-', ''),
          namespace: 'malm-rehearsal',
          image,
          artifact_sha256: 'f'.repeat(64),
          pod_spec_sha256: 'e'.repeat(64),
          created_at: new Date().toISOString(),
        },
        identity: null,
        placement_requested: false,
        launch_requested: false,
        stop_proof: null,
        release_proof: null,
      });
      await pinControllerReviewer(controller, scope, trial.trial_id, reviewer);
      expect(
        await grantControllerSavedGrade(controller, scope, trial.trial_id, 'b'.repeat(64)),
      ).toBe(true);
      expect(await requestControllerReviewerPlacement(controller, scope, trial.trial_id)).toBe(
        true,
      );
      return { trial, scope, reviewer };
    };
    const proof = {
      placement: 'absent' as const,
      identity: null,
      workspace_absent: true as const,
      observed_at: new Date().toISOString(),
    };
    // A recorded node identity, or a launched reviewer, is never settled by absence.
    const launched = await prepareRequestedReviewer();
    const podIdentity = {
      namespace: launched.reviewer.intent.namespace,
      name: launched.reviewer.intent.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
      node_name: 'malm-k3s-a',
      node_uid: randomUUID(),
      volume_uid: randomUUID(),
    };
    await recordControllerReviewerPod(
      controller,
      launched.scope,
      launched.trial.trial_id,
      podIdentity,
    );
    await expect(
      releaseControllerReviewer(controller, launched.scope, launched.trial.trial_id, {
        ...proof,
        identity: podIdentity,
      }),
    ).rejects.toMatchObject({ code: 'REVIEW_GRANT_STALE' });
    expect(
      await grantControllerReviewerLaunch(controller, launched.scope, launched.trial.trial_id),
    ).toBe(true);
    await expect(
      releaseControllerReviewer(controller, launched.scope, launched.trial.trial_id, proof),
    ).rejects.toMatchObject({ code: 'REVIEW_GRANT_STALE' });

    const { trial, scope, reviewer } = await prepareRequestedReviewer();
    // Another identity keeps the original refusal.
    await expect(
      releaseControllerReviewer(controller, scope, trial.trial_id, {
        ...proof,
        identity: {
          namespace: reviewer.intent.namespace,
          name: reviewer.intent.pod_name,
          uid: randomUUID(),
          disk_uid: randomUUID(),
        },
      }),
    ).rejects.toMatchObject({ code: 'REVIEW_GRANT_STALE' });
    expect(await releaseControllerReviewer(controller, scope, trial.trial_id, proof)).toStrictEqual(
      proof,
    );
    expect(
      (
        await admin.execute(
          sql`SELECT reviewer->'release_proof' AS proof FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
        )
      ).rows,
    ).toStrictEqual([{ proof }]);
    // The idempotent retry returns the recorded proof.
    expect(await releaseControllerReviewer(controller, scope, trial.trial_id, proof)).toStrictEqual(
      proof,
    );
  });

  test('sibling reviews own independent actions through claim, resume and finish', async () => {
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
    const otherController = randomUUID();
    const [first, duplicate, sibling] = await Promise.all([
      claimAutomaticJudge(controller, scope, trial.trial_id, 'a'.repeat(64), true),
      claimAutomaticJudge(
        controller,
        { ...scope, controller_id: otherController },
        trial.trial_id,
        'b'.repeat(64),
        true,
      ),
      claimAutomaticJudge(controller, scope, siblingTrialId, 'c'.repeat(64), true),
    ]);
    expect([first, duplicate].filter(Boolean)).toHaveLength(1);
    expect.assert(first);
    expect.assert(sibling);
    expect(sibling).toMatchObject({ automatic_trial_id: siblingTrialId });
    expect(controllerSavedIdentity(sibling).unit).not.toBe(controllerSavedIdentity(first).unit);
    expect(
      (
        await admin.execute(sql`SELECT trial_id,automatic_action->>'automatic_trial_id' AS owner FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} AND automatic_action IS NOT NULL ORDER BY trial_id`)
      ).rows,
    ).toStrictEqual([
      { trial_id: trial.trial_id, owner: trial.trial_id },
      { trial_id: siblingTrialId, owner: siblingTrialId },
    ]);
    expect(
      (await readControllerSavedWork(controller, scope, trial.trial_id)).trials.map(
        ({ trial_id }) => trial_id,
      ),
    ).toStrictEqual([trial.trial_id]);
    expect(
      (await readControllerSavedWork(controller, scope, siblingTrialId)).trials.map(
        ({ trial_id }) => trial_id,
      ),
    ).toStrictEqual([siblingTrialId]);
    const expired = new Date(Date.now() - 60000).toISOString();
    await admin.execute(sql`UPDATE malm.trial_actions
    SET automatic_action=jsonb_set(automatic_action,'{lease_expires_at}',to_jsonb(${expired}::text))
    WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);
    expect(await renewAutomaticJudge(controller, scope, trial.trial_id)).toBe(false);
    expect(await renewAutomaticJudge(controller, scope, siblingTrialId)).toBe(true);
    await markAutomaticJudgeUncertain(controller, scope, trial.trial_id);
    expect(
      (
        await admin.execute(sql`SELECT automatic_action->>'state' AS state FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} ORDER BY trial_id`)
      ).rows,
    ).toStrictEqual([{ state: 'unknown' }, { state: 'claimed' }]);
    const unit = controllerSavedIdentity(first).unit;
    await resumeControllerSavedAction(
      controller,
      scope,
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
      trial.trial_id,
    );
    expect(
      (
        await admin.execute(sql`SELECT trial_id,automatic_action->>'state' AS state FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} ORDER BY trial_id`)
      ).rows,
    ).toStrictEqual([
      { trial_id: trial.trial_id, state: 'requested' },
      { trial_id: siblingTrialId, state: 'claimed' },
    ]);
    await closeControllerSavedGrade(controller, scope, trial.trial_id, 'failed');
    await finishControllerSavedAction(
      controller,
      scope,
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
      trial.trial_id,
    );
    expect(
      (
        await admin.execute(sql`SELECT trial_id,automatic_action->>'automatic_trial_id' AS owner FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} ORDER BY trial_id`)
      ).rows,
    ).toStrictEqual([
      { trial_id: trial.trial_id, owner: null },
      { trial_id: siblingTrialId, owner: siblingTrialId },
    ]);
  });

  test('a recovered requested review charges and commits only its original acknowledged facts', async () => {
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
      scope,
      trial.trial_id,
      'a'.repeat(64),
      true,
    );
    expect.assert(action);
    await admin.execute(sql`UPDATE malm.trial_actions SET claimed_at=NULL,launch_granted_at=NULL
    WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);
    const timing = async () =>
      (
        await admin.execute(
          sql`SELECT claimed_at,launch_granted_at,committed_at AS grade_committed_at FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
        )
      ).rows[0];
    expect(await timing()).toStrictEqual({
      claimed_at: null,
      launch_granted_at: null,
      grade_committed_at: null,
    });
    const invocation = 'b'.repeat(64);
    expect(await grantControllerSavedGrade(controller, scope, trial.trial_id, invocation)).toBe(
      true,
    );
    await expect(
      recoverControllerSavedTransfer(controller, scope, trial.trial_id, invocation, 64, 1),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await markAutomaticJudgeUncertain(controller, scope, trial.trial_id);
    await admin.execute(sql`UPDATE malm.executions SET
    cancel_requested_at=clock_timestamp()
    WHERE id=${scope.execution_id}`);
    const requestFingerprint = (
      await admin.execute(sql`SELECT automatic_action->>'request_sha256' AS fingerprint
      FROM malm.trial_actions WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
    ).rows[0]?.['fingerprint'];
    expect(requestFingerprint).toMatch(/^[a-f0-9]{64}$/u);
    await expect(
      grantControllerSavedTransfer(controller, scope, trial.trial_id, 64, 1),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      recoverControllerSavedTransfer(
        controller,
        scope,
        'scenario-0-coding-agent-0-repeat-2',
        invocation,
        64,
        1,
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      recoverControllerSavedTransfer(controller, scope, trial.trial_id, 'c'.repeat(64), 64, 1),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await recoverControllerSavedTransfer(controller, scope, trial.trial_id, invocation, 64, 1);
    const afterTransfer = (
      await admin.execute(
        sql`SELECT state,automatic_action FROM malm.trial_actions WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
      )
    ).rows[0];
    expect(afterTransfer?.['state']).toBe('requested');
    expect(afterTransfer?.['automatic_action']).toMatchObject({
      state: 'unknown',
      request_sha256: requestFingerprint,
      lease_expires_at: action.lease_expires_at,
      saved: { active: true },
    });
    await expect(
      grantControllerSavedGrade(controller, scope, trial.trial_id, invocation),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    const sha = 'd'.repeat(64);
    const head = controllerSavedTrialHeadSchema.parse({
      ...scope,
      protocol: 'controller_saved_trial_head_v1',
      grade_id: randomUUID(),
      trial_id: trial.trial_id,
      attempt: 1,
      source_sha256: checkpoint.sha256,
      checkpoint: {
        key: `orgs/${org}/evaluations/${evaluation}/executions/${scope.execution_id}/controller-saved/${scope.request_id}/${trial.trial_id}/1/${sha}/manifest.json`,
        bytes: 64,
        sha256: sha,
      },
      grade_sha256: 'e'.repeat(64),
      verdict: 'failed',
    });
    await expect(commitControllerSavedGrade(controller, scope, head)).rejects.toMatchObject({
      code: 'EXECUTION_OWNERSHIP_STALE',
    });
    await expect(
      recoverControllerSavedGrade(controller, scope, head, 'c'.repeat(64)),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      recoverControllerSavedGrade(controller, scope, { ...head, attempt: 2 }, invocation),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      recoverControllerSavedGrade(
        controller,
        scope,
        { ...head, source_sha256: 'f'.repeat(64) },
        invocation,
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await recoverControllerSavedGrade(controller, scope, head, invocation);
    expect(
      (
        await admin.execute(sql`SELECT state,checkpoint FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
      ).rows,
    ).toStrictEqual([{ state: 'verified', checkpoint: head.checkpoint }]);
    const recoveredTiming = await timing();
    expect(recoveredTiming?.['grade_committed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(recoveredTiming).toStrictEqual({
      claimed_at: null,
      launch_granted_at: null,
      grade_committed_at: recoveredTiming?.['grade_committed_at'],
    });
    await recoverControllerSavedGrade(controller, scope, head, invocation);
    expect(await timing()).toStrictEqual(recoveredTiming);
  });
});
