import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import {
  controllerSavedReviewerSchema,
  controllerSavedTrialHeadSchema,
  kubernetesReviewerResources,
} from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  claimAutomaticJudge,
  markAutomaticJudgeUncertain,
  renewAutomaticJudge,
} from '../../apps/api/src/evals/executions/controller/actions/automatic-judge.ts';
import {
  commitControllerSavedGrade,
  grantControllerSavedGrade,
  grantControllerSavedTransfer,
  recoverControllerSavedGrade,
  recoverControllerSavedTransfer,
} from '../../apps/api/src/evals/executions/controller/actions/saved-grade.ts';
import {
  grantControllerReviewerLaunch,
  pinControllerReviewer,
  recordControllerReviewerSandbox,
  requestControllerReviewerPlacement,
} from '../../apps/api/src/evals/executions/controller/actions/reviewer.ts';
import {
  kubernetesIntentRecord,
  kubernetesSandboxRecord,
  launchOf,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import {
  useControllerDatabase,
  org,
  evaluation,
  admin,
  controller,
  seed,
  enqueueAutomaticReview,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)('controller ownership on actual isolated PostgreSQL: review grades', () => {
  useControllerDatabase();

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
    const timing = async () => {
      const [row] = (
        await admin.execute(
          sql`SELECT claimed_at,launch_granted_at,committed_at AS grade_committed_at FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`,
        )
      ).rows;
      expect.assert(row);
      return row;
    };
    expect(await timing()).toStrictEqual({
      claimed_at: null,
      launch_granted_at: null,
      grade_committed_at: null,
    });
    const action = await claimAutomaticJudge(
      controller,
      { scope, trial: trial.trial_id },
      { artifact: 'a'.repeat(64), admitting: true },
    );
    expect.assert(action);
    const claimed = await timing();
    expect(claimed['claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(claimed).toStrictEqual({
      claimed_at: claimed['claimed_at'],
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
    expect(await timing()).toStrictEqual(claimed);
    expect(
      await grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'b'.repeat(64)),
    ).toBe(true);
    expect(await timing()).toStrictEqual(claimed);
    expect(await requestControllerReviewerPlacement(controller, scope, trial.trial_id)).toBe(true);
    await recordControllerReviewerSandbox(
      controller,
      { scope, trial: trial.trial_id },
      kubernetesSandboxRecord(
        {
          namespace: launchOf(reviewer.intent).namespace,
          name: reviewer.intent.name,
          uid: randomUUID(),
          disk_uid: randomUUID(),
          node_name: 'malm-k3s-a',
          node_uid: randomUUID(),
          volume_uid: randomUUID(),
        },
        intentId,
      ),
    );
    expect(await timing()).toStrictEqual(claimed);
    expect(await grantControllerReviewerLaunch(controller, scope, trial.trial_id)).toBe(true);
    const launched = await timing();
    expect(launched['launch_granted_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(launched).toStrictEqual({
      claimed_at: claimed['claimed_at'],
      launch_granted_at: launched['launch_granted_at'],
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
    expect(committed['grade_committed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(committed).toStrictEqual({
      claimed_at: claimed['claimed_at'],
      launch_granted_at: launched['launch_granted_at'],
      grade_committed_at: committed['grade_committed_at'],
    });
    await commitControllerSavedGrade(controller, scope, head);
    expect(await timing()).toStrictEqual(committed);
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
      { scope, trial: trial.trial_id },
      { artifact: 'a'.repeat(64), admitting: true },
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
    expect(
      await grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, invocation),
    ).toBe(true);
    await expect(
      recoverControllerSavedTransfer(
        controller,
        { scope, trial: trial.trial_id },
        { invocation, bytes: 64, operations: 1 },
      ),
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
      grantControllerSavedTransfer(
        controller,
        { scope, trial: trial.trial_id },
        { bytes: 64, operations: 1 },
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      recoverControllerSavedTransfer(
        controller,
        { scope, trial: 'scenario-0-coding-agent-0-repeat-2' },
        { invocation, bytes: 64, operations: 1 },
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      recoverControllerSavedTransfer(
        controller,
        { scope, trial: trial.trial_id },
        { invocation: 'c'.repeat(64), bytes: 64, operations: 1 },
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await recoverControllerSavedTransfer(
      controller,
      { scope, trial: trial.trial_id },
      { invocation, bytes: 64, operations: 1 },
    );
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
      grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, invocation),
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
      recoverControllerSavedGrade(controller, scope, { head, invocation: 'c'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      recoverControllerSavedGrade(controller, scope, { head: { ...head, attempt: 2 }, invocation }),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await expect(
      recoverControllerSavedGrade(controller, scope, {
        head: { ...head, source_sha256: 'f'.repeat(64) },
        invocation,
      }),
    ).rejects.toMatchObject({ code: 'EXECUTION_OWNERSHIP_STALE' });
    await recoverControllerSavedGrade(controller, scope, { head, invocation });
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
    await recoverControllerSavedGrade(controller, scope, { head, invocation });
    expect(await timing()).toStrictEqual(recoveredTiming);
  });
});
