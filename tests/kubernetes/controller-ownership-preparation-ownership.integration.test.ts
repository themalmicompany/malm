import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import {
  claimTrialAttempt,
  pinTrialLaunch,
  recordTrialPod,
  grantTrialStart,
  releaseUnstartedTrial,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerPreparationRequest,
  preparationOptionsFromRequest,
  sealTrialSelection,
  type ControllerScope,
} from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  claimControllerPreparation,
  requestControllerPreparation,
  renewControllerAction,
  markControllerActionUncertain,
  pendingControllerActionRecoveries,
  failControllerPreparation,
} from '../../apps/api/src/evals/executions/controller/actions/ownership.ts';
import { controllerPreparationPodName } from '../../apps/api/src/evals/executions/controller/actions/preparation-pod.ts';
import { pendingControllerReports } from '../../apps/api/src/evals/executions/controller/actions/report.ts';

import {
  useControllerDatabase,
  evaluation,
  trialId,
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
        claimControllerPreparation(controller, scope, 'b'.repeat(64), resources),
        claimControllerPreparation(
          controller,
          { ...scope, controller_id: randomUUID() },
          'b'.repeat(64),
          resources,
        ),
      ]);
      const accepted = claims.filter((claim) => claim !== null);
      expect(accepted).toHaveLength(1);
      expect.assert(accepted[0]);
      const owner = accepted[0].scope;
      expect(await requestControllerPreparation(controller, owner, 'c'.repeat(64))).toBe(true);
      expect(await requestControllerPreparation(controller, owner, 'c'.repeat(64))).toBe(false);
      await expect(
        requestControllerPreparation(controller, owner, 'd'.repeat(64)),
      ).rejects.toMatchObject({ code: 'EXECUTION_ACTION_STALE' });
      await markControllerActionUncertain(controller, owner);
      expect(await renewControllerAction(controller, owner)).toBe(false);
      expect(await requestControllerPreparation(controller, owner, 'c'.repeat(64))).toBe(false);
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
        'e'.repeat(64),
        resources,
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
      expect.assert(await claimControllerPreparation(controller, scope, 'b'.repeat(64), resources));
      const claimed = await timing(scope.execution_id);
      expect(claimed?.['preparation_claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(claimed).toStrictEqual({
        preparation_claimed_at: claimed?.['preparation_claimed_at'],
        launch_requested_at: null,
      });
      expect(await requestControllerPreparation(controller, scope, 'c'.repeat(64))).toBe(true);
      const requested = await timing(scope.execution_id);
      expect(requested?.['launch_requested_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(requested).toStrictEqual({
        preparation_claimed_at: claimed?.['preparation_claimed_at'],
        launch_requested_at: requested?.['launch_requested_at'],
      });
      expect(await requestControllerPreparation(controller, scope, 'c'.repeat(64))).toBe(false);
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
        await claimControllerPreparation(controller, olderScope, 'b'.repeat(64), resources),
      );
      await admin.execute(
        sql`UPDATE malm.execution_states SET preparation_claimed_at=NULL WHERE org_id=${olderScope.org_id} AND execution_id=${olderScope.execution_id}`,
      );
      expect(await requestControllerPreparation(controller, olderScope, 'd'.repeat(64))).toBe(true);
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
      await pinTrialLaunch(controller, scope, launch);
      const identity = {
        namespace: launch.namespace,
        name: launch.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'malm-k3s-a',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      await recordTrialPod(controller, scope, identity);
      await grantTrialStart(controller, scope, identity);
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

    test('records preparation closure only from its stop proof and keeps it across retries', async () => {
      const seeded = await seed(randomUUID(), 'kubernetes_v1');
      const scope = {
        org_id: seeded.org_id,
        evaluation_id: evaluation,
        execution_id: seeded.execution_id,
        request_id: seeded.request_id,
        controller_id: seeded.controller_id,
        action_revision: 1,
      };
      const frozen = { ...config, evaluation_id: evaluation };
      const request = controllerPreparationRequest(scope, frozen, 'a'.repeat(64), resources);
      const unit = 'malm-preparation-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
      const observed = new Date(Date.now() - 30000).toISOString();
      const proof = {
        protocol: 'controller_preparation_stop_v1',
        scope,
        host: {
          unit,
          group: `/system.slice/${unit}.service`,
          cgroup_absent: true,
          descendants_absent: true,
          boot_id: randomUUID(),
          observed_at: observed,
        },
        preparation: {
          schema_version: 1,
          preparation_sha256: canonicalJson(toJsonValue(preparationOptionsFromRequest(request)))
            .hash,
          drained_sha256: 'd'.repeat(64),
          stopped_sha256: 'e'.repeat(64),
          operations: 1,
        },
      } as const;
      const closure = async () =>
        (
          await admin.execute(
            sql`SELECT s.action->'stop_proof'->'host'->>'observed_at' AS observed_at FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.id=${scope.execution_id}`,
          )
        ).rows[0];
      expect.assert(await claimControllerPreparation(controller, scope, 'b'.repeat(64), resources));
      expect(await requestControllerPreparation(controller, scope, 'c'.repeat(64))).toBe(true);
      expect(await failControllerPreparation(controller, scope, proof)).toBe('failed');
      expect(await closure()).toStrictEqual({ observed_at: observed });
      expect(await failControllerPreparation(controller, scope, proof)).toBe('failed');
      expect(await closure()).toStrictEqual({ observed_at: observed });
    });

    test('accepts a pod-host preparation closure only from a fresh observation', async () => {
      const seeded = await seed(randomUUID(), 'kubernetes_v1');
      const scope = {
        org_id: seeded.org_id,
        evaluation_id: evaluation,
        execution_id: seeded.execution_id,
        request_id: seeded.request_id,
        controller_id: seeded.controller_id,
        action_revision: 1,
      };
      const frozen = { ...config, evaluation_id: evaluation };
      const request = controllerPreparationRequest(scope, frozen, 'a'.repeat(64), resources);
      const unit = 'malm-preparation-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
      const proof = (observed: string) =>
        ({
          protocol: 'controller_preparation_stop_v1',
          scope,
          host: {
            kind: 'pod',
            protocol: 'controller_preparation_pod_v1',
            unit,
            namespace: 'malm-preparation',
            name: controllerPreparationPodName(unit),
            uid: randomUUID(),
            pod_absent: true,
            observed_at: observed,
          },
          preparation: {
            schema_version: 1,
            preparation_sha256: canonicalJson(toJsonValue(preparationOptionsFromRequest(request)))
              .hash,
            exit_code: 0,
            refusal_code: 'PREPARATION_POD_RECOVERED',
            message: 'Recovered pod-mode preparation.',
          },
        }) as const;
      const expected = { preparation_pod_namespace: 'malm-preparation' };
      const stale = new Date(Date.now() - 120000).toISOString();
      expect.assert(await claimControllerPreparation(controller, scope, 'b'.repeat(64), resources));
      expect(await requestControllerPreparation(controller, scope, 'c'.repeat(64))).toBe(true);
      await expect(
        failControllerPreparation(controller, scope, proof(stale), expected),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_STOP_UNCERTAIN' });
      expect(
        await failControllerPreparation(
          controller,
          scope,
          proof(new Date().toISOString()),
          expected,
        ),
      ).toBe('failed');
    });

    test('cancellation holds preparation ownership until confirmed closure, without task evidence', async () => {
      const seeded = await seed(randomUUID(), 'kubernetes_v1');
      const scope = {
        org_id: seeded.org_id,
        evaluation_id: evaluation,
        execution_id: seeded.execution_id,
        request_id: seeded.request_id,
        controller_id: seeded.controller_id,
        action_revision: 1,
      };
      expect.assert(await claimControllerPreparation(controller, scope, 'b'.repeat(64), resources));
      await cancel(scope);
      const snapshot = async () =>
        (
          await admin.execute(
            sql`SELECT e.status,r.request->>'state' AS work_state,s.action->>'state' AS action_state,a.status AS trial_status,a.controller_id,a.may_have_started AS task_may_have_started,a.capture FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id JOIN malm.attempts a ON a.execution_id=e.id WHERE e.id=${scope.execution_id}`,
          )
        ).rows;
      expect(await snapshot()).toStrictEqual([
        {
          status: 'stopping',
          work_state: 'queued',
          action_state: 'claimed',
          trial_status: 'cancelled',
          controller_id: null,
          task_may_have_started: false,
          capture: null,
        },
      ]);
      expect(await failControllerPreparation(controller, scope)).toBe('cancelled');
      expect(await failControllerPreparation(controller, scope)).toBe('cancelled');
      expect(await snapshot()).toStrictEqual([
        {
          status: 'cancelled',
          work_state: 'queued',
          action_state: 'finished',
          trial_status: 'cancelled',
          controller_id: null,
          task_may_have_started: false,
          capture: null,
        },
      ]);

      const requested = await seed(randomUUID(), 'kubernetes_v1');
      const launched = {
        ...scope,
        execution_id: requested.execution_id,
        request_id: requested.request_id,
      };
      expect.assert(
        await claimControllerPreparation(controller, launched, 'b'.repeat(64), resources),
      );
      expect(await requestControllerPreparation(controller, launched, 'c'.repeat(64))).toBe(true);
      await cancel(launched);
      await expect(failControllerPreparation(controller, launched)).rejects.toMatchObject({
        code: 'EXECUTION_PREPARATION_STOP_UNCERTAIN',
      });
    });

    test('releases an unknown preparation from the missing-entry smoke without starting a trial', async () => {
      const seeded = await seed(randomUUID(), 'kubernetes_v1');
      const scope = {
        org_id: seeded.org_id,
        evaluation_id: evaluation,
        execution_id: seeded.execution_id,
        request_id: seeded.request_id,
        controller_id: seeded.controller_id,
        action_revision: 1,
      };
      const artifact = 'b'.repeat(64);
      const frozen = { ...config, evaluation_id: evaluation };
      const selection = sealTrialSelection(frozen, [trialId]);
      await admin.execute(
        sql`UPDATE malm.executions SET selection=jsonb_set(selection,'{manifest}',${JSON.stringify(selection)}::jsonb),materialized_count=1,is_materialized=true WHERE id=${scope.execution_id}`,
      );
      const request = controllerPreparationRequest(scope, frozen, 'a'.repeat(64), resources);
      const fingerprint = canonicalJson(toJsonValue({ operation: 'prepare', request })).hash;
      expect.assert(await claimControllerPreparation(controller, scope, artifact, resources));
      expect(await requestControllerPreparation(controller, scope, fingerprint)).toBe(true);
      await markControllerActionUncertain(controller, scope);
      const unit = 'malm-preparation-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
      const now = new Date().toISOString();
      const boot = randomUUID();
      const proof = {
        protocol: 'controller_preparation_before_launch_v1',
        scope,
        host: {
          unit,
          group: `/system.slice/${unit}.service`,
          cgroup_absent: true,
          descendants_absent: true,
          boot_id: boot,
          observed_at: now,
        },
        artifact_sha256: artifact,
        request_sha256: fingerprint,
        preparation: {
          preparation_sha256: canonicalJson(toJsonValue(preparationOptionsFromRequest(request)))
            .hash,
          stopped: {
            schema_version: 1,
            active_sha256: 'd'.repeat(64),
            unit: `malmprep${scope.execution_id.replaceAll('-', '')}e1.slice`,
            boot_id: boot,
            active_enter_usec: '1',
            cgroup_inode: '2',
            empty_before_stop: true,
            observed_at: now,
            unit_stopped: true,
          },
        },
      } as const;
      await expect(
        failControllerPreparation(controller, scope, { ...proof, request_sha256: 'e'.repeat(64) }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_STOP_UNCERTAIN' });
      expect(await failControllerPreparation(controller, scope, proof)).toBe('failed');
      expect(await failControllerPreparation(controller, scope, proof)).toBe('failed');
      const result = await admin.execute(
        sql`SELECT s.action->>'state' AS action_state,e.status AS execution_status,a.status,a.released_at IS NOT NULL AS released,a.controller_id,a.may_have_started AS task_may_have_started,a.capture
      FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id JOIN malm.attempts a ON a.execution_id=e.id
      WHERE e.id=${scope.execution_id}`,
      );
      expect(result.rows).toStrictEqual([
        {
          action_state: 'finished',
          execution_status: 'finalizing',
          status: 'failed',
          released: true,
          controller_id: null,
          task_may_have_started: false,
          capture: null,
        },
      ]);
      expect(await pendingControllerReports(controller, scope.controller_id)).toContainEqual(scope);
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
      await pinTrialLaunch(controller, started, launch);
      const identity = {
        namespace: launch.namespace,
        name: launch.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'malm-k3s-a',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      await recordTrialPod(controller, started, identity);
      await grantTrialStart(controller, started, identity);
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
      await expect(grantTrialStart(controller, started, identity)).rejects.toMatchObject({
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

    test('a no-start proof is refused unless its host unit and group match the claimed scope', async () => {
      const scope = await own();
      const now = new Date().toISOString();
      const unit = 'malm-kube-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
      const inCluster = (hostUnit: string) => ({
        protocol: 'controller_no_start_v1' as const,
        scope,
        workspace_absent: true as const,
        placement: 'not_requested' as const,
        host: { unit: hostUnit, runner: 'in_cluster' as const, observed_at: now },
        observed_at: now,
      });
      const systemd = (group: string) => ({
        protocol: 'controller_no_start_v1' as const,
        scope,
        workspace_absent: true as const,
        placement: 'not_requested' as const,
        host: {
          unit,
          group,
          cgroup_absent: true as const,
          descendants_absent: true as const,
          boot_id: randomUUID(),
          observed_at: now,
        },
        observed_at: now,
      });

      // (a) an in_cluster proof whose unit does not match is refused.
      await expect(
        releaseUnstartedTrial(controller, scope, inCluster('malm-kube-' + '0'.repeat(32))),
      ).rejects.toMatchObject({ code: 'ATTEMPT_START_UNCERTAIN' });

      // (b) a systemd proof whose group does not match is refused.
      await expect(
        releaseUnstartedTrial(
          controller,
          scope,
          systemd('/system.slice/malm-kube-' + '0'.repeat(32) + '.service'),
        ),
      ).rejects.toMatchObject({ code: 'ATTEMPT_START_UNCERTAIN' });

      // (c) a matching in_cluster proof is accepted.
      await releaseUnstartedTrial(controller, scope, inCluster(unit));
      expect(
        (
          await admin.execute(
            sql`SELECT released_at IS NOT NULL AS released FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows,
      ).toStrictEqual([{ released: true }]);
    });
  },
);
