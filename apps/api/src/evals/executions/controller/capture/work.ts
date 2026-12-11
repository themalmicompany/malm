import { sql } from 'drizzle-orm';
import type { Transaction, Database } from '../../../../database/connection.ts';
import type { ControllerScope } from '@malm/eval-contracts';
import { controllerCaptureWorkSchema } from './work.schema.ts';
import { withControllerAttempt } from '../ownership.ts';
import { selectedControllerTrial } from '../work.ts';

export const controllerCaptureWork = async (client: Transaction, scope: ControllerScope) => {
  const row = controllerCaptureWorkSchema.parse(
    (
      await client.execute(
        sql`SELECT e.evaluation_id,e.config AS config,s.preparation AS candidate,s.prepared_image,e.selection->'trials' AS selection,e.selection->'manifest' AS selection_manifest,e.uses_claude_plan AS plan_auth,e.uses_chatgpt_plan AS chatgpt_plan,r.resources AS resources,e.inputs AS input_manifest,r.request AS work_request FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.id=${scope.execution_id}::uuid AND e.org_id=${scope.org_id}::uuid`,
      )
    ).rows[0],
  );
  const selected = selectedControllerTrial(row, scope);
  return { ...row, selected };
};

export const readControllerCaptureWork = (pool: Database, scope: ControllerScope) =>
  withControllerAttempt(pool, scope, (client) => controllerCaptureWork(client, scope));
