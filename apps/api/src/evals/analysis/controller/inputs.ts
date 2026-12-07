import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { ApiError } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../database/connection.ts';
import { analysisPreparationSchema, analysisSourceIdentity } from '@malm/eval-contracts';
import type { analysisRowSchema } from '../analysis.schema.ts';
import { analysisSourceQueryRowSchema } from '../analysis.schema.ts';
import { analysisPreparationSource, analysisSourceCurrent } from '../source.ts';
import { analysisControllerScope, grantAnalysisTransfer } from '../controller.ts';
import { selectAnalysisInventory } from '../selection.ts';
import { stageCapturedFiles } from '../../executions/controller/capture/transfers.ts';
import { reclaimTreeFromRuntime } from '../../executions/controller/runtime-directory.ts';

type Row = z.infer<typeof analysisRowSchema>;
export const stageAnalysisInputs = async (
  pool: Database,
  store: ObjectStore,
  bucket: string,
  row: Row,
  directory: string,
  signal: AbortSignal,
) => {
  if (!row.controller_id) {
    throw new ApiError(
      409,
      'ANALYSIS_SELECTION_INVALID',
      'Analysis requires its durable controller owner.',
    );
  }
  const current = analysisSourceQueryRowSchema.parse(
    (
      await pool.transaction(async (client) => {
        // Forced tenant policies need the row's organization on this transaction.
        await client.execute(sql`SELECT set_config('malm.org_id', ${row.org_id}, true)`);
        return client.execute(
          sql`SELECT e.config AS config_snapshot,st.result_head,r.request AS work_request
          FROM malm.executions e
          JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
          LEFT JOIN malm.execution_states st ON st.org_id=e.org_id AND st.execution_id=e.id
          WHERE e.org_id=${row.org_id} AND e.evaluation_id=${row.evaluation_id} AND e.id=${row.execution_id}`,
        );
      })
    ).rows[0],
  );
  if (!analysisSourceCurrent(row.source, current)) {
    throw new ApiError(
      409,
      'ANALYSIS_SOURCE_STALE',
      'kind' in row.source
        ? 'The ready source request changed. No model work was started.'
        : 'The selected finalized result is no longer current. No model work was started.',
    );
  }
  const identity = analysisSourceIdentity(row.source);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // A crashed attempt may have handed the analysis directory to the runtime; the
  // controller stages inside it, so take it back first and seal it at the end.
  await reclaimTreeFromRuntime(directory);
  const scope = analysisControllerScope(row, row.controller_id);
  const grant = (bytes: number, operations: number) =>
    grantAnalysisTransfer(pool, scope, bytes, operations);
  const selection = await selectAnalysisInventory(store, bucket, row.source, signal, grant);
  const trials: z.infer<typeof analysisPreparationSchema>['trials'] = [];
  for (const [index, selected] of selection.trials.entries()) {
    const target = 'source-' + String(index);
    await stageCapturedFiles(
      store,
      bucket,
      { prefix: selected.prefix, staging: row.id, grant },
      join(directory, target),
      selected.files,
      signal,
    );
    trials.push({
      directory: target,
      entry: selected.entry,
      source: selected.source,
      baseline: selected.baseline,
    });
  }
  // All controller writes are done; the caller decides whether the child runs on
  // this host, where it must own the tree.
  return analysisPreparationSchema.parse({
    protocol: 'analysis_prepare_v1',
    directory,
    analysis_id: row.id,
    source_sha256: identity.sha256,
    settings_sha256: row.settings_sha256,
    reviewer_index: row.reviewer_index,
    reviewer: row.reviewer_agent,
    source: analysisPreparationSource(row.source),
    config: row.source.config,
    trials,
    unavailable: selection.unavailable,
    inventory: selection.inventory,
  });
};
