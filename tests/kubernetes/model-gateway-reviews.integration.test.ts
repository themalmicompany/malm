import { describe, expect, test } from 'vitest';
import { randomBytes } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { bindControllerModelGrant } from '../../apps/api/src/evals/executions/controller/model-grant.ts';
import { sha256 } from '@malm/contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';

import {
  admin,
  controller,
  org,
  evaluation,
  received,
  call,
  useModelGateway,
} from './model-gateway.fixture.ts';
import { seed } from './model-gateway.seed.fixture.ts';

describe.skipIf(!dbUrl)('real controller gateway, SQL and TLS: review grants', () => {
  useModelGateway();

  test('a saved review calls only its persisted reviewer route, past the old call limit', async () => {
    const { scope, route } = await seed();
    const requestId = randomUUID();
    const nonce = randomBytes(32).toString('base64url');
    const actionScope = {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: scope.execution_id,
      request_id: requestId,
      controller_id: scope.controller_id,
      action_revision: 2,
    };
    const action = {
      protocol: 'controller_execution_action_v1',
      phase: 'saved',
      state: 'requested',
      scope: actionScope,
      lease_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const work = { action: 'judge', state: 'started', request_id: requestId, action_revision: 2 };
    // A saved review is its own request: supersede the current one, insert the
    // action request and make it the execution's live request.
    await admin.execute(
      sql`UPDATE malm.execution_requests SET superseded_at=clock_timestamp() WHERE org_id=${org} AND execution_id=${scope.execution_id} AND superseded_at IS NULL`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
        VALUES(${requestId},${scope.execution_id},${org},'review',${JSON.stringify(work)}::jsonb,'{}',${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`UPDATE malm.executions SET current_request_id=${requestId} WHERE org_id=${org} AND id=${scope.execution_id}`,
    );
    await admin.execute(
      sql`UPDATE malm.execution_states SET action=${JSON.stringify(action)}::jsonb WHERE org_id=${org} AND execution_id=${scope.execution_id}`,
    );
    const reviewer = {
      protocol: 'controller_saved_reviewer_v1',
      launch_requested: true,
      stop_proof: null,
      release_proof: null,
    };
    await admin.execute(
      sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,reviewer)
          VALUES(${org},${scope.execution_id},${requestId},${scope.trial_id},1,'review',${randomUUID()},'{}'::jsonb,'requested',${JSON.stringify(reviewer)}::jsonb)`,
    );
    const reviewGrant = {
      ...route,
      purpose: 'judge',
      request_id: requestId,
      controller_epoch: 2,
    };
    await admin.execute(
      sql`INSERT INTO malm.model_grants(nonce_sha256,org_id,execution_id,scope,expires_at)
          VALUES(${sha256(Buffer.from(nonce))},${org},${scope.execution_id},${JSON.stringify(reviewGrant)}::jsonb,clock_timestamp()+interval '1 minute')`,
    );

    const baseline = received;
    // A review may only use its own trial agent's route, never another served model.
    const wrongNonce = randomBytes(32).toString('base64url');
    await admin.execute(
      sql`INSERT INTO malm.model_grants(nonce_sha256,org_id,execution_id,scope,expires_at)
          VALUES(${sha256(Buffer.from(wrongNonce))},${org},${scope.execution_id},${JSON.stringify({
            ...reviewGrant,
            provider: 'deepseek',
            operation: 'chat-completions',
            model: 'deepseek-flash',
          })}::jsonb,clock_timestamp()+interval '1 minute')`,
    );
    expect((await call(wrongNonce, 'wrong reviewer route')).status).not.toBe(200);
    expect(received).toBe(baseline);
    for (let request = 1; request <= 17; request++) {
      expect((await call(nonce, 'saved review ' + String(request))).status).toBe(200);
    }
    expect(received - baseline).toBe(17);
  }, 60000);
  test('automatic reviews bind one grant and authorize each call from their own action', async () => {
    const { scope, route } = await seed();
    const reviewNonce = randomBytes(32).toString('base64url');
    const actionScope = {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: scope.execution_id,
      request_id: scope.request_id,
      controller_id: scope.controller_id,
      action_revision: 1,
    };
    const claimed = {
      protocol: 'controller_execution_action_v1',
      phase: 'saved',
      state: 'claimed',
      scope: actionScope,
      automatic_trial_id: scope.trial_id,
      artifact_sha256: 'a'.repeat(64),
      resources: {
        concurrency: 1,
        cpu_millis: 2500,
        memory_mib: 2816,
        disk_mib: 256,
        pids: 256,
        timeout_seconds: 0,
      },
      saved: { active: false },
      lease_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,automatic_action)
      VALUES(${org},${scope.execution_id},${scope.request_id},${scope.trial_id},1,'review',${randomUUID()},'{}'::jsonb,'queued',${JSON.stringify(claimed)}::jsonb)`);
    const reviewGrant = {
      ...route,
      purpose: 'judge' as const,
      request_id: scope.request_id,
      controller_epoch: 1,
    };
    await bindControllerModelGrant(controller, {
      scope: reviewGrant,
      nonceSha256: sha256(Buffer.from(reviewNonce)),
      create: true,
    });
    await expect(
      bindControllerModelGrant(controller, {
        scope: reviewGrant,
        nonceSha256: sha256(Buffer.from(randomBytes(32).toString('base64url'))),
        create: true,
      }),
    ).rejects.toThrow('Existing model grant cannot be bound again.');
    await bindControllerModelGrant(controller, {
      scope: reviewGrant,
      nonceSha256: sha256(Buffer.from(reviewNonce)),
      create: false,
    });
    expect(
      (
        await admin.execute(sql`SELECT count(*)::int AS count FROM malm.model_grants
          WHERE execution_id=${scope.execution_id} AND scope->>'purpose'='judge'`)
      ).rows,
    ).toStrictEqual([{ count: 1 }]);

    // A sibling review in the same execution binds its own grant.
    const siblingTrialId = 'scenario-0-coding-agent-0-repeat-2';
    await admin.execute(sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status)
      SELECT org_id,execution_id,${siblingTrialId},attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status
      FROM malm.attempts WHERE execution_id=${scope.execution_id} AND trial_id=${scope.trial_id}`);
    const secondReviewNonce = randomBytes(32).toString('base64url');
    await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,automatic_action)
      VALUES(${org},${scope.execution_id},${scope.request_id},${siblingTrialId},1,'review',${randomUUID()},'{}'::jsonb,'queued',${JSON.stringify({ ...claimed, automatic_trial_id: siblingTrialId })}::jsonb)`);
    const secondReviewGrant = { ...reviewGrant, trial_id: siblingTrialId };
    await bindControllerModelGrant(controller, {
      scope: secondReviewGrant,
      nonceSha256: sha256(Buffer.from(secondReviewNonce)),
      create: true,
    });
    await bindControllerModelGrant(controller, {
      scope: secondReviewGrant,
      nonceSha256: sha256(Buffer.from(secondReviewNonce)),
      create: false,
    });
    expect(
      (
        await admin.execute(sql`SELECT count(*)::int AS count FROM malm.model_grants
          WHERE execution_id=${scope.execution_id} AND scope->>'purpose'='judge'`)
      ).rows,
    ).toStrictEqual([{ count: 2 }]);

    const live = await seed();
    const liveNonce = randomBytes(32).toString('base64url');
    const liveAction = {
      ...claimed,
      state: 'requested',
      scope: {
        ...actionScope,
        execution_id: live.scope.execution_id,
        request_id: live.scope.request_id,
        controller_id: live.scope.controller_id,
      },
      automatic_trial_id: live.scope.trial_id,
    };
    const reviewer = {
      protocol: 'controller_saved_reviewer_v1',
      launch_requested: true,
      stop_proof: null,
      release_proof: null,
    };
    await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,reviewer,automatic_action)
      VALUES(${org},${live.scope.execution_id},${live.scope.request_id},${live.scope.trial_id},1,'review',${randomUUID()},'{}'::jsonb,'requested',${JSON.stringify(reviewer)}::jsonb,${JSON.stringify(liveAction)}::jsonb)`);
    const liveReviewGrant = {
      ...live.route,
      purpose: 'judge',
      request_id: live.scope.request_id,
      controller_epoch: 1,
    };
    const grant = (nonce: string, scopeValue: Record<string, unknown>) =>
      admin.execute(
        sql`INSERT INTO malm.model_grants(nonce_sha256,org_id,execution_id,scope,expires_at)
          VALUES(${sha256(Buffer.from(nonce))},${org},${live.scope.execution_id},${JSON.stringify(scopeValue)}::jsonb,clock_timestamp()+interval '1 minute')`,
      );
    await grant(liveNonce, liveReviewGrant);
    expect((await call(liveNonce, 'owned review call')).status).toBe(200);
    await admin.execute(
      sql`UPDATE malm.trial_actions SET automatic_action=jsonb_set(automatic_action,'{lease_expires_at}',to_jsonb(${new Date(Date.now() - 60000).toISOString()}::text)) WHERE execution_id=${live.scope.execution_id} AND trial_id=${live.scope.trial_id}`,
    );
    expect((await call(liveNonce, 'expired review call')).status).toBe(403);
    await admin.execute(
      sql`UPDATE malm.trial_actions SET automatic_action=jsonb_set(automatic_action,'{lease_expires_at}',to_jsonb(${new Date(Date.now() + 60000).toISOString()}::text)) WHERE execution_id=${live.scope.execution_id} AND trial_id=${live.scope.trial_id}`,
    );
    const siblingNonce = randomBytes(32).toString('base64url');
    await grant(siblingNonce, {
      ...liveReviewGrant,
      trial_id: 'scenario-0-coding-agent-0-repeat-2',
    });
    expect((await call(siblingNonce, 'sibling review call')).status).toBe(403);
    const liveGrant = async (scopeValue: Record<string, unknown>) => {
      await admin.execute(
        sql`DELETE FROM malm.model_grants WHERE nonce_sha256=${sha256(Buffer.from(liveNonce))}`,
      );
      await grant(liveNonce, scopeValue);
    };
    await liveGrant({ ...liveReviewGrant, controller_epoch: 2 });
    expect((await call(liveNonce, 'stale epoch review call')).status).toBe(403);
    await liveGrant(liveReviewGrant);
    expect((await call(liveNonce, 'renewed review call')).status).toBe(200);
  }, 60000);
});
