import { mkdir, copyFile, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, jsonValueSchema, toJsonValue, sha256 } from '@malm/contracts';
import {
  controllerSavedTrialCheckpointSchema,
  controllerActionClaimSchema,
  savedCheckpointLimits,
  gradeSchema,
  type controllerTrialCheckpointSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { apiClientError, requestApiJson } from '../../client.ts';
import { readLocalJson, writeLocalJson } from '../../files/local.ts';
import { jsonHash } from '../setup/definition.ts';
import type { ControllerDownloadExecution, ControllerResultEntry } from './controller.ts';
import { createDownloadDirectory, createArtifactDirectories, writeArtifact } from './transfer.ts';
import type { DownloadReportTrial } from './report.ts';

type NativeCheckpoint = z.infer<typeof controllerTrialCheckpointSchema>;
type CheckpointFile = NativeCheckpoint['files'][number];

type SavedGradingTrial = {
  entry: ControllerResultEntry;
  grading: NonNullable<ControllerResultEntry['grading_revision']>;
  root: string;
  native: NativeCheckpoint;
  nativeHash: string;
  directory: string;
  reportTrial: DownloadReportTrial;
};

const savedSourceDiffers = (
  revised: z.infer<typeof controllerSavedTrialCheckpointSchema>,
  nativeHash: string,
) => jsonHash(revised.source) !== nativeHash || revised.source_checkpoint.sha256 !== nativeHash;

const readSavedCheckpoint = async (
  run: ControllerDownloadExecution,
  savedRoot: string,
  trial: SavedGradingTrial,
) => {
  const { grading, nativeHash } = trial;
  const revised = await requestApiJson(
    run.context.account.origin,
    run.context.account.key,
    `${savedRoot}/checkpoint`,
    controllerSavedTrialCheckpointSchema,
    { maxBytes: savedCheckpointLimits.metadata, timeoutMs: null, signal: run.signal },
  );
  const encoded = canonicalJson(toJsonValue(revised));
  const grade = revised.attempt.grade;
  if (
    !grade ||
    encoded.hash !== grading.checkpoint.sha256 ||
    encoded.bytes.length !== grading.checkpoint.bytes ||
    jsonHash(controllerActionClaimSchema.strip().parse(revised)) !==
      jsonHash(controllerActionClaimSchema.strip().parse(grading)) ||
    savedSourceDiffers(revised, nativeHash) ||
    revised.files.find((f) => f.path === grade)?.sha256 !== grading.grade_sha256
  ) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'Saved grading differs from the acknowledged parent and original trial.',
    );
  }
  return { revised, hash: encoded.hash, grade };
};

const syncDirectories = async (parents: Set<string>) => {
  for (const parent of parents) {
    const folder = await open(
      parent,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  }
};

/** Copy a file the saved grading kept unchanged from the native download, then verify and fsync it. */
const copyNativeFile = async (
  directory: string,
  revisedDirectory: string,
  file: CheckpointFile,
) => {
  const { parents } = await createArtifactDirectories(revisedDirectory, file.path);
  const destination = join(revisedDirectory, file.path);
  await copyFile(join(directory, file.path), destination, constants.COPYFILE_EXCL);
  const copied = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const body = await copied.readFile();
    if (body.length !== file.bytes || sha256(body) !== file.sha256) {
      throw apiClientError(
        'RESULT_SCOPE_INVALID',
        'Copied native evidence changed during saved grading download.',
      );
    }
    await copied.sync();
  } finally {
    await copied.close();
  }
  await syncDirectories(parents);
};

/** Download a trial's saved grading revision beside its already verified native evidence. */
export const downloadSavedGrading = async (
  run: ControllerDownloadExecution,
  trial: SavedGradingTrial,
) => {
  const { entry, grading, native, reportTrial } = trial;
  const savedRoot = `${trial.root}/grades/${encodeURIComponent(grading.grade_id)}`;
  const { revised, hash, grade } = await readSavedCheckpoint(run, savedRoot, trial);
  if (run.tally.gradingRevisions === 0) {
    await mkdir(join(run.output, 'grading-revisions'), { mode: 0o700 });
  }
  const revisedDirectory = await createDownloadDirectory(
    join(run.output, 'grading-revisions', String(entry.ordinal)),
    revised.files.map((f) => f.path),
  );
  const revisedReceipt = join(revisedDirectory, '.malm-download.json');
  const revisedState = {
    schema_version: 1,
    protocol: 'controller_saved_download_v1',
    checkpoint_sha256: hash,
    manifest: revised,
    head: grading,
  };
  await writeLocalJson(revisedReceipt, toJsonValue({ ...revisedState, complete: false }), true);
  for (const [index, file] of revised.files.entries()) {
    const original = native.files.some(
      (f) => f.path === file.path && f.sha256 === file.sha256 && f.bytes === file.bytes,
    );
    if (original) {
      await copyNativeFile(trial.directory, revisedDirectory, file);
    } else {
      await writeArtifact(
        run.context.account,
        `${savedRoot}/artifacts/${String(index)}`,
        revisedDirectory,
        file,
        run.signal,
      );
    }
    run.tally.files++;
    run.tally.bytes += file.bytes;
  }
  await writeLocalJson(revisedReceipt, toJsonValue({ ...revisedState, complete: true }));
  run.tally.gradingRevisions++;
  reportTrial.savedGrade = `grading-revisions/${String(entry.ordinal)}/${grade}`;
  const saved = gradeSchema.safeParse(
    await readLocalJson(join(revisedDirectory, grade), jsonValueSchema, 1024 ** 2),
  );
  if (
    saved.success &&
    saved.data.execution_id === run.manifest.execution_id &&
    saved.data.trial_id === entry.trial_id
  ) {
    reportTrial.savedReviews = saved.data.reviews;
  }
};
