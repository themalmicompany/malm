import { sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import type { ObjectStore } from '@malm/object-storage';
import { ApiError } from '@malm/contracts';
import { judgeCheckpointFits } from '@malm/eval-contracts';
import {
  readControllerResultRow,
  readControllerResultCheckpoint,
  type ExecutionScope,
} from '../../results/controller.ts';
import {
  readControllerSavedResultRow,
  readControllerSavedCheckpoint,
} from '../../results/controller-saved.ts';
import { controllerSavedRequestRowSchema } from '../../results/controller-saved.schema.ts';
import { selectJudgeSources } from './sources.ts';

export const readControllerJudgeSource = async (
  client: Transaction,
  { org_id: org, evaluation_id: evaluation, execution_id: execution }: ExecutionScope,
  trial: { trial_id: string; attempt: number },
) => {
  const native = await readControllerResultRow(
    client,
    { org_id: org, evaluation_id: evaluation, execution_id: execution },
    trial,
  );
  const latest = await client.execute(
    sql`SELECT request_id FROM malm.trial_actions WHERE org_id=${org}::uuid AND execution_id=${execution}::uuid AND trial_id=${trial.trial_id} AND attempt=${trial.attempt} AND state='verified' ORDER BY created_at DESC LIMIT 1`,
  );
  const request = latest.rows[0]
    ? controllerSavedRequestRowSchema.parse(latest.rows[0]).request_id
    : null;
  return {
    native,
    saved: request
      ? await readControllerSavedResultRow(
          client,
          org,
          evaluation,
          execution,
          trial.trial_id,
          trial.attempt,
          request,
        )
      : null,
    trial,
  };
};

/** Storage validation runs outside tenant transactions; admission later rechecks the parent hash. */
export const checkControllerJudgeSource = async (
  row: Awaited<ReturnType<typeof readControllerJudgeSource>>,
  { store, bucket }: { store: ObjectStore; bucket: string },
  signal: AbortSignal,
) => {
  const native = await readControllerResultCheckpoint({ store, bucket }, row.native, signal);
  const saved = row.saved
    ? await readControllerSavedCheckpoint(store, bucket, row.saved, signal)
    : null;
  const baseline = {
    ...native,
    files: saved?.files ?? native.files,
    attempts: saved ? [saved.attempt] : native.attempts,
  };
  const result = await selectJudgeSources(
    baseline,
    [row.trial],
    row.native.config_snapshot,
    store,
    bucket,
    row.native.prefix,
    signal,
  );
  if (!judgeCheckpointFits(baseline, 1, result.reviews)) {
    throw new ApiError(
      409,
      'REVIEW_BASELINE_LIMIT',
      'Saved evidence has insufficient judging capture capacity.',
    );
  }
  return result;
};
