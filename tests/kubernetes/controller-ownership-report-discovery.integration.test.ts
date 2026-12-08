import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import { controllerExecutionActionSchema, sealTrialSelection } from '@malm/eval-contracts';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  claimControllerReport,
  pendingControllerReports,
} from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import {
  useControllerDatabase,
  evaluation,
  trialId,
  resources,
  admin,
  controller,
  seed,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: report discovery',
  () => {
    useControllerDatabase();

    test('discovers a finished execution only once its report can be claimed', async () => {
      const seeded = await seed(randomUUID(), 'kubernetes_v1');
      const scope = {
        org_id: seeded.org_id,
        evaluation_id: evaluation,
        execution_id: seeded.execution_id,
        request_id: seeded.request_id,
        controller_id: seeded.controller_id,
        action_revision: 1,
      };
      const selection = sealTrialSelection({ ...config, evaluation_id: evaluation }, [trialId]);
      const finished = controllerExecutionActionSchema.parse({
        protocol: 'controller_execution_action_v1',
        scope,
        phase: 'trials',
        state: 'finished',
        artifact_sha256: 'b'.repeat(64),
        resources,
        lease_expires_at: new Date(Date.now() + 120000).toISOString(),
      });
      await admin.execute(
        sql`UPDATE malm.executions SET status='finalizing',selection=jsonb_set(selection,'{manifest}',${toJsonValue(selection)}::jsonb),materialized_count=1,is_materialized=true WHERE id=${scope.execution_id}`,
      );
      await admin.execute(
        sql`UPDATE malm.execution_states SET action=${toJsonValue(finished)}::jsonb WHERE execution_id=${scope.execution_id}`,
      );
      // The trial is released, but its release receipt is still unconfirmed.
      await admin.execute(
        sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp(),capture='{"release_receipt_pending":true}'::jsonb WHERE execution_id=${scope.execution_id}`,
      );
      const discovered = async () =>
        (await pendingControllerReports(controller, scope.controller_id)).some(
          ({ execution_id }) => execution_id === scope.execution_id,
        );

      expect(await discovered()).toBe(false);
      await expect(claimControllerReport(controller, scope)).rejects.toMatchObject({
        code: 'EXECUTION_REPORT_CONFLICT',
      });

      await admin.execute(
        sql`UPDATE malm.attempts SET capture='{"release_receipt_pending":false}'::jsonb WHERE execution_id=${scope.execution_id}`,
      );
      expect(await discovered()).toBe(true);
      expect(await claimControllerReport(controller, scope)).toMatchObject({
        phase: 'report',
        state: 'claimed',
      });
    });
  },
);
