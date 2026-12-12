import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerSavedIdentity,
  controllerSavedReviewerSchema,
  kubernetesReviewerResources,
} from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { claimAutomaticJudge } from '../../apps/api/src/evals/executions/controller/actions/automatic-judge.ts';
import {
  readControllerSavedWork,
  resumeControllerSavedAction,
} from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import {
  grantControllerSavedGrade,
  grantControllerSavedTransfer,
} from '../../apps/api/src/evals/executions/controller/actions/saved-grade.ts';
import {
  grantControllerReviewerLaunch,
  pinControllerReviewer,
  recordControllerReviewerSandbox,
  releaseControllerReviewer,
  requestControllerReviewerPlacement,
  stopControllerReviewer,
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
  resources,
  seed,
  enqueueAutomaticReview,
} from './controller-ownership.fixture.ts';

/** A released attempt with a queued automatic review, not yet claimed. */
const queuedReview = async () => {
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
  return { trial, scope };
};

const claimedReview = async () => {
  const { trial, scope } = await queuedReview();
  const action = await claimAutomaticJudge(
    controller,
    { scope, trial: trial.trial_id },
    { artifact: 'a'.repeat(64), admitting: true },
  );
  expect.assert(action);
  return { trial, scope, action };
};

type Review = Awaited<ReturnType<typeof claimedReview>>;

const setAutomaticAction = ({ scope, trial }: Review, change: string) =>
  admin.execute(sql`UPDATE malm.trial_actions SET automatic_action=${sql.raw(change)}
    WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);

const automaticState = async ({ scope, trial }: Review) =>
  (
    await admin.execute(sql`SELECT automatic_action->>'state' AS state FROM malm.trial_actions
    WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
  ).rows;

