import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerTrialCheckpointSchema,
  nativeCheckpointLimits,
  trialAt,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { apiClientError, requestApiJson } from '../../client.ts';
import { writeLocalJson } from '../../files/local.ts';
import { jsonHash } from '../setup/definition.ts';
import {
  executionDiffers,
  readControllerResultPage,
  type ControllerDownload,
  type ControllerDownloadExecution,
  type ControllerResultEntry,
} from './controller.ts';
import { downloadSavedGrading } from './download-saved-grading.ts';
import { createDownloadDirectory, writeArtifact } from './transfer.ts';
import { retainedReportPath, type DownloadReportTrial } from './report.ts';

type NativeTrial = {
  entry: ControllerResultEntry;
  checkpoint: NonNullable<ControllerResultEntry['checkpoint']>;
  reportTrial: DownloadReportTrial;
};

const selectedTrialAt = (run: ControllerDownloadExecution, ordinal: number) => {
  const { execution } = run.context;
  return trialAt(
    run.manifest.execution_id,
    execution.config_snapshot,
    execution.selection_manifest?.ordinals?.[ordinal] ?? ordinal,
  );
};

const assertSelectedEntry = (
  run: ControllerDownloadExecution,
  entry: ControllerResultEntry,
  ordinal: number,
) => {
  const selected = selectedTrialAt(run, ordinal);
  if (
    entry.ordinal !== ordinal ||
    entry.trial_id !== selected.trial_id ||
    entry.scenario_id !== selected.scenario_id ||
    entry.coding_agent_index !== selected.coding_agent_index ||
    entry.repetition !== selected.repetition
  ) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'The result page contains a different selected trial.',
    );
  }
};

const entryReportTrial = (
  config: ControllerDownload['context']['execution']['config_snapshot'],
  entry: ControllerResultEntry,
): DownloadReportTrial => {
  const agent = config.agents[entry.coding_agent_index];
  return {
    scenario: entry.scenario_id,
    agent: agent ? `${agent.kind} · ${agent.model}` : String(entry.coding_agent_index + 1),
    repetition: entry.repetition,
    status: entry.task_may_have_started ? entry.status : `${entry.status} (never started)`,
    verdict: entry.grading_revision?.verdict ?? entry.grading?.verdict ?? 'incomplete',
    report: null,
    evidence: null,
    savedGrade: null,
  };
};

const nativeInputsDiffer = (
  native: z.infer<typeof controllerTrialCheckpointSchema>,
  manifest: ControllerDownload['manifest'],
) =>
  native.action_revision > manifest.action_revision ||
  native.config_sha256 !== manifest.config_sha256 ||
  native.input_sha256 !== manifest.input_sha256 ||
  native.preparation_sha256 !== manifest.preparation_sha256;

const readNativeCheckpoint = async (
  run: ControllerDownloadExecution,
  root: string,
  trial: NativeTrial,
) => {
  const native = await requestApiJson(
    run.context.account.origin,
    run.context.account.key,
    `${root}/checkpoint`,
    controllerTrialCheckpointSchema,
    { maxBytes: nativeCheckpointLimits.metadata, timeoutMs: null, signal: run.signal },
  );
  const canonical = canonicalJson(toJsonValue(native));
  if (
    canonical.hash !== trial.checkpoint.sha256 ||
    canonical.bytes.length !== trial.checkpoint.bytes ||
    executionDiffers(native, run.manifest) ||
    native.trial_id !== trial.entry.trial_id ||
    native.attempt !== trial.entry.attempt ||
    nativeInputsDiffer(native, run.manifest)
  ) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'Native evidence differs from the parent result index.',
    );
  }
  return { native, hash: canonical.hash };
};

/** Download one indexed trial's native checkpoint, then its saved grading when one exists. */
const downloadTrialEvidence = async (run: ControllerDownloadExecution, trial: NativeTrial) => {
  const { entry, reportTrial } = trial;
  const root = `${run.context.root}/trials/${encodeURIComponent(entry.trial_id)}/attempts/${String(entry.attempt)}`;
  const { native, hash } = await readNativeCheckpoint(run, root, trial);
  const directory = await createDownloadDirectory(
    join(run.output, 'trial-results', String(entry.ordinal)),
    native.files.map((file) => file.path),
  );
  const receipt = join(directory, '.malm-download.json');
  const state = {
    schema_version: 1,
    checkpoint_sha256: trial.checkpoint.sha256,
    manifest: native,
  };
  await writeLocalJson(receipt, toJsonValue({ ...state, complete: false }), true);
  for (const [index, file] of native.files.entries()) {
    await writeArtifact(
      run.context.account,
      `${root}/artifacts/${String(index)}`,
      directory,
      file,
      run.signal,
    );
    run.tally.files++;
    run.tally.bytes += file.bytes;
  }
  await writeLocalJson(receipt, toJsonValue({ ...state, complete: true }));
  run.tally.checkpoints++;
  const relativeDirectory = `trial-results/${String(entry.ordinal)}`;
  const nativeReport = await retainedReportPath(directory, native.files);
  reportTrial.report = nativeReport ? `${relativeDirectory}/${nativeReport}` : null;
  reportTrial.evidence = relativeDirectory;
  const grading = entry.grading_revision;
  if (grading) {
    await downloadSavedGrading(run, {
      entry,
      grading,
      root,
      native,
      nativeHash: hash,
      directory,
      reportTrial,
    });
  }
};

const downloadStats = (trials: number, tally: ControllerDownloadExecution['tally']) => ({
  trials,
  checkpoints: tally.checkpoints,
  files: tally.files,
  bytes: tally.bytes,
  ...(tally.gradingRevisions ? { grading_revisions: tally.gradingRevisions } : {}),
});

/** Walk one bounded page at a time; each native checkpoint keeps its original inventory and limits. */
export const downloadControllerTrials = async (download: ControllerDownload) => {
  const { context, manifest, output, signal } = download;
  const baseline = jsonHash(manifest);
  if (context.hash !== baseline) {
    throw apiClientError('RESULT_SCOPE_INVALID', 'The parent checkpoint changed before download.');
  }
  const run = { ...download, tally: { files: 0, bytes: 0, checkpoints: 0, gradingRevisions: 0 } };
  let reference = manifest.result_pages;
  let ordinal = 0;
  const reportTrials: DownloadReportTrial[] = [];
  await mkdir(join(output, 'trial-results'), { mode: 0o700 });
  await mkdir(join(output, 'result-pages'), { mode: 0o700 });
  while (reference) {
    const page = await readControllerResultPage({ context, manifest, reference, baseline, signal });
    if (ordinal + page.entries.length > manifest.result_entries) {
      throw apiClientError(
        'RESULT_SCOPE_INVALID',
        'The parent result page differs from its frozen checkpoint.',
      );
    }
    await writeLocalJson(
      join(output, 'result-pages', `${String(ordinal)}.json`),
      toJsonValue(page),
      true,
    );
    for (const entry of page.entries) {
      assertSelectedEntry(run, entry, ordinal);
      ordinal++;
      const reportTrial = entryReportTrial(context.execution.config_snapshot, entry);
      reportTrials.push(reportTrial);
      if (!entry.checkpoint) {
        continue;
      }
      await downloadTrialEvidence(run, { entry, checkpoint: entry.checkpoint, reportTrial });
    }
    reference = page.next;
  }
  if (ordinal !== manifest.result_entries) {
    throw apiClientError(
      'RESULT_INCOMPLETE',
      'The parent result index ended before all retained entries were read.',
    );
  }
  return { reportTrials, stats: downloadStats(ordinal, run.tally) };
};
