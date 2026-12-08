import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { controllerPreparationStopSchema } from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { commitControllerPreparation } from '../../apps/api/src/evals/executions/controller/actions/preparation.ts';

import {
  useControllerDatabase,
  admin,
  controller,
  cancel,
} from './controller-ownership.fixture.ts';
import {
  committedCandidate,
  preparationCommitFixture,
} from './controller-ownership-preparation.fixture.ts';

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: pod preparation',
  () => {
    useControllerDatabase();

    test('a pod preparation commits only against its UID-checked pod proof', async () => {
      const fixture = await preparationCommitFixture();
      const committed = await commitControllerPreparation(controller, fixture.scope, {
        image: fixture.saved,
        stopped: fixture.podProof(),
        expected: fixture.expected,
      });
      expect(committed).toStrictEqual(committedCandidate(fixture));
      await cancel(fixture.scope);
      const staleProof = controllerPreparationStopSchema.parse({
        ...fixture.podProof(),
        host: { ...fixture.podHost, observed_at: new Date(Date.now() - 120000).toISOString() },
      });
      await expect(
        commitControllerPreparation(controller, fixture.scope, {
          image: fixture.saved,
          stopped: staleProof,
          expected: fixture.expected,
        }),
      ).resolves.toStrictEqual(committed);
    });

    const cancelledPreparationCommitFixture = async () => {
      const fixture = await preparationCommitFixture();
      const proof = fixture.podProof();
      // Model cancellation winning after the API's final read, with a verified image
      // fact ready to commit and an unowned attempt still queued for closure.
      await admin.execute(
        sql`UPDATE malm.executions SET status='stopping',cancel_requested_at=clock_timestamp() WHERE org_id=${fixture.scope.org_id} AND id=${fixture.scope.execution_id}`,
      );
      const snapshot = () =>
        admin.execute(
          sql`SELECT e.status,s.preparation,s.prepared_image,r.request->>'state' AS work_state,s.action->>'phase' AS phase,s.action->>'state' AS action_state,s.action->>'failure' AS failure,s.action->'stop_proof' AS stop_proof,a.status AS trial_status,a.released_at IS NOT NULL AS released FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id JOIN malm.attempts a ON a.org_id=e.org_id AND a.execution_id=e.id WHERE e.org_id=${fixture.scope.org_id} AND e.id=${fixture.scope.execution_id}`,
        );
      return { fixture, proof, snapshot };
    };

    test('a pod preparation commit settles a cancellation already on the locked row', async () => {
      const { fixture, proof, snapshot } = await cancelledPreparationCommitFixture();
      await expect(
        commitControllerPreparation(controller, fixture.scope, {
          image: fixture.saved,
          stopped: proof,
          expected: fixture.expected,
        }),
      ).resolves.toBe('cancelled');
      expect((await snapshot()).rows).toStrictEqual([
        {
          status: 'cancelled',
          preparation: null,
          prepared_image: null,
          work_state: 'queued',
          phase: 'preparation',
          action_state: 'finished',
          failure: 'preparation_cancelled',
          stop_proof: proof,
          trial_status: 'cancelled',
          released: true,
        },
      ]);
    });

    test('a pod preparation commit cannot settle cancellation with a stale proof or replacement UID', async () => {
      const { fixture, proof, snapshot } = await cancelledPreparationCommitFixture();
      const before = await snapshot();
      for (const host of [
        { ...fixture.podHost, observed_at: new Date(Date.now() - 120000).toISOString() },
        { ...fixture.podHost, replacement_uid: randomUUID() },
      ]) {
        await expect(
          commitControllerPreparation(controller, fixture.scope, {
            image: fixture.saved,
            stopped: controllerPreparationStopSchema.parse({ ...proof, host }),
            expected: fixture.expected,
          }),
        ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });
        expect((await snapshot()).rows).toStrictEqual(before.rows);
      }
    });

    test('a pod proof is refused when the controller ran systemd mode', async () => {
      const fixture = await preparationCommitFixture();
      await expect(
        commitControllerPreparation(controller, fixture.scope, {
          image: fixture.saved,
          stopped: fixture.podProof(),
          expected: {
            ...fixture.expected,
            preparation_pod_mode: false,
          },
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });
    });

    test('a systemd proof is refused on a pod-mode run', async () => {
      const fixture = await preparationCommitFixture();
      const systemd = controllerPreparationStopSchema.parse({
        protocol: 'controller_preparation_stop_v1',
        scope: fixture.scope,
        host: {
          unit: fixture.unit,
          group: `/system.slice/${fixture.unit}.service`,
          cgroup_absent: true,
          descendants_absent: true,
          boot_id: randomUUID(),
          observed_at: new Date().toISOString(),
        },
        preparation: {
          schema_version: 1,
          preparation_sha256: fixture.preparationSha256,
          drained_sha256: '1'.repeat(64),
          stopped_sha256: '2'.repeat(64),
          operations: 0,
        },
      });
      await expect(
        commitControllerPreparation(controller, fixture.scope, {
          image: fixture.saved,
          stopped: systemd,
          expected: fixture.expected,
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });
    });

    test('a pod proof must name the deterministic pod and its configured namespace', async () => {
      const fixture = await preparationCommitFixture();
      const wrongName = controllerPreparationStopSchema.parse({
        protocol: 'controller_preparation_stop_v1',
        scope: fixture.scope,
        host: { ...fixture.podHost, name: 'preparation-' + 'b'.repeat(32) },
        preparation: fixture.stopped,
      });
      await expect(
        commitControllerPreparation(controller, fixture.scope, {
          image: fixture.saved,
          stopped: wrongName,
          expected: fixture.expected,
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });

      const wrongNamespace = controllerPreparationStopSchema.parse({
        protocol: 'controller_preparation_stop_v1',
        scope: fixture.scope,
        host: { ...fixture.podHost, namespace: 'malm-other' },
        preparation: fixture.stopped,
      });
      await expect(
        commitControllerPreparation(controller, fixture.scope, {
          image: fixture.saved,
          stopped: wrongNamespace,
          expected: fixture.expected,
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });

      await expect(
        commitControllerPreparation(controller, fixture.scope, {
          image: fixture.saved,
          stopped: fixture.podProof(),
          expected: {
            preparation_pod_mode: fixture.expected.preparation_pod_mode,
            preparation_exit_code: fixture.expected.preparation_exit_code,
          },
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });
    });

    test('a pod receipt is refused against another scope, a stale proof or a differing exit', async () => {
      const wrongScope = await preparationCommitFixture();
      const otherScope = controllerPreparationStopSchema.parse({
        protocol: 'controller_preparation_stop_v1',
        scope: { ...wrongScope.scope, execution_id: randomUUID() },
        host: wrongScope.podHost,
        preparation: wrongScope.stopped,
      });
      await expect(
        commitControllerPreparation(controller, wrongScope.scope, {
          image: wrongScope.saved,
          stopped: otherScope,
          expected: wrongScope.expected,
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });

      const mismatch = controllerPreparationStopSchema.parse({
        protocol: 'controller_preparation_stop_v1',
        scope: wrongScope.scope,
        host: wrongScope.podHost,
        preparation: { ...wrongScope.stopped, exit_code: 1 },
      });
      await expect(
        commitControllerPreparation(controller, wrongScope.scope, {
          image: wrongScope.saved,
          stopped: mismatch,
          expected: wrongScope.expected,
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });

      await expect(
        commitControllerPreparation(controller, wrongScope.scope, {
          image: wrongScope.saved,
          stopped: wrongScope.podProof(),
          expected: {
            ...wrongScope.expected,
            preparation_exit_code: 1,
          },
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });

      const staleFixture = await preparationCommitFixture();
      const stale = controllerPreparationStopSchema.parse({
        protocol: 'controller_preparation_stop_v1',
        scope: staleFixture.scope,
        host: {
          ...staleFixture.podHost,
          observed_at: new Date(Date.now() - 120000).toISOString(),
        },
        preparation: staleFixture.stopped,
      });
      await expect(
        commitControllerPreparation(controller, staleFixture.scope, {
          image: staleFixture.saved,
          stopped: stale,
          expected: staleFixture.expected,
        }),
      ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_CONFLICT' });
    });
  },
);
