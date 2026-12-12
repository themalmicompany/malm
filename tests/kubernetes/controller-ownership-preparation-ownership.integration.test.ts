import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import {
  claimTrialAttempt,
  pinTrialLaunch,
  recordTrialSandbox,
  grantTrialStart,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { releaseUnstartedTrial } from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import {
  kubernetesIntentRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { type ControllerScope } from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  renewControllerAction,
  markControllerActionUncertain,
  pendingControllerActionRecoveries,
} from '../../apps/api/src/evals/executions/controller/actions/ownership.ts';
import {
  claimControllerPreparation,
  requestControllerPreparation,
} from '../../apps/api/src/evals/executions/controller/actions/preparation.ts';

import {
  useControllerDatabase,
  evaluation,
  resources,
  admin,
  controller,
  api,
  seed,
  intent,
  own,
  cancel,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: preparation ownership',
  () => {
    useControllerDatabase();

    test('competing preparation owners grant once and uncertainty cannot reset their launch', async () => {
      const seeded = await seed(randomUUID(), 'kubernetes_v1');
      const scope = {
        org_id: seeded.org_id,
        evaluation_id: evaluation,
        execution_id: seeded.execution_id,
        request_id: seeded.request_id,
        controller_id: seeded.controller_id,
        action_revision: 1,
      };
      const claims = await Promise.all([
        claimControllerPreparation(controller, scope, { artifact: 'b'.repeat(64), resources }),
        claimControllerPreparation(
          controller,
          { ...scope, controller_id: randomUUID() },
          { artifact: 'b'.repeat(64), resources },
        ),
      ]);
      const accepted = claims.filter((claim) => claim !== null);
      expect(accepted).toHaveLength(1);
      expect.assert(accepted[0]);
      const owner = accepted[0].scope;
      expect(
        await requestControllerPreparation(controller, owner, { fingerprint: 'c'.repeat(64) }),
      ).toBe(true);
      expect(
        await requestControllerPreparation(controller, owner, { fingerprint: 'c'.repeat(64) }),
      ).toBe(false);
      await expect(
        requestControllerPreparation(controller, owner, { fingerprint: 'd'.repeat(64) }),
      ).rejects.toMatchObject({ code: 'EXECUTION_ACTION_STALE' });
      await markControllerActionUncertain(controller, owner);
      expect(await renewControllerAction(controller, owner)).toBe(false);
      expect(
        await requestControllerPreparation(controller, owner, { fingerprint: 'c'.repeat(64) }),
      ).toBe(false);
      const retained = await pendingControllerActionRecoveries(controller, owner.controller_id);
      expect(
        retained.map((action) => ({
          scope: action.scope,
          state: action.state,
          request_sha256: action.request_sha256,
        })),
      ).toStrictEqual([{ scope: owner, state: 'unknown', request_sha256: 'c'.repeat(64) }]);
      // A new current request owns the execution now: the next controller claim clears the
      // previous request's action instead of recovering it.
      const nextRequest = randomUUID();
      await admin.execute(
        sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES(${nextRequest},${owner.execution_id},${owner.org_id},'submit',${JSON.stringify({
        action: 'execute',
        action_revision: 2,
        request_id: nextRequest,
        request_hash: 'e'.repeat(64),
        state: 'queued',
        requested_by: { kind: 'api-key', id: 'fixture-key' },
        requested_at: new Date().toISOString(),
      })}::jsonb,${JSON.stringify(resources)}::jsonb,${'e'.repeat(64)})`,
      );
      await admin.execute(
        sql`UPDATE malm.executions SET current_request_id=${nextRequest},status='queued' WHERE id=${owner.execution_id}`,
      );
      const next = await claimControllerPreparation(
        controller,
        { ...owner, request_id: nextRequest, action_revision: 2 },
        { artifact: 'e'.repeat(64), resources },
      );
      expect(next).toMatchObject({ scope: { request_id: nextRequest, action_revision: 2 } });
      expect(
        (
          await admin.execute(
            sql`SELECT action FROM malm.execution_states WHERE execution_id=${owner.execution_id}`,
          )
        ).rows,
      ).toMatchObject([{ action: { scope: { request_id: nextRequest } } }]);
      await expect(
        api.execute(
          sql`UPDATE malm.execution_states SET action=NULL WHERE org_id=${owner.org_id} AND execution_id=${owner.execution_id}`,
        ),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
    });

    test('records preparation claim and launch request once and leaves older receipts unknown', async () => {
      const seeded = await seed(randomUUID(), 'kubernetes_v1');
      const scope = {
        org_id: seeded.org_id,
        evaluation_id: evaluation,
        execution_id: seeded.execution_id,
        request_id: seeded.request_id,
        controller_id: seeded.controller_id,
        action_revision: 1,
      };
      const timing = async (execution: string) =>
        (
          await admin.execute(
            sql`SELECT s.preparation_claimed_at,s.launch_requested_at FROM malm.executions e JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.id=${execution}`,
          )
        ).rows[0];
      expect.assert(
        await claimControllerPreparation(controller, scope, {
          artifact: 'b'.repeat(64),
          resources,
        }),
      );
      const claimed = await timing(scope.execution_id);
      expect(claimed?.['preparation_claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(claimed).toStrictEqual({
        preparation_claimed_at: claimed?.['preparation_claimed_at'],
        launch_requested_at: null,
      });
      expect(
        await requestControllerPreparation(controller, scope, { fingerprint: 'c'.repeat(64) }),
      ).toBe(true);
      const requested = await timing(scope.execution_id);
      expect(requested?.['launch_requested_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(requested).toStrictEqual({
        preparation_claimed_at: claimed?.['preparation_claimed_at'],
        launch_requested_at: requested?.['launch_requested_at'],
      });
      expect(
        await requestControllerPreparation(controller, scope, { fingerprint: 'c'.repeat(64) }),
      ).toBe(false);
      expect(await renewControllerAction(controller, scope)).toBe(true);
      expect(await timing(scope.execution_id)).toStrictEqual(requested);
      await markControllerActionUncertain(controller, scope);
      expect(await timing(scope.execution_id)).toStrictEqual(requested);
      expect(await renewControllerAction(controller, scope)).toBe(false);

      const older = await seed(randomUUID(), 'kubernetes_v1');
      const olderScope = {
        org_id: older.org_id,
        evaluation_id: evaluation,
        execution_id: older.execution_id,
        request_id: older.request_id,
        controller_id: older.controller_id,
        action_revision: 1,
      };
      expect.assert(
        await claimControllerPreparation(controller, olderScope, {
          artifact: 'b'.repeat(64),
          resources,
        }),
      );
      await admin.execute(
        sql`UPDATE malm.execution_states SET preparation_claimed_at=NULL WHERE org_id=${olderScope.org_id} AND execution_id=${olderScope.execution_id}`,
      );
      expect(
        await requestControllerPreparation(controller, olderScope, { fingerprint: 'd'.repeat(64) }),
      ).toBe(true);
      const retained = await timing(olderScope.execution_id);
      expect(retained?.['launch_requested_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(retained).toStrictEqual({
        preparation_claimed_at: null,
        launch_requested_at: retained?.['launch_requested_at'],
      });
    });

    test('records attempt claim and start grant times once without a task-start inference', async () => {
      const queued = await seed(randomUUID(), 'kubernetes_v1');
      const timing = async (execution: string) =>
        (
          await admin.execute(
            sql`SELECT claimed_at,started_at AS start_granted_at FROM malm.attempts WHERE execution_id=${execution}`,
          )
        ).rows[0];
      expect(await timing(queued.execution_id)).toStrictEqual({
        claimed_at: null,
        start_granted_at: null,
      });
      const scope = await claimTrialAttempt(controller, queued);
      expect.assert(scope);
      const claimed = await timing(scope.execution_id);
      expect(claimed?.['claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(claimed).toStrictEqual({
        claimed_at: claimed?.['claimed_at'],
        start_granted_at: null,
      });
      expect(await claimTrialAttempt(controller, queued)).toBeNull();
      expect(await timing(scope.execution_id)).toStrictEqual(claimed);
      const launch = intent();
      await pinTrialLaunch(controller, scope, kubernetesIntentRecord(launch));
      const identity = {
        namespace: launch.namespace,
        name: launch.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'malm-k3s-a',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
      await recordTrialSandbox(controller, scope, sandbox);
      await grantTrialStart(controller, scope, { identity: sandbox });
      const granted = await timing(scope.execution_id);
      expect(granted?.['start_granted_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(granted).toStrictEqual({
        claimed_at: claimed?.['claimed_at'],
        start_granted_at: granted?.['start_granted_at'],
      });
      await controller.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('malm.org_id', ${scope.org_id}, true)`);
        await tx.execute(
          sql`UPDATE malm.attempts SET status='unknown' WHERE execution_id=${scope.execution_id}`,
        );
      });
      expect(await timing(scope.execution_id)).toStrictEqual(granted);
    });

    test('durable task grant survives status changes; a checked no-start release is charged once', async () => {
      const unstarted = await own();
      const proof = (scope: ControllerScope) => {
        const unit = 'malm-kube-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
        return {
          protocol: 'controller_no_start_v1' as const,
          scope,
          workspace_absent: true as const,
          placement: 'not_requested' as const,
          host: {
            unit,
            group: '/system.slice/' + unit + '.service',
            cgroup_absent: true,
            descendants_absent: true as const,
            boot_id: randomUUID(),
            observed_at: new Date().toISOString(),
          },
          observed_at: new Date().toISOString(),
        };
      };
      await cancel(unstarted);
      const stopped = proof(unstarted);
      await releaseUnstartedTrial(controller, unstarted, stopped);
      await releaseUnstartedTrial(controller, unstarted, stopped);
      expect(
        (
          await admin.execute(
            sql`SELECT e.status,s.reserved_bytes AS output_reserved_bytes,s.reserved_operations AS output_reserved_operations,a.status AS trial_status,a.retention_state,a.may_have_started AS task_may_have_started,a.released_at IS NOT NULL AS released,a.failure AS safe_failure FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id JOIN malm.attempts a ON a.execution_id=e.id WHERE e.id=${unstarted.execution_id}`,
          )
        ).rows,
      ).toStrictEqual([
        {
          status: 'cancelled',
          output_reserved_bytes: '0',
          output_reserved_operations: 0,
          trial_status: 'cancelled',
          retention_state: 'released',
          task_may_have_started: false,
          released: true,
          safe_failure: stopped,
        },
      ]);
      const started = await own();
      const launch = intent();
      await pinTrialLaunch(controller, started, kubernetesIntentRecord(launch));
      const identity = {
        namespace: launch.namespace,
        name: launch.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'malm-k3s-a',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
      await recordTrialSandbox(controller, started, sandbox);
      await grantTrialStart(controller, started, { identity: sandbox });
      await controller.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('malm.org_id', ${started.org_id}, true)`);
        await tx.execute(
          sql`UPDATE malm.attempts SET status='unknown' WHERE execution_id=${started.execution_id}`,
        );
      });
      expect(
        (
          await controller.transaction(async (tx) => {
            await tx.execute(sql`SELECT set_config('malm.org_id', ${started.org_id}, true)`);
            return tx.execute(
              sql`SELECT status,may_have_started AS task_may_have_started,released_at FROM malm.attempts WHERE execution_id=${started.execution_id}`,
            );
          })
        ).rows,
      ).toStrictEqual([{ status: 'unknown', task_may_have_started: true, released_at: null }]);
      await expect(
        releaseUnstartedTrial(controller, started, proof(started)),
      ).rejects.toMatchObject({
        code: 'ATTEMPT_START_UNCERTAIN',
      });
      await expect(
        grantTrialStart(controller, started, { identity: sandbox }),
      ).rejects.toMatchObject({
        code: 'ATTEMPT_NOT_STARTABLE',
      });
      await expect(
        api.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${started.org_id}, true)`);
          await tx.execute(
            sql`UPDATE malm.attempts SET may_have_started=false WHERE execution_id=${started.execution_id}`,
          );
        }),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
    });
  },
);
