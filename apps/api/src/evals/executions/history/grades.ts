import { sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import { trialGradeSummarySchema } from '@malm/eval-contracts';
import { ApiError } from '@malm/contracts';

const gradeSelect = sql`SELECT
       (req.request->>'action_revision')::integer AS revision,
       ta.request_id,
       ta.grade_id AS grade_id,
       req.request->'baseline'->>'manifest_sha256' AS baseline_sha256,
       exec.status,
       to_char(ta.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
       CASE WHEN ta.checkpoint IS NULL THEN NULL
         ELSE jsonb_build_object('sha256',ta.checkpoint->>'sha256','bytes',(ta.checkpoint->>'bytes')::bigint) END AS checkpoint
     FROM malm.trial_actions ta
     JOIN malm.execution_requests req ON req.org_id=ta.org_id AND req.id=ta.request_id
     JOIN malm.executions exec ON exec.org_id=ta.org_id AND exec.id=ta.execution_id`;

export const readTrialGrade = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  trial: string,
  attempt: number,
  gradeId: string,
) => {
  const scope = [org, evaluation, execution, trial, attempt, gradeId];
  const result = await client.execute(sql`${gradeSelect}
     WHERE ta.org_id=${scope[0]} AND exec.evaluation_id=${scope[1]} AND ta.execution_id=${scope[2]}
       AND ta.trial_id=${scope[3]} AND ta.attempt=${scope[4]} AND ta.grade_id=${scope[5]}
       AND ta.kind IN ('grade','review')`);
  if (!result.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Grade not found.');
  }
  return trialGradeSummarySchema.parse(result.rows[0]);
};

export const readTrialGrades = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  trial: string,
  attempt: number,
  cursor: number,
  limit: number,
) => {
  const scope = [org, evaluation, execution, trial, attempt];
  if (
    !(
      await client.execute(sql`SELECT 1 FROM malm.executions e JOIN malm.attempts t ON t.org_id=e.org_id AND t.execution_id=e.id
     WHERE e.org_id=${scope[0]} AND e.evaluation_id=${scope[1]} AND e.id=${scope[2]} AND t.trial_id=${scope[3]} AND t.attempt=${scope[4]}`)
    ).rows.length
  ) {
    throw new ApiError(404, 'NOT_FOUND', 'Trial attempt not found.');
  }
  const result = await client.execute(sql`${gradeSelect}
     WHERE ta.org_id=${scope[0]} AND ta.execution_id=${scope[2]}
       AND ta.trial_id=${scope[3]} AND ta.attempt=${scope[4]}
       AND ta.kind IN ('grade','review')
       AND (req.request->>'action_revision')::integer>${cursor}
     ORDER BY revision LIMIT ${limit + 1}`);
  const items = result.rows.slice(0, limit).map((row) => trialGradeSummarySchema.parse(row));
  if (items.some((item, index) => item.revision <= (items[index - 1]?.revision ?? cursor))) {
    throw new ApiError(409, 'GRADE_HISTORY_UNAVAILABLE', 'Stored grading history is inconsistent.');
  }
  return {
    items,
    next_cursor: result.rows.length > limit ? (items.at(-1)?.revision ?? null) : null,
  };
};
