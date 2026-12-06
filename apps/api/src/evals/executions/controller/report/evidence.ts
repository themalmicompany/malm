import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../../database/connection.ts';
import {
  controllerActionClaimSchema,
  type controllerExecutionSummarySchema,
  controllerResultPageSchema,
  controllerSavedTrialCheckpointSchema,
  controllerTrialCheckpointSchema,
} from '@malm/eval-contracts';
import { capturePrefix } from '../../../execution-workers/evidence/allocation.ts';
import {
  controllerReportKey,
  grantControllerReportEvidenceTransfer,
  readControllerReportJudgeFailures,
} from '../actions/report.ts';
import { readControllerSavedMetadata } from '../../../results/controller-saved.ts';
import type { z } from 'zod';
import { stageCapturedFiles } from '../capture/transfers.ts';

export const controllerReportTransfer = (
  pool: Database,
  scope: z.infer<typeof controllerActionClaimSchema>,
) => ({
  prefix: capturePrefix({
    org_id: scope.org_id,
    evaluation_id: scope.evaluation_id,
    id: scope.execution_id,
  }),
  staging: 'report/' + scope.request_id,
  grant: (bytes: number, operations: number) =>
    grantControllerReportEvidenceTransfer(pool, scope, bytes, operations),
});

export const stageControllerReportEvidence = async (
  pool: Database,
  store: ObjectStore,
  bucket: string,
  summary: z.infer<typeof controllerExecutionSummarySchema>,
  directory: string,
  diskBytes: number,
  signal: AbortSignal,
) => {
  if (
    summary.status === 'unknown' ||
    !summary.redaction_checked ||
    !summary.result_entries ||
    summary.result_entries !== summary.progress.total
  ) {
    return false;
  }
  const scope = controllerActionClaimSchema.strip().parse(summary);
  const transfer = controllerReportTransfer(pool, scope);
  const selected = [];
  let ref = summary.result_pages;
  let bytes = 0;
  while (ref) {
    if (ref.key !== controllerReportKey(scope, ref.sha256, 'page')) {
      throw new Error('Report page escaped its frozen execution.');
    }
    await transfer.grant(ref.bytes, 1);
    const page = await readControllerSavedMetadata(
      store,
      bucket,
      ref,
      controllerResultPageSchema,
      signal,
    );
    if (
      canonicalJson(toJsonValue(controllerActionClaimSchema.strip().parse(page))).hash !==
        canonicalJson(toJsonValue(scope)).hash ||
      page.selection_sha256 !== summary.selection_sha256
    ) {
      throw new Error('Report page differs from its frozen selection.');
    }
    for (const entry of page.entries) {
      if (!entry.checkpoint) {
        return false;
      }
      const reference = entry.grading_revision?.checkpoint ?? entry.checkpoint;
      if (!reference.key.startsWith(transfer.prefix + '/')) {
        throw new Error('Trial checkpoint escaped its frozen execution.');
      }
      await transfer.grant(reference.bytes, 1);
      const checkpoint = entry.grading_revision
        ? await readControllerSavedMetadata(
            store,
            bucket,
            reference,
            controllerSavedTrialCheckpointSchema,
            signal,
          )
        : await readControllerSavedMetadata(
            store,
            bucket,
            reference,
            controllerTrialCheckpointSchema,
            signal,
          );
      const native = 'source' in checkpoint ? checkpoint.source : checkpoint;
      if (
        native.trial_id !== entry.trial_id ||
        native.attempt !== entry.attempt ||
        native.org_id !== scope.org_id ||
        native.evaluation_id !== scope.evaluation_id ||
        native.execution_id !== scope.execution_id ||
        native.config_sha256 !== summary.config_sha256 ||
        !native.redaction_checked ||
        ('source' in checkpoint && checkpoint.source_checkpoint.sha256 !== entry.checkpoint.sha256)
      ) {
        throw new Error('Report checkpoint differs from the indexed trial.');
      }
      bytes += reference.bytes + checkpoint.files.reduce((total, file) => total + file.bytes, 0);
      if (entry.ordinal !== selected.length || selected.length >= summary.result_entries) {
        throw new Error('Report evidence differs from its selected ordinals.');
      }
      if (bytes > diskBytes) {
        return false;
      }
      selected.push(checkpoint);
    }
    ref = page.next;
  }
  if (selected.length !== summary.result_entries) {
    throw new Error('Report evidence is missing selected trials.');
  }
  const failedJudges = await readControllerReportJudgeFailures(pool, scope);
  for (const [ordinal, checkpoint] of selected.entries()) {
    const target = join(directory, String(ordinal));
    await stageCapturedFiles(store, bucket, transfer, target, checkpoint.files, signal);
    await writeFile(join(target, 'checkpoint.json'), JSON.stringify(checkpoint), {
      flag: 'wx',
      mode: 0o444,
    });
    const trialId = 'source' in checkpoint ? checkpoint.attempt.trial_id : checkpoint.trial_id;
    if (failedJudges.has(trialId)) {
      await writeFile(join(target, 'judge-failed'), '', { flag: 'wx', mode: 0o444 });
    }
  }
  return true;
};
