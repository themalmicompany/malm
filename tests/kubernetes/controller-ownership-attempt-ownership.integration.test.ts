import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { assertRestrictedRole } from '../../apps/api/src/database/connection.ts';
import { checkRuntimeRole, inOrganization } from '../../apps/api/src/database/client.ts';
import { readSavedReplay } from '../../apps/api/src/evals/executions/saved/admission.ts';
import {
  claimTrialAttempt,
  pinTrialLaunch,
  recordTrialSandbox,
  renewTrialLease,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { expireControllerAttempts } from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import {
  kubernetesIntentRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { toJsonValue } from '@malm/contracts';
import { controllerSavedIdentity } from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { pendingControllerReports } from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import { claimAutomaticJudge } from '../../apps/api/src/evals/executions/controller/actions/automatic-judge.ts';
import { finishControllerSavedAction } from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import { closeControllerSavedGrade } from '../../apps/api/src/evals/executions/controller/actions/saved-grade.ts';

import {
  useControllerDatabase,
  org,
  evaluation,
  admin,
  controller,
  api,
  seed,
  enqueueAutomaticReview,
  intent,
  own,
  cancel,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: attempt ownership',
  () => {
    useControllerDatabase();

    test('restricted roles cannot cross protocol or schema boundaries', async () => {
      await assertRestrictedRole(controller, 'malm_controller');
      await expect(assertRestrictedRole(admin, 'malm_controller')).rejects.toThrow(
        'restricted database role',
      );
      const claim = await seed(randomUUID(), 'kubernetes_v1');
      for (const statement of [
        sql`SELECT * FROM auth."user"`,
        sql`CREATE TABLE malm.forbidden(id text)`,
        sql`CREATE ROLE malm_forbidden_role`,
      ]) {
        await expect(controller.execute(statement)).rejects.toMatchObject({
          cause: { code: '42501' },
        });
      }
      await expect(
        inOrganization(api, { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org }, (tx) =>
          readSavedReplay(
            'judge',
            tx,
            org,
            evaluation,
            claim.execution_id,
            randomUUID(),
            'd'.repeat(64),
          ),
        ),
      ).resolves.toBeNull();
      await expect(
        inOrganization(api, { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org }, (tx) =>
          readSavedReplay(
            'rerun',
            tx,
            org,
            evaluation,
            claim.execution_id,
            randomUUID(),
            'd'.repeat(64),
          ),
        ),
      ).resolves.toBeNull();
      await expect(
        api.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${claim.org_id}, true)`);
          await tx.execute(sql`UPDATE malm.trial_actions SET kind='grade'`);
        }),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(
        controller.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${claim.org_id}, true)`);
          await tx.execute(sql`DELETE FROM malm.trial_actions`);
        }),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
    });

    test('two actual connections claim once; wrong org, owner and epoch cannot mutate', async () => {
      const claim = await seed(randomUUID(), 'kubernetes_v1');
      const ids = [claim.controller_id, randomUUID()];
      const claims = await Promise.all(
        ids.map((controller_id) => claimTrialAttempt(controller, { ...claim, controller_id })),
      );
      expect(claims.filter(Boolean)).toHaveLength(1);
      const scope = claims.find((value) => value !== null);
      expect.assert(scope);
      expect(ids).toContain(scope.controller_id);
      expect(scope).toStrictEqual({
        ...claim,
        controller_id: scope.controller_id,
        controller_epoch: 1,
      });
      for (const wrong of [
        { org_id: randomUUID() },
        { controller_id: randomUUID() },
        { controller_epoch: 2 },
      ]) {
        await expect(
          pinTrialLaunch(controller, { ...scope, ...wrong }, kubernetesIntentRecord(intent())),
        ).rejects.toMatchObject({ code: 'TRIAL_SCOPE_STALE' });
      }
      expect(
        (
          await admin.execute(
            sql`SELECT controller_id,controller_epoch,retention_state,launch_intent FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows,
      ).toStrictEqual([
        {
          controller_id: scope.controller_id,
          controller_epoch: 1,
          retention_state: 'reserved',
          launch_intent: null,
        },
      ]);
    });

    test('frozen intent and observed pod UID cannot change; late node binding can be recorded', async () => {
      const scope = await own();
      const launch = intent();
      const pinned = kubernetesIntentRecord(launch);
      expect(await pinTrialLaunch(controller, scope, pinned)).toStrictEqual(pinned);
      expect(await pinTrialLaunch(controller, scope, pinned)).toStrictEqual(pinned);
      await expect(
        pinTrialLaunch(controller, scope, kubernetesIntentRecord(intent())),
      ).rejects.toMatchObject({
        code: 'ATTEMPT_LAUNCH_CONFLICT',
      });
      const identity = {
        namespace: launch.namespace,
        name: launch.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
      };
      const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
      expect(await recordTrialSandbox(controller, scope, sandbox)).toStrictEqual(sandbox);
      const placed = kubernetesSandboxRecord(
        {
          ...identity,
          node_name: 'malm-k3s-a',
          node_uid: randomUUID(),
          volume_uid: randomUUID(),
        },
        launch.intent_id,
      );
      expect(await recordTrialSandbox(controller, scope, placed)).toStrictEqual(placed);
      await expect(
        recordTrialSandbox(controller, scope, { ...placed, id: randomUUID() }),
      ).rejects.toMatchObject({ code: 'ATTEMPT_RUNTIME_CONFLICT' });
      await expect(recordTrialSandbox(controller, scope, sandbox)).rejects.toMatchObject({
        code: 'ATTEMPT_RUNTIME_CONFLICT',
      });
    });

    test('cancellation before launch closes the gate and holds all attempt reservations', async () => {
      const scope = await own();
      await cancel(scope);
      await expect(
        pinTrialLaunch(controller, scope, kubernetesIntentRecord(intent())),
      ).rejects.toMatchObject({
        code: 'ATTEMPT_NOT_STARTABLE',
      });
      expect(
        (
          await admin.execute(
            sql`SELECT e.status,e.cancel_requested_at IS NOT NULL AS cancelled,a.controller_id,a.retention_state,a.released_at,a.launch_intent FROM malm.executions e JOIN malm.attempts a ON a.execution_id=e.id WHERE e.id=${scope.execution_id}`,
          )
        ).rows,
      ).toStrictEqual([
        {
          status: 'stopping',
          cancelled: true,
          controller_id: scope.controller_id,
          retention_state: 'reserved',
          released_at: null,
          launch_intent: null,
        },
      ]);
    });

    test('cancelled executions drain queued sibling reviews one claim at a time', async () => {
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
    repetition,status,controller_id,controller_epoch,lease_expires_at,
    released_at,retention_state,checkpoint,capture)
    SELECT org_id,execution_id,${siblingTrialId},attempt,request_id,request_sha256,0,0,2,status,
    controller_id,controller_epoch,lease_expires_at,
    released_at,retention_state,checkpoint,capture
    FROM malm.attempts WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`);
      await enqueueAutomaticReview(scope, { trial_id: siblingTrialId, attempt: trial.attempt });
      await cancel(scope);
      const states = async () =>
        (
          await admin.execute(sql`SELECT trial_id,state FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id} ORDER BY trial_id`)
        ).rows;
      expect(await states()).toStrictEqual([
        { trial_id: trial.trial_id, state: 'queued' },
        { trial_id: siblingTrialId, state: 'queued' },
      ]);
      const drained = await claimAutomaticJudge(
        controller,
        { scope, trial: trial.trial_id },
        { artifact: 'a'.repeat(64), admitting: true },
      );
      expect.assert(drained);
      await closeControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'cancelled');
      const unit = controllerSavedIdentity(drained).unit;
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
      expect(await states()).toStrictEqual([
        { trial_id: trial.trial_id, state: 'cancelled' },
        { trial_id: siblingTrialId, state: 'queued' },
      ]);
      expect(
        (await pendingControllerReports(controller, scope.controller_id)).some(
          ({ execution_id }) => execution_id === scope.execution_id,
        ),
      ).toBe(false);
      const other = await seed(randomUUID(), 'kubernetes_v1');
      await admin.execute(sql`UPDATE malm.executions
    SET status='running',
      config=jsonb_set(config,'{scenarios,0,expectations}', '[{"id":"outcome","text":"Check the task result."}]'::jsonb)
    WHERE id=${other.execution_id}`);
      await admin.execute(sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp(),
    retention_state='released',controller_id=${other.controller_id},controller_epoch=1,
    lease_expires_at=clock_timestamp(),checkpoint=${toJsonValue(checkpoint)}::jsonb,
    capture=${toJsonValue(capture)}::jsonb WHERE execution_id=${other.execution_id}`);
      await enqueueAutomaticReview(other, { trial_id: other.trial_id, attempt: other.attempt });
      expect(
        await claimAutomaticJudge(
          controller,
          {
            scope: {
              org_id: other.org_id,
              evaluation_id: evaluation,
              execution_id: other.execution_id,
              request_id: other.request_id,
              controller_id: other.controller_id,
              action_revision: 1,
            },
            trial: other.trial_id,
          },
          { artifact: 'b'.repeat(64), admitting: true },
        ),
      ).toMatchObject({ automatic_trial_id: other.trial_id });
      const siblingDrained = await claimAutomaticJudge(
        controller,
        { scope, trial: siblingTrialId },
        { artifact: 'c'.repeat(64), admitting: true },
      );
      expect.assert(siblingDrained);
      await closeControllerSavedGrade(controller, { scope, trial: siblingTrialId }, 'cancelled');
      expect(await states()).toStrictEqual([
        { trial_id: trial.trial_id, state: 'cancelled' },
        { trial_id: siblingTrialId, state: 'cancelled' },
      ]);
    });

    test('expiry records uncertainty without clearing identity, release or permission to replay', async () => {
      const scope = await own();
      const launch = kubernetesIntentRecord(intent());
      await pinTrialLaunch(controller, scope, launch);
      await admin.execute(
        sql`UPDATE malm.attempts SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE execution_id=${scope.execution_id}`,
      );
      expect(await renewTrialLease(controller, scope)).toBe(false);
      expect(await expireControllerAttempts(controller)).toStrictEqual([
        { execution_id: scope.execution_id, trial_id: scope.trial_id, attempt: scope.attempt },
      ]);
      await expect(pinTrialLaunch(controller, scope, launch)).rejects.toMatchObject({
        code: 'ATTEMPT_NOT_STARTABLE',
      });
      expect(
        await claimTrialAttempt(controller, {
          org_id: scope.org_id,
          execution_id: scope.execution_id,
          trial_id: scope.trial_id,
          attempt: scope.attempt,
          request_id: scope.request_id,
          controller_id: randomUUID(),
        }),
      ).toBeNull();
      expect(
        (
          await admin.execute(
            sql`SELECT controller_id,controller_epoch,status,retention_state,released_at,launch_intent FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows,
      ).toStrictEqual([
        {
          controller_id: scope.controller_id,
          controller_epoch: scope.controller_epoch,
          status: 'unknown',
          retention_state: 'held',
          released_at: null,
          launch_intent: launch,
        },
      ]);
    });

    test('forces RLS on every tenant table and names one that loses it', async () => {
      const coverage = await admin.execute(sql`
    SELECT
      (SELECT count(*) FROM pg_class c WHERE c.relnamespace='malm'::regnamespace AND c.relkind='r'
        AND c.relname NOT IN ('model_prices','model_price_syncs')
        AND NOT (c.relrowsecurity AND c.relforcerowsecurity))::int AS unprotected,
      (SELECT count(*) FROM pg_class c WHERE c.relnamespace='malm'::regnamespace AND c.relkind='r'
        AND c.relname IN ('model_prices','model_price_syncs')
        AND c.relrowsecurity)::int AS price_catalog_with_rls
  `);
      expect(coverage.rows).toStrictEqual([{ unprotected: 0, price_catalog_with_rls: 0 }]);
      await checkRuntimeRole(api);
      await admin.execute(sql`ALTER TABLE malm.report_timings NO FORCE ROW LEVEL SECURITY`);
      try {
        await expect(checkRuntimeRole(api)).rejects.toThrow('report_timings');
      } finally {
        await admin.execute(sql`ALTER TABLE malm.report_timings FORCE ROW LEVEL SECURITY`);
      }
      await checkRuntimeRole(api);
    });
  },
);
