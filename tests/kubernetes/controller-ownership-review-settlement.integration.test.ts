import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import {
  controllerSavedIdentity,
  controllerSavedReviewerSchema,
  kubernetesReviewerResources,
} from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  claimAutomaticJudge,
  markAutomaticJudgeUncertain,
  renewAutomaticJudge,
} from '../../apps/api/src/evals/executions/controller/actions/automatic-judge.ts';
import {
  finishControllerSavedAction,
  readControllerSavedWork,
  resumeControllerSavedAction,
} from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import {
  closeControllerSavedGrade,
  grantControllerSavedGrade,
} from '../../apps/api/src/evals/executions/controller/actions/saved-grade.ts';
import {
  grantControllerReviewerLaunch,
  pinControllerReviewer,
  recordControllerReviewerSandbox,
  releaseControllerReviewer,
  requestControllerReviewerPlacement,
} from '../../apps/api/src/evals/executions/controller/actions/reviewer.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
  launchOf,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import {
  useControllerDatabase,
  evaluation,
  admin,
  controller,
  seed,
  enqueueAutomaticReview,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: review settlement',
  () => {
    useControllerDatabase();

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
          await claimAutomaticJudge(
            controller,
            { scope, trial: trial.trial_id },
            { artifact: 'a'.repeat(64), admitting: true },
          ),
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
          intent: kubernetesIntentRecord({
            protocol: 'kubernetes_attempt_v1',
            intent_id: intentId,
            pod_name: 'trial-' + gradeId.replaceAll('-', ''),
            namespace: 'malm-rehearsal',
            image,
            artifact_sha256: 'f'.repeat(64),
            pod_spec_sha256: 'e'.repeat(64),
            created_at: new Date().toISOString(),
          }),
          identity: null,
          placement_requested: false,
          launch_requested: false,
          stop_proof: null,
          release_proof: null,
        });
        await pinControllerReviewer(controller, { scope, trial: trial.trial_id }, reviewer);
        expect(
          await grantControllerSavedGrade(
            controller,
            { scope, trial: trial.trial_id },
            'b'.repeat(64),
          ),
        ).toBe(true);
        expect(await requestControllerReviewerPlacement(controller, scope, trial.trial_id)).toBe(
          true,
        );
        return { trial, scope, reviewer };
      };
      const absence = {
        placement: 'absent' as const,
        identity: null,
        workspace_absent: true as const,
        observed_at: new Date().toISOString(),
      };
      const proof = kubernetesProofRecord(absence);
      const absent = { proof, absent: true as const };
      // A recorded node identity, or a launched reviewer, is never settled by absence.
      const launched = await prepareRequestedReviewer();
      const launchedIntent = launchOf(launched.reviewer.intent);
      const podIdentity = {
        namespace: launchedIntent.namespace,
        name: launchedIntent.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'malm-k3s-a',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      await recordControllerReviewerSandbox(
        controller,
        { scope: launched.scope, trial: launched.trial.trial_id },
        kubernetesSandboxRecord(podIdentity, launchedIntent.intent_id),
      );
      await expect(
        releaseControllerReviewer(
          controller,
          { scope: launched.scope, trial: launched.trial.trial_id },
          {
            proof: kubernetesProofRecord({ ...absence, identity: podIdentity }),
            absent: true,
          },
        ),
      ).rejects.toMatchObject({ code: 'REVIEW_GRANT_STALE' });
      expect(
        await grantControllerReviewerLaunch(controller, launched.scope, launched.trial.trial_id),
      ).toBe(true);
      await expect(
        releaseControllerReviewer(
          controller,
          { scope: launched.scope, trial: launched.trial.trial_id },
          absent,
        ),
      ).rejects.toMatchObject({ code: 'REVIEW_GRANT_STALE' });

      const { trial, scope, reviewer } = await prepareRequestedReviewer();
      // Another identity keeps the original refusal.
      await expect(
        releaseControllerReviewer(
          controller,
          { scope, trial: trial.trial_id },
          {
            proof: kubernetesProofRecord({
              ...absence,
              identity: {
                namespace: launchOf(reviewer.intent).namespace,
                name: reviewer.intent.name,
                uid: randomUUID(),
                disk_uid: randomUUID(),
              },
            }),
            absent: true,
          },
        ),
      ).rejects.toMatchObject({ code: 'REVIEW_GRANT_STALE' });
      expect(
        await releaseControllerReviewer(controller, { scope, trial: trial.trial_id }, absent),
      ).toStrictEqual(proof);
      expect(
        (
          await admin.execute(
            sql`SELECT reviewer->'release_proof' AS proof FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
          )
        ).rows,
      ).toStrictEqual([{ proof }]);
      // The idempotent retry returns the recorded proof.
      expect(
        await releaseControllerReviewer(controller, { scope, trial: trial.trial_id }, absent),
      ).toStrictEqual(proof);
    });

    test('sibling reviews own independent actions through claim, resume and finish', async () => {
      const trial = await seed(randomUUID(), 'kubernetes_v1', 2);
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
    repetition,status,controller_id,controller_epoch,lease_expires_at,
    released_at,retention_state,checkpoint,capture)
    SELECT org_id,execution_id,${siblingTrialId},attempt,request_id,request_sha256,0,0,2,status,
    controller_id,controller_epoch,lease_expires_at,
    released_at,retention_state,checkpoint,capture
    FROM malm.attempts WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);
      await enqueueAutomaticReview(scope, { trial_id: siblingTrialId, attempt: trial.attempt });
      const otherController = randomUUID();
      const [first, duplicate, sibling] = await Promise.all([
        claimAutomaticJudge(
          controller,
          { scope, trial: trial.trial_id },
          { artifact: 'a'.repeat(64), admitting: true },
        ),
        claimAutomaticJudge(
          controller,
          { scope: { ...scope, controller_id: otherController }, trial: trial.trial_id },
          { artifact: 'b'.repeat(64), admitting: true },
        ),
        claimAutomaticJudge(
          controller,
          { scope, trial: siblingTrialId },
          { artifact: 'c'.repeat(64), admitting: true },
        ),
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
          await admin.execute(sql`SELECT trial_id,automatic_action->>'state' AS state FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} ORDER BY trial_id`)
        ).rows,
      ).toStrictEqual([
        { trial_id: trial.trial_id, state: 'requested' },
        { trial_id: siblingTrialId, state: 'claimed' },
      ]);
      await closeControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'failed');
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
          await admin.execute(sql`SELECT trial_id,automatic_action->>'automatic_trial_id' AS owner FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} ORDER BY trial_id`)
        ).rows,
      ).toStrictEqual([
        { trial_id: trial.trial_id, owner: null },
        { trial_id: siblingTrialId, owner: siblingTrialId },
      ]);
    });
  },
);
