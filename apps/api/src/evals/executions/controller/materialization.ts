import { sql } from 'drizzle-orm';
import type { Database } from '../../../database/connection.ts';
import { trialSelectionBatch } from '@malm/eval-contracts';
import { materializationScopeSchema, materializationRowSchema } from './materialization.schema.ts';
import { controllerGateRowSchema } from './ownership.schema.ts';
import { scopeControllerConnections } from './credential-gates.ts';

/** Incomplete selections are expanded independently of trial admission in bounded transactions. */
export const pendingControllerMaterializations = async (pool: Database) => {
  const candidates = await pool.execute(
    sql`SELECT * FROM malm.pending_controller_materializations(4)`,
  );
  const pending = await Promise.all(
    candidates.rows.map(async (candidate) => {
      const orgId = String(candidate['org_id']);
      const executionId = String(candidate['execution_id']);
      return pool.transaction(async (client) => {
        await scopeControllerConnections(client, orgId);
        const result =
          await client.execute(sql`SELECT org_id,id AS execution_id FROM malm.executions
          WHERE org_id=${orgId}::uuid AND id=${executionId}::uuid AND NOT is_materialized
            AND cancel_requested_at IS NULL AND status IN ('queued','preparing')
            AND EXISTS (SELECT 1 FROM malm.organizations WHERE id=${orgId}::uuid AND status='active')`);
        return result.rows[0];
      });
    }),
  );
  return materializationScopeSchema.array().parse(pending.filter(Boolean));
};

/** Cursor and rows commit together, so a lost reply resumes after the committed batch. */
export const materializeControllerExecution = (
  pool: Database,
  orgId: string,
  executionId: string,
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, orgId);
    const organization = await client.execute(
      sql`SELECT status='active' AS live FROM malm.organizations WHERE id=${orgId}::uuid FOR NO KEY UPDATE`,
    );
    if (!organization.rows.length || !controllerGateRowSchema.parse(organization.rows[0]).live) {
      return null;
    }
    const result = await client.execute(
      sql`SELECT e.config AS config,e.selection->'manifest' AS selection_manifest,r.resources AS resources,e.materialized_count,e.is_materialized AS materialization_complete,r.request AS work_request FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id WHERE e.org_id=${orgId}::uuid AND e.id=${executionId}::uuid AND jsonb_typeof(e.selection->'manifest')='object' AND e.cancel_requested_at IS NULL AND e.status IN ('queued','preparing') FOR UPDATE OF e`,
    );
    if (!result.rows.length) {
      return null;
    }
    const row = materializationRowSchema.parse(result.rows[0]);
    if (row.materialization_complete) {
      return { cursor: row.materialized_count, complete: true };
    }
    if (row.work_request.action !== 'execute') {
      throw new Error('Initial materialization requires its original execute request.');
    }
    const budget = {
      calls: row.resources.model_calls / row.selection_manifest.count,
      tokens: row.resources.model_tokens / row.selection_manifest.count,
    };
    if (
      !Object.values(budget).every(Number.isSafeInteger) ||
      (budget.calls === 0) !== (budget.tokens === 0)
    ) {
      throw new Error('The frozen model allowance must divide evenly across the selected trials.');
    }
    const trials = trialSelectionBatch(
      executionId,
      row.config,
      row.selection_manifest,
      row.materialized_count,
      250,
    ).map((trial, index) => ({
      trial_id: trial.trial_id,
      ordinal: row.materialized_count + index,
      scenario_index: row.config.scenarios.findIndex(
        (scenario) => scenario.id === trial.scenario_id,
      ),
      agent_index: trial.coding_agent_index,
      repetition: trial.repetition,
    }));
    await client.execute(sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget)
    SELECT ${orgId}::uuid,${executionId}::uuid,s.trial_id,1,${row.work_request.request_id}::uuid,${row.work_request.request_hash},s.scenario_index,s.agent_index,s.repetition,'queued',${JSON.stringify(budget)}::jsonb
    FROM jsonb_to_recordset(${JSON.stringify(trials)}::jsonb) AS s(trial_id text,ordinal bigint,scenario_index int,agent_index int,repetition int)`);
    const cursor = row.materialized_count + trials.length;
    const complete = cursor === row.selection_manifest.count;
    await client.execute(
      sql`UPDATE malm.executions SET materialized_count=${cursor},is_materialized=${complete},updated_at=clock_timestamp() WHERE org_id=${orgId}::uuid AND id=${executionId}::uuid`,
    );
    return { cursor, complete };
  });
