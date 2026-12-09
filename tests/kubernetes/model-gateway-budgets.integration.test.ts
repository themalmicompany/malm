import { describe, expect, test } from 'vitest';
import { randomBytes } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { bindControllerModelGrant } from '../../apps/api/src/evals/executions/controller/model-grant.ts';
import { sha256 } from '@malm/contracts';
import { modelBudgetSchema } from '../../apps/api/src/evals/model-gateway/gateway.schema.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';

import {
  admin,
  controller,
  redis,
  org,
  evaluation,
  received,
  call,
  budget,
  waitSettled,
  redisUrl,
  useModelGateway,
} from './model-gateway.fixture.ts';
import { seed } from './model-gateway.seed.fixture.ts';

describe.skipIf(!dbUrl || !redisUrl)(
  'real controller gateway, SQL, Redis and TLS: budgets and review allocations',
  () => {
    useModelGateway();

    test('uncapped tasks cross the previous model ceilings and still reject replay', async () => {
      const baseline = received;
      const fresh = await seed(org, evaluation, { calls: 0, tokens: 0 });
      const input = 'x'.repeat(128 * 1024);
      for (let index = 0; index < 17; index++) {
        expect(await call(fresh.nonce, `${String(index)} ${input}`)).toStrictEqual({
          status: 200,
          body: '{"id":"finite-response","output":[]}',
        });
        await waitSettled(fresh.scope.execution_id);
      }
      const saved = modelBudgetSchema.parse(await budget(fresh.scope.execution_id));
      expect({ calls: saved.calls, tokens: saved.tokens }).toStrictEqual({ calls: 0, tokens: 0 });
      expect((await call(fresh.nonce, `0 ${input}`)).status).toBe(503);
      expect(received - baseline).toBe(17);
    }, 60000);

    test('saved reviews continue past the old call limit with exhausted counters', async () => {
      const { scope, route } = await seed();
      const requestId = randomUUID();
      const nonce = randomBytes(32).toString('base64url');
      const allocation = randomUUID();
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
      const allowance = { calls: 0, tokens: 0, allocation: { id: allocation, state: 'pending' } };
      await admin.execute(
        sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,reviewer,model_budget)
          VALUES(${org},${scope.execution_id},${requestId},${scope.trial_id},1,'review',${randomUUID()},'{}'::jsonb,'requested',${JSON.stringify(reviewer)}::jsonb,${JSON.stringify(allowance)}::jsonb)`,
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
      // A review may only use the reviewer route persisted at submission.
      await admin.execute(
        sql`UPDATE malm.executions SET review_agents=${JSON.stringify([{ kind: 'opencode', model: 'deepseek/deepseek-flash', auth: { kind: 'api-key', key_env: 'DEEPSEEK_API_KEY' } }])}::jsonb WHERE org_id=${org} AND id=${scope.execution_id}`,
      );
      expect((await call(nonce, 'wrong reviewer route')).status).not.toBe(200);
      expect(received).toBe(baseline);
      await admin.execute(
        sql`UPDATE malm.executions SET review_agents=config->'agents' WHERE org_id=${org} AND id=${scope.execution_id}`,
      );
      const key = 'malm:model:allocation:' + allocation;
      const reviewSettled = async () => {
        const [row] = (
          await admin.execute(sql`SELECT model_budget ? 'in_flight' AS pending
        FROM malm.trial_actions WHERE execution_id=${scope.execution_id} AND request_id=${requestId}`)
        ).rows;
        return row?.['pending'] === false;
      };
      expect((await call(nonce, 'first saved review')).status).toBe(200);
      await expect.poll(reviewSettled).toBe(true);
      expect(await redis.hmget(key, 'calls', 'tokens')).toStrictEqual(['0', '0']);
      for (let request = 2; request <= 17; request++) {
        expect((await call(nonce, 'saved review ' + String(request))).status).toBe(200);
        await expect.poll(reviewSettled).toBe(true);
      }
      expect(await redis.hmget(key, 'calls', 'tokens')).toStrictEqual(['0', '0']);
      expect(received - baseline).toBe(17);
      expect((await call(nonce, 'saved review 17')).status).toBe(403);
    }, 60000);
    test('automatic reviews bind one allocation and authorize each call from their own action', async () => {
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
          model_calls: 0,
          model_tokens: 0,
        },
        saved: { active: false },
        lease_expires_at: new Date(Date.now() + 60000).toISOString(),
      };
      await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,model_budget,automatic_action)
      VALUES(${org},${scope.execution_id},${scope.request_id},${scope.trial_id},1,'review',${randomUUID()},'{}'::jsonb,'queued','{"calls":0,"tokens":0}'::jsonb,${JSON.stringify(claimed)}::jsonb)`);
      const reviewGrant = {
        ...route,
        purpose: 'judge' as const,
        request_id: scope.request_id,
        controller_epoch: 1,
      };
      const allowance = async () =>
        (
          await admin.execute(
            sql`SELECT model_budget FROM malm.trial_actions WHERE execution_id=${scope.execution_id} AND trial_id=${scope.trial_id}`,
          )
        ).rows[0]?.['model_budget'];
      await bindControllerModelGrant(controller, {
        scope: reviewGrant,
        nonceSha256: sha256(Buffer.from(reviewNonce)),
        create: true,
      });
      const allocated = modelBudgetSchema.parse(await allowance());
      expect(allocated.allocation).toMatchObject({ state: 'pending' });
      await expect(
        bindControllerModelGrant(controller, {
          scope: reviewGrant,
          nonceSha256: sha256(Buffer.from(randomBytes(32).toString('base64url'))),
          create: true,
        }),
      ).rejects.toThrow('Existing model allowance cannot be allocated again.');
      await bindControllerModelGrant(controller, {
        scope: reviewGrant,
        nonceSha256: sha256(Buffer.from(reviewNonce)),
        create: false,
      });
      expect(modelBudgetSchema.parse(await allowance()).allocation?.id).toBe(
        allocated.allocation?.id,
      );
      expect(
        (
          await admin.execute(sql`SELECT count(*)::int AS count FROM malm.model_grants
          WHERE execution_id=${scope.execution_id} AND scope->>'purpose'='judge'`)
        ).rows,
      ).toStrictEqual([{ count: 1 }]);

      // A sibling review in the same execution keeps its own allocation; neither can replace the other.
      const siblingTrialId = 'scenario-0-coding-agent-0-repeat-2';
      await admin.execute(sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget)
      SELECT org_id,execution_id,${siblingTrialId},attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget
      FROM malm.attempts WHERE execution_id=${scope.execution_id} AND trial_id=${scope.trial_id}`);
      const secondReviewNonce = randomBytes(32).toString('base64url');
      await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,model_budget,automatic_action)
      VALUES(${org},${scope.execution_id},${scope.request_id},${siblingTrialId},1,'review',${randomUUID()},'{}'::jsonb,'queued','{"calls":0,"tokens":0}'::jsonb,${JSON.stringify({ ...claimed, automatic_trial_id: siblingTrialId })}::jsonb)`);
      const secondReviewGrant = { ...reviewGrant, trial_id: siblingTrialId };
      await bindControllerModelGrant(controller, {
        scope: secondReviewGrant,
        nonceSha256: sha256(Buffer.from(secondReviewNonce)),
        create: true,
      });
      const siblingAllowance = async () =>
        (
          await admin.execute(
            sql`SELECT model_budget FROM malm.trial_actions WHERE execution_id=${scope.execution_id} AND trial_id=${siblingTrialId}`,
          )
        ).rows[0]?.['model_budget'];
      const siblingAllocated = modelBudgetSchema.parse(await siblingAllowance());
      expect.assert(siblingAllocated.allocation);
      expect(siblingAllocated.allocation.id).not.toBe(allocated.allocation?.id);
      expect(modelBudgetSchema.parse(await allowance()).allocation?.id).toBe(
        allocated.allocation?.id,
      );
      await bindControllerModelGrant(controller, {
        scope: secondReviewGrant,
        nonceSha256: sha256(Buffer.from(secondReviewNonce)),
        create: false,
      });
      expect(modelBudgetSchema.parse(await siblingAllowance()).allocation?.id).toBe(
        siblingAllocated.allocation.id,
      );
      expect(
        (
          await admin.execute(sql`SELECT count(*)::int AS count FROM malm.model_grants
          WHERE execution_id=${scope.execution_id} AND scope->>'purpose'='judge'`)
        ).rows,
      ).toStrictEqual([{ count: 2 }]);

      const live = await seed();
      const liveNonce = randomBytes(32).toString('base64url');
      const allocationId = randomUUID();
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
      await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,reviewer,model_budget,automatic_action)
      VALUES(${org},${live.scope.execution_id},${live.scope.request_id},${live.scope.trial_id},1,'review',${randomUUID()},'{}'::jsonb,'requested',${JSON.stringify(reviewer)}::jsonb,${JSON.stringify({ calls: 0, tokens: 0, allocation: { id: allocationId, state: 'pending' } })}::jsonb,${JSON.stringify(liveAction)}::jsonb)`);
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
  },
);
