import { sql, type SQL } from 'drizzle-orm';
import type { ControllerScope } from '@malm/eval-contracts';
import { controllerAnalysisWaitingSchema, controllerCountsSchema } from './monitoring.schema.ts';

type AggregateReader = {
  execute: (query: SQL) => Promise<{ rows: unknown[] }>;
};

/** Aggregate metadata only; no trial content or credentials cross this boundary. */
export const readControllerCounts = async (
  pool: AggregateReader,
  controllerId: string,
  observed: ControllerScope[],
) =>
  controllerCountsSchema.array().parse(
    (
      await pool.execute(sql`
    SELECT * FROM malm.controller_attempt_counts(
      ${controllerId}::uuid,
      ${JSON.stringify(
        observed.map(({ execution_id, trial_id, attempt }) => ({
          execution_id,
          trial_id,
          attempt,
        })),
      )}::jsonb
    )
  `)
    ).rows,
  );

/**
 * Age of the oldest unreleased analysis still waiting to start. Cross-org
 * aggregate with no identifiers; `0` when nothing is waiting.
 */
export const readControllerAnalysisWaiting = async (pool: AggregateReader) =>
  controllerAnalysisWaitingSchema.parse(
    (await pool.execute(sql`SELECT malm.controller_analysis_waiting() AS oldest_waiting_seconds`))
      .rows[0],
  ).oldest_waiting_seconds;

export const controllerAnalysisWaitingMetric = (fresh: boolean, seconds: number) =>
  `malm_controller_analysis_oldest_waiting_seconds ${fresh ? String(seconds) : 'NaN'}`;
