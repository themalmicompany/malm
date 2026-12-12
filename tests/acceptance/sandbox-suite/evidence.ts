/**
 * Whether an evidence download is complete: every receipt says complete, each
 * trial's inventory has the files a finished trial should have, and every listed
 * file is on disk at the recorded size. The CLI verifies digests while
 * downloading; this check proves the run kept the evidence it recorded.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { parseJson } from '@malm/contracts';

import { harborEvidenceLayout } from '../../../apps/evals/src/evidence/harbor/evidence-layout.ts';
import { evidenceReceiptSchema } from './suite.schema.ts';

type Receipt = ReturnType<typeof evidenceReceiptSchema.parse>;

type DownloadedTrial = {
  /** The directory holding this trial's downloaded files. */
  readonly directory: string;
  readonly receipt: Receipt;
};

const resultSuffix = `/${harborEvidenceLayout.result}`;
const trajectorySuffix = `/${harborEvidenceLayout.taskTrajectory}`;
const invocationSegment = `/${harborEvidenceLayout.taskAgentDirectory}/cli-invocations/`;

export const inventoryProblems = (
  files: readonly { readonly path: string; readonly bytes: number }[],
): readonly string[] => {
  const problems: string[] = [];
  if (!files.some((file) => file.path.endsWith(resultSuffix))) {
    problems.push('no result.json');
  }
  if (!files.some((file) => file.path.endsWith(trajectorySuffix))) {
    problems.push('no task trajectory');
  }
  if (!files.some((file) => file.path.includes(invocationSegment))) {
    problems.push('no CLI invocation records');
  }
  return problems;
};

const readReceipt = async (directory: string): Promise<DownloadedTrial> => {
  const receipt = evidenceReceiptSchema.parse(
    parseJson(await readFile(join(directory, '.malm-download.json'), 'utf8')),
  );
  return { directory, receipt };
};

/** Every trial directory under the download's `trial-results`, in ordinal order. */
const readDownloadedTrials = async (
  downloadDirectory: string,
): Promise<readonly DownloadedTrial[]> => {
  const root = join(downloadDirectory, 'trial-results');
  if (!existsSync(root)) {
    return [];
  }
  const entries = await readdir(root, { withFileTypes: true });
  const trials: DownloadedTrial[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      trials.push(await readReceipt(join(root, entry.name)));
    }
  }
  return trials;
};

const fileProblem = async (trial: DownloadedTrial, file: { path: string; bytes: number }) => {
  try {
    const observed = await stat(join(trial.directory, file.path));
    return observed.size === file.bytes ? null : `size differs: ${file.path}`;
  } catch {
    return `missing: ${file.path}`;
  }
};

const trialProblems = async (trial: DownloadedTrial): Promise<readonly string[]> => {
  const problems: string[] = [];
  if (!trial.receipt.complete) {
    problems.push('download receipt is incomplete');
  }
  problems.push(...inventoryProblems(trial.receipt.manifest.files));
  for (const file of trial.receipt.manifest.files) {
    const problem = await fileProblem(trial, file);
    if (problem !== null) {
      problems.push(problem);
    }
  }
  return problems;
};

export const inspectDownloadedEvidence = async (
  downloadDirectory: string,
): Promise<readonly string[]> => {
  const trials = await readDownloadedTrials(downloadDirectory);
  if (trials.length === 0) {
    return ['no trial evidence downloaded'];
  }
  const problems: string[] = [];
  for (const trial of trials) {
    problems.push(...(await trialProblems(trial)));
  }
  return problems;
};
