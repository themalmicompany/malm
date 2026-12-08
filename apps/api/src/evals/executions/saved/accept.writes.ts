import { DrizzleQueryError, sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import { postgresErrorSchema } from './admission.schema.ts';
import { admissionCodes, refusal } from './accept.refusal.ts';
import type { AdmissionContext, AdmissionPlan } from './accept.types.ts';

const isUniqueViolation = (error: unknown) => {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  const parsed = postgresErrorSchema.safeParse(cause);
  return parsed.success && parsed.data.code === '23505';
};

const insertRequest = async (client: Transaction, ctx: AdmissionContext, plan: AdmissionPlan) => {
  const { org, execution } = ctx.scope;
  try {
    await client.execute(
      sql`INSERT INTO malm.execution_requests
        (id,execution_id,org_id,kind,request,resources,request_sha256)
        VALUES (${ctx.body.request_id}::uuid,${execution}::uuid,${org}::uuid,${plan.kind},
          ${JSON.stringify(plan.work)}::jsonb,${JSON.stringify(plan.resources)}::jsonb,${ctx.hash})`,
    );
  } catch (error) {
    // The (org_id, id) key belongs to another execution in this organization.
    if (isUniqueViolation(error)) {
      throw refusal(admissionCodes(ctx.action), 'conflict');
    }
    throw error;
  }
};

const insertRerunAttempts = async (client: Transaction, ctx: AdmissionContext) => {
  const { org, execution } = ctx.scope;
  await client.execute(
    sql`INSERT INTO malm.attempts
      (org_id,execution_id,trial_id,attempt,request_id,request_sha256,
       scenario_index,agent_index,repetition,status,model_budget)
      SELECT a.org_id,a.execution_id,a.trial_id,a.attempt+1,${ctx.body.request_id}::uuid,${ctx.hash},
        a.scenario_index,a.agent_index,a.repetition,'queued','{"calls":0,"tokens":0}'::jsonb
      FROM malm.attempts a
      JOIN jsonb_to_recordset(${JSON.stringify(ctx.body.trials)}::jsonb) AS s(trial_id text,attempt int)
        ON s.trial_id=a.trial_id AND s.attempt=a.attempt
      WHERE a.org_id=${org}::uuid AND a.execution_id=${execution}::uuid`,
  );
};

const insertSavedActions = async (
  client: Transaction,
  ctx: AdmissionContext,
  plan: AdmissionPlan,
) => {
  const { org, execution } = ctx.scope;
  await client.execute(
    sql`INSERT INTO malm.trial_actions
      (org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,
       baseline_checkpoint,model_budget,created_at)
      SELECT t.org_id,t.execution_id,${ctx.body.request_id}::uuid,t.trial_id,t.attempt,${plan.kind},
        a.grade_id::uuid,t.checkpoint,
        (SELECT g.checkpoint FROM malm.trial_actions g
          WHERE g.org_id=t.org_id AND g.execution_id=t.execution_id AND g.trial_id=t.trial_id
            AND g.attempt=t.attempt AND g.state='verified'
          ORDER BY g.committed_at DESC NULLS LAST,g.created_at DESC LIMIT 1),
        '{"calls":0,"tokens":0}'::jsonb,a.created_at::timestamptz
      FROM malm.attempts t
      JOIN jsonb_to_recordset(${JSON.stringify(plan.savedAllocations)}::jsonb)
        AS a(trial_id text,attempt int,grade_id text,created_at text)
        ON a.trial_id=t.trial_id AND a.attempt=t.attempt
      WHERE t.org_id=${org}::uuid AND t.execution_id=${execution}::uuid`,
  );
};

/** Supersede the current request, queue the new one and create the work it allocates. */
export const writeAdmission = async (
  client: Transaction,
  ctx: AdmissionContext,
  plan: AdmissionPlan,
) => {
  const { org, execution } = ctx.scope;
  await client.execute(
    sql`UPDATE malm.execution_requests SET superseded_at=clock_timestamp()
      WHERE org_id=${org}::uuid AND execution_id=${execution}::uuid
        AND id=${ctx.row.current_request_id}::uuid AND superseded_at IS NULL`,
  );
  await insertRequest(client, ctx, plan);
  await client.execute(
    sql`UPDATE malm.executions SET status='queued',current_request_id=${ctx.body.request_id}::uuid,
      cancel_requested_at=NULL,cancel_requested_by_kind=NULL,cancel_requested_by_id=NULL,
      updated_at=clock_timestamp()
      WHERE org_id=${org}::uuid AND id=${execution}::uuid`,
  );
  if (ctx.action === 'rerun') {
    await insertRerunAttempts(client, ctx);
  } else {
    await insertSavedActions(client, ctx, plan);
  }
};