const reviewerFor = async ({ scope, trial }: Review) => {
  const saved = (
    await admin.execute(
      sql`SELECT grade_id AS grade_id FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
    )
  ).rows[0];
  expect.assert(saved);
  const gradeId = String(saved['grade_id']);
  const intentId = randomUUID();
  const image = 'fixture@sha256:' + 'f'.repeat(64);
  return controllerSavedReviewerSchema.parse({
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
};

const stale = { code: 'EXECUTION_OWNERSHIP_STALE' };
const reviewerStale = { code: 'REVIEW_GRANT_STALE' };

describe.skipIf(!dbUrl)('controller ownership on actual isolated PostgreSQL: saved guards', () => {
  useControllerDatabase();

  test('a claimed review keeps its state, bounds transfers and refuses foreign or unsaved actions', async () => {
    const review = await claimedReview();
    const { trial, scope, action } = review;
    const unit = controllerSavedIdentity(action).unit;
    // Only an unknown action resumes; a live claim is left as it is.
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
    expect(await automaticState(review)).toStrictEqual([{ state: 'claimed' }]);

    await setAutomaticAction(review, `automatic_action-'saved'`);
    await expect(readControllerSavedWork(controller, scope, trial.trial_id)).rejects.toMatchObject(
      stale,
    );
    await setAutomaticAction(review, `jsonb_set(automatic_action,'{saved}','{"active":false}')`);

    await expect(
      grantControllerSavedTransfer(
        controller,
        { scope, trial: trial.trial_id },
        { bytes: 10, operations: 4 },
      ),
    ).rejects.toMatchObject(stale);

    const sibling = trial.trial_id.replace('repeat-1', 'repeat-2');
    await setAutomaticAction(
      review,
      `jsonb_set(automatic_action,'{automatic_trial_id}','"${sibling}"')`,
    );
    await expect(
      grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'b'.repeat(64)),
    ).rejects.toMatchObject(stale);
    await setAutomaticAction(
      review,
      `jsonb_set(automatic_action,'{automatic_trial_id}','"${trial.trial_id}"')`,
    );

    await grantControllerSavedTransfer(
      controller,
      { scope, trial: trial.trial_id },
      { bytes: 10, operations: 3 },
    );
    expect(
      await grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'b'.repeat(64)),
    ).toBe(true);
    // A review that already left the queue cannot pin a first reviewer.
    await expect(
      pinControllerReviewer(
        controller,
        { scope, trial: trial.trial_id },
        await reviewerFor(review),
      ),
    ).rejects.toMatchObject(reviewerStale);
  });

  test('a reviewer launches only with its volume and releases only after its verified output', async () => {
    const review = await claimedReview();
    const { trial, scope } = review;
    const reviewer = await reviewerFor(review);
    await pinControllerReviewer(controller, { scope, trial: trial.trial_id }, reviewer);
    expect(
      await grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'b'.repeat(64)),
    ).toBe(true);
    expect(await requestControllerReviewerPlacement(controller, scope, trial.trial_id)).toBe(true);
    const launch = launchOf(reviewer.intent);
    const placed = {
      namespace: launch.namespace,
      name: launch.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
      node_name: 'malm-k3s-a',
      node_uid: randomUUID(),
    };
    await recordControllerReviewerSandbox(
      controller,
      { scope, trial: trial.trial_id },
      kubernetesSandboxRecord(placed, launch.intent_id),
    );
    await expect(
      grantControllerReviewerLaunch(controller, scope, trial.trial_id),
    ).rejects.toMatchObject(reviewerStale);
    const identity = { ...placed, volume_uid: randomUUID() };
    await recordControllerReviewerSandbox(
      controller,
      { scope, trial: trial.trial_id },
      kubernetesSandboxRecord(identity, launch.intent_id),
    );
    expect(await grantControllerReviewerLaunch(controller, scope, trial.trial_id)).toBe(true);
    await stopControllerReviewer(
      controller,
      { scope, trial: trial.trial_id },
      kubernetesProofRecord({
        identity,
        node_runtime_absent: true,
        observed_at: new Date().toISOString(),
      }),
    );
    // The stopped reviewer's review is still requested, so its output is not verified.
    await expect(
      releaseControllerReviewer(
        controller,
        { scope, trial: trial.trial_id },
        {
          proof: kubernetesProofRecord({
            identity,
            acknowledgement_sha256: 'e'.repeat(64),
            workspace_absent: true,
            observed_at: new Date().toISOString(),
          }),
          acknowledgementSha256: 'e'.repeat(64),
        },
      ),
    ).rejects.toMatchObject(reviewerStale);
    // Without an acknowledgement its output is abandoned only once the review is closed.
    await expect(
      releaseControllerReviewer(
        controller,
        { scope, trial: trial.trial_id },
        {
          proof: kubernetesProofRecord({
            identity,
            workspace_absent: true,
            observed_at: new Date().toISOString(),
          }),
          acknowledgementSha256: null,
        },
      ),
    ).rejects.toMatchObject(reviewerStale);
  });

  test('an automatic review is not claimed while its execution reports', async () => {
    const { trial, scope } = await queuedReview();
    const report = controllerExecutionActionSchema.parse({
      protocol: 'controller_execution_action_v1',
      scope,
      phase: 'report',
      state: 'claimed',
      artifact_sha256: 'b'.repeat(64),
      resources,
      lease_expires_at: new Date(Date.now() + 120000).toISOString(),
      report: {
        before_ordinal: 1,
        head: null,
        final_checkpoint: null,
        entries: 0,
        bytes: 0,
        operations: 0,
        inflight: null,
      },
    });
    await admin.execute(sql`UPDATE malm.execution_states SET action=${toJsonValue(report)}::jsonb
      WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`);
    expect(
      await claimAutomaticJudge(
        controller,
        { scope, trial: trial.trial_id },
        { artifact: 'a'.repeat(64), admitting: true },
      ),
    ).toBeNull();
    await admin.execute(sql`UPDATE malm.execution_states SET action=NULL
      WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`);
    expect(
      await claimAutomaticJudge(
        controller,
        { scope, trial: trial.trial_id },
        { artifact: 'a'.repeat(64), admitting: true },
      ),
    ).toMatchObject({ automatic_trial_id: trial.trial_id, state: 'claimed' });
  });
});
