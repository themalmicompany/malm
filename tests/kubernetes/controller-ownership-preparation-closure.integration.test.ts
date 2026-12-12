import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { releaseUnstartedTrial } from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerPreparationRequest,
  preparationOptionsFromRequest,
  sealTrialSelection,
} from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { markControllerActionUncertain } from '../../apps/api/src/evals/executions/controller/actions/ownership.ts';
import {
  claimControllerPreparation,
  requestControllerPreparation,
  failControllerPreparation,
} from '../../apps/api/src/evals/executions/controller/actions/preparation.ts';
import { controllerPreparationPodName } from '../../apps/api/src/evals/executions/controller/actions/preparation-pod.ts';
import { pendingControllerReports } from '../../apps/api/src/evals/executions/controller/actions/report.ts';

import {
  useControllerDatabase,
  evaluation,
  trialId,
  resources,
  admin,
  controller,
  seed,
  own,
  cancel,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: preparation closure',
  () => {
    useControllerDatabase();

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
      expect.assert(
        await claimControllerPreparation(controller, scope, {
          artifact: 'b'.repeat(64),
          resources,
        }),
      );
      expect(
        await requestControllerPreparation(controller, scope, { fingerprint: 'c'.repeat(64) }),
      ).toBe(true);
      expect(await failControllerPreparation(controller, scope, { stopped: proof })).toBe('failed');
      expect(await closure()).toStrictEqual({ observed_at: observed });
      expect(await failControllerPreparation(controller, scope, { stopped: proof })).toBe('failed');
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
      expect.assert(
        await claimControllerPreparation(controller, scope, {
          artifact: 'b'.repeat(64),
          resources,
        }),
      );
      expect(
        await requestControllerPreparation(controller, scope, { fingerprint: 'c'.repeat(64) }),
      ).toBe(true);
      await expect(
        failControllerPreparation(controller, scope, { stopped: proof(stale), expected }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_STOP_UNCERTAIN' });
      expect(
        await failControllerPreparation(controller, scope, {
          stopped: proof(new Date().toISOString()),
          expected,
        }),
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
      expect.assert(
        await claimControllerPreparation(controller, scope, {
          artifact: 'b'.repeat(64),
          resources,
        }),
      );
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
        await claimControllerPreparation(controller, launched, {
          artifact: 'b'.repeat(64),
          resources,
        }),
      );
      expect(
        await requestControllerPreparation(controller, launched, { fingerprint: 'c'.repeat(64) }),
      ).toBe(true);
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
      expect.assert(await claimControllerPreparation(controller, scope, { artifact, resources }));
      expect(await requestControllerPreparation(controller, scope, { fingerprint })).toBe(true);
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
        failControllerPreparation(controller, scope, {
          stopped: { ...proof, request_sha256: 'e'.repeat(64) },
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_STOP_UNCERTAIN' });
      expect(await failControllerPreparation(controller, scope, { stopped: proof })).toBe('failed');
      expect(await failControllerPreparation(controller, scope, { stopped: proof })).toBe('failed');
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
