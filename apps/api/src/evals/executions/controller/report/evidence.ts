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
import { controllerReportKey } from '../actions/report.ts';
import {
  grantControllerReportEvidenceTransfer,
  readControllerReportJudgeFailures,
} from '../actions/report-commit.ts';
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
    grantControllerReportEvidenceTransfer(pool, scope, { bytes, operations }),
});

type ReportEvidenceInput = {
  pool: Database;
  store: ObjectStore;
  bucket: string;
  summary: z.infer<typeof controllerExecutionSummarySchema>;
  directory: string;
  diskBytes: number;
  signal: AbortSignal;
};

type ReportEvidenceRead = ReportEvidenceInput & {
  scope: z.infer<typeof controllerActionClaimSchema>;
  transfer: ReturnType<typeof controllerReportTransfer>;
};

type ReportEntry = z.infer<typeof controllerResultPageSchema>['entries'][number];

type ReportCheckpoint =
  | z.infer<typeof controllerTrialCheckpointSchema>
  | z.infer<typeof controllerSavedTrialCheckpointSchema>;

const reportSummaryRefused = (summary: ReportEvidenceInput['summary']) =>
  summary.status === 'unknown' ||
  !summary.redaction_checked ||
  !summary.result_entries ||
  summary.result_entries !== summary.progress.total;

const readReportPage = async (
  read: ReportEvidenceRead,
  ref: NonNullable<ReportEvidenceInput['summary']['result_pages']>,
) => {
  if (ref.key !== controllerReportKey(read.scope, ref.sha256, 'page')) {
    throw new Error('Report page escaped its frozen execution.');
  }
  await read.transfer.grant(ref.bytes, 1);
  const page = await readControllerSavedMetadata(
    read.store,
    read.bucket,
    ref,
    controllerResultPageSchema,
    read.signal,
  );
  if (
    canonicalJson(toJsonValue(controllerActionClaimSchema.strip().parse(page))).hash !==
      canonicalJson(toJsonValue(read.scope)).hash ||
    page.selection_sha256 !== read.summary.selection_sha256
  ) {
    throw new Error('Report page differs from its frozen selection.');
  }
  return page;
};

const sameTrial = (native: z.infer<typeof controllerTrialCheckpointSchema>, entry: ReportEntry) =>
  native.trial_id === entry.trial_id && native.attempt === entry.attempt;

const sameExecution = (
  native: z.infer<typeof controllerTrialCheckpointSchema>,
  scope: ReportEvidenceRead['scope'],
) =>
  native.org_id === scope.org_id &&
  native.evaluation_id === scope.evaluation_id &&
  native.execution_id === scope.execution_id;

const checkpointDiffers = (
  read: ReportEvidenceRead,
  entry: ReportEntry,
  checkpoint: ReportCheckpoint,
) => {
  const native = 'source' in checkpoint ? checkpoint.source : checkpoint;
  return (
    !sameTrial(native, entry) ||
    !sameExecution(native, read.scope) ||
    native.config_sha256 !== read.summary.config_sha256 ||
    !native.redaction_checked ||
    ('source' in checkpoint && checkpoint.source_checkpoint.sha256 !== entry.checkpoint?.sha256)
  );
};

const readReportCheckpoint = async (
  read: ReportEvidenceRead,
  entry: ReportEntry,
  indexed: NonNullable<ReportEntry['checkpoint']>,
) => {
  const reference = entry.grading_revision?.checkpoint ?? indexed;
  if (!reference.key.startsWith(read.transfer.prefix + '/')) {
    throw new Error('Trial checkpoint escaped its frozen execution.');
  }
  await read.transfer.grant(reference.bytes, 1);
  const checkpoint: ReportCheckpoint = entry.grading_revision
    ? await readControllerSavedMetadata(
        read.store,
        read.bucket,
        reference,
        controllerSavedTrialCheckpointSchema,
        read.signal,
      )
    : await readControllerSavedMetadata(
        read.store,
        read.bucket,
        reference,
        controllerTrialCheckpointSchema,
        read.signal,
      );
  if (checkpointDiffers(read, entry, checkpoint)) {
    throw new Error('Report checkpoint differs from the indexed trial.');
  }
  return {
    checkpoint,
    bytes: reference.bytes + checkpoint.files.reduce((total, file) => total + file.bytes, 0),
  };
};

/** Reads every selected checkpoint in ordinal order; false when one is missing or the disk is too small. */
const selectReportCheckpoints = async (read: ReportEvidenceRead) => {
  const selected: ReportCheckpoint[] = [];
  let ref = read.summary.result_pages;
  let bytes = 0;
  while (ref) {
    const page = await readReportPage(read, ref);
    for (const entry of page.entries) {
      if (!entry.checkpoint) {
        return false;
      }
      const loaded = await readReportCheckpoint(read, entry, entry.checkpoint);
      bytes += loaded.bytes;
      if (entry.ordinal !== selected.length || selected.length >= read.summary.result_entries) {
        throw new Error('Report evidence differs from its selected ordinals.');
      }
      if (bytes > read.diskBytes) {
        return false;
      }
      selected.push(loaded.checkpoint);
    }
    ref = page.next;
  }
  if (selected.length !== read.summary.result_entries) {
    throw new Error('Report evidence is missing selected trials.');
  }
  return selected;
};

const writeReportEvidence = async (read: ReportEvidenceRead, selected: ReportCheckpoint[]) => {
  const failedJudges = await readControllerReportJudgeFailures(read.pool, read.scope);
  for (const [ordinal, checkpoint] of selected.entries()) {
    const target = join(read.directory, String(ordinal));
    await stageCapturedFiles(
      read.store,
      read.bucket,
      read.transfer,
      target,
      checkpoint.files,
      read.signal,
    );
    await writeFile(join(target, 'checkpoint.json'), JSON.stringify(checkpoint), {
      flag: 'wx',
      mode: 0o444,
    });
    const trialId = 'source' in checkpoint ? checkpoint.attempt.trial_id : checkpoint.trial_id;
    if (failedJudges.has(trialId)) {
      await writeFile(join(target, 'judge-failed'), '', { flag: 'wx', mode: 0o444 });
    }
  }
};

export const stageControllerReportEvidence = async (input: ReportEvidenceInput) => {
  if (reportSummaryRefused(input.summary)) {
    return false;
  }
  const scope = controllerActionClaimSchema.strip().parse(input.summary);
  const read = { ...input, scope, transfer: controllerReportTransfer(input.pool, scope) };
  const selected = await selectReportCheckpoints(read);
  if (!selected) {
    return false;
  }
  await writeReportEvidence(read, selected);
  return true;
};
