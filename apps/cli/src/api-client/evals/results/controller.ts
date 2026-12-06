import { mkdir, copyFile, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, jsonValueSchema, toJsonValue, sha256 } from '@malm/contracts';
import {
  controllerResultPageResponseSchema,
  controllerTrialCheckpointSchema,
  nativeCheckpointLimits,
  trialAt,
  trialSelectionBatch,
  trialSelectionIncludes,
  executionTrialPageSchema,
  controllerSavedTrialCheckpointSchema,
  controllerActionClaimSchema,
  savedCheckpointLimits,
  gradeSchema,
} from '@malm/eval-contracts';
import type { controllerExecutionCheckpointSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { apiClientError, requestApiJson } from '../../client.ts';
import { readLocalJson, writeLocalJson } from '../../files/local.ts';
import { jsonHash } from '../setup/definition.ts';
import type { loadEvidence } from './context.ts';
import { createDownloadDirectory, createArtifactDirectories, writeArtifact } from './transfer.ts';
import { retainedReportPath, type DownloadReportTrial } from './report.ts';

/** Resolve only the explicit saved selection; a single-trial request never scans a large matrix. */
export const selectControllerTrials = async (
  context: Awaited<ReturnType<typeof loadEvidence>>,
  manifest: z.infer<typeof controllerExecutionCheckpointSchema>,
  ids: string[],
  signal: AbortSignal,
  rerun: boolean,
) => {
  const selection = context.execution.selection_manifest;
  if (
    !selection ||
    manifest.selection_sha256 !== selection.sha256 ||
    new Set(ids).size !== ids.length
  ) {
    throw apiClientError(
      'SAVED_SELECTION_INVALID',
      'Select unique trial IDs from the frozen parent checkpoint.',
    );
  }
  const selected = [...ids];
  if (!selected.length) {
    for (let offset = 0; offset < selection.count; offset += 250) {
      const batch = trialSelectionBatch(
        context.execution.id,
        context.execution.config_snapshot,
        selection,
        offset,
        250,
      );
      for (const trial of batch) {
        selected.push(trial.trial_id);
      }
    }
  }
  const attempts = [];
  for (const id of selected) {
    if (!trialSelectionIncludes(selection, context.execution.config_snapshot, id)) {
      throw apiClientError(
        'SAVED_SELECTION_INVALID',
        'Select trial IDs from the frozen execution.',
      );
    }
    const trial = await requestApiJson(
      context.account.origin,
      context.account.key,
      `${context.root}/trials/${encodeURIComponent(id)}`,
      executionTrialPageSchema.shape.items.element,
      { maxBytes: 16384, timeoutMs: null, signal },
    );
    if (
      trial.trial_id !== id ||
      trial.is_retained ||
      !(
        manifest.status === 'unknown'
          ? rerun
            ? ['completed', 'failed', 'cancelled', 'unknown']
            : ['completed']
          : ['completed', 'failed', 'cancelled']
      ).includes(trial.status) ||
      manifest.selection_sha256 !== selection.sha256
    ) {
      throw apiClientError(
        'SAVED_SELECTION_INVALID',
        'The selected attempts are not finalized under this parent checkpoint.',
      );
    }
    attempts.push({ trial_id: trial.trial_id, attempt: trial.attempt });
  }
  return attempts;
};

/** Verify one immutable result page against the parent checkpoint before reading its entries. */
export const readControllerResultPage = async (
  context: Pick<Awaited<ReturnType<typeof loadEvidence>>, 'account' | 'root' | 'hash'>,
  manifest: z.infer<typeof controllerExecutionCheckpointSchema>,
  reference: NonNullable<z.infer<typeof controllerExecutionCheckpointSchema>['result_pages']>,
  baseline: string,
  signal: AbortSignal,
) => {
  const cursor = Buffer.from(canonicalJson(toJsonValue(reference)).bytes).toString('base64url');
  const response = await requestApiJson(
    context.account.origin,
    context.account.key,
    `${context.root}/result-pages?baseline=${baseline}&cursor=${cursor}`,
    controllerResultPageResponseSchema,
    { maxBytes: nativeCheckpointLimits.metadata + 1024, timeoutMs: null, signal },
  );
  const page = response.page;
  const encoded = page ? canonicalJson(toJsonValue(page)) : null;
  if (
    !page ||
    !encoded ||
    response.checkpoint_sha256 !== context.hash ||
    encoded.hash !== reference.sha256 ||
    encoded.bytes.length !== reference.bytes ||
    page.org_id !== manifest.org_id ||
    page.evaluation_id !== manifest.evaluation_id ||
    page.execution_id !== manifest.execution_id ||
    page.request_id !== manifest.request_id ||
    page.action_revision !== manifest.action_revision ||
    page.controller_id !== manifest.controller_id ||
    page.selection_sha256 !== manifest.selection_sha256
  ) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'The parent result page differs from its frozen checkpoint.',
    );
  }
  return page;
};

/** Walk one bounded page at a time; each native checkpoint keeps its original inventory and limits. */
export const downloadControllerTrials = async (
  context: Pick<
    Awaited<ReturnType<typeof loadEvidence>>,
    'account' | 'execution' | 'root' | 'hash'
  >,
  manifest: z.infer<typeof controllerExecutionCheckpointSchema>,
  output: string,
  signal: AbortSignal,
) => {
  const baseline = jsonHash(manifest);
  if (context.hash !== baseline) {
    throw apiClientError('RESULT_SCOPE_INVALID', 'The parent checkpoint changed before download.');
  }
  let reference = manifest.result_pages;
  let ordinal = 0,
    files = 0,
    bytes = 0,
    checkpoints = 0;
  let gradingRevisions = 0;
  const reportTrials: DownloadReportTrial[] = [];
  await mkdir(join(output, 'trial-results'), { mode: 0o700 });
  await mkdir(join(output, 'result-pages'), { mode: 0o700 });
  while (reference) {
    const page = await readControllerResultPage(context, manifest, reference, baseline, signal);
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
      const selection = context.execution.selection_manifest;
      const selected = trialAt(
        manifest.execution_id,
        context.execution.config_snapshot,
        selection?.ordinals?.[ordinal] ?? ordinal,
      );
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
      ordinal++;
      const config = context.execution.config_snapshot;
      const agent = config.agents[entry.coding_agent_index];
      const reportTrial: DownloadReportTrial = {
        scenario: entry.scenario_id,
        agent: agent ? `${agent.kind} · ${agent.model}` : String(entry.coding_agent_index + 1),
        repetition: entry.repetition,
        status: entry.task_may_have_started ? entry.status : `${entry.status} (never started)`,
        verdict: entry.grading_revision?.verdict ?? entry.grading?.verdict ?? 'incomplete',
        report: null,
        evidence: null,
        savedGrade: null,
      };
      reportTrials.push(reportTrial);
      if (!entry.checkpoint) {
        if (entry.task_may_have_started) {
          throw apiClientError('RESULT_INCOMPLETE', 'Started trial evidence is missing.');
        }
        continue;
      }
      const root = `${context.root}/trials/${encodeURIComponent(entry.trial_id)}/attempts/${String(entry.attempt)}`;
      const native = await requestApiJson(
        context.account.origin,
        context.account.key,
        `${root}/checkpoint`,
        controllerTrialCheckpointSchema,
        { maxBytes: nativeCheckpointLimits.metadata, timeoutMs: null, signal },
      );
      const canonical = canonicalJson(toJsonValue(native));
      if (
        canonical.hash !== entry.checkpoint.sha256 ||
        canonical.bytes.length !== entry.checkpoint.bytes ||
        native.org_id !== manifest.org_id ||
        native.evaluation_id !== manifest.evaluation_id ||
        native.execution_id !== manifest.execution_id ||
        native.trial_id !== entry.trial_id ||
        native.attempt !== entry.attempt ||
        native.action_revision > manifest.action_revision ||
        native.config_sha256 !== manifest.config_sha256 ||
        native.input_sha256 !== manifest.input_sha256 ||
        native.preparation_sha256 !== manifest.preparation_sha256
      ) {
        throw apiClientError(
          'RESULT_SCOPE_INVALID',
          'Native evidence differs from the parent result index.',
        );
      }
      const directory = await createDownloadDirectory(
        join(output, 'trial-results', String(entry.ordinal)),
        native.files.map((file) => file.path),
      );
      const receipt = join(directory, '.malm-download.json');
      const state = {
        schema_version: 1,
        checkpoint_sha256: entry.checkpoint.sha256,
        manifest: native,
      };
      await writeLocalJson(receipt, toJsonValue({ ...state, complete: false }), true);
      for (const [index, file] of native.files.entries()) {
        await writeArtifact(
          context.account,
          `${root}/artifacts/${String(index)}`,
          directory,
          file,
          signal,
        );
        files++;
        bytes += file.bytes;
      }
      await writeLocalJson(receipt, toJsonValue({ ...state, complete: true }));
      checkpoints++;
      const relativeDirectory = `trial-results/${String(entry.ordinal)}`;
      const nativeReport = await retainedReportPath(directory, native.files);
      reportTrial.report = nativeReport ? `${relativeDirectory}/${nativeReport}` : null;
      reportTrial.evidence = relativeDirectory;
      const grading = entry.grading_revision;
      if (grading) {
        const savedRoot = `${root}/grades/${encodeURIComponent(grading.grade_id)}`;
        const revised = await requestApiJson(
          context.account.origin,
          context.account.key,
          `${savedRoot}/checkpoint`,
          controllerSavedTrialCheckpointSchema,
          { maxBytes: savedCheckpointLimits.metadata, timeoutMs: null, signal },
        );
        const encoded = canonicalJson(toJsonValue(revised));
        const grade = revised.attempt.grade;
        if (
          !grade ||
          encoded.hash !== grading.checkpoint.sha256 ||
          encoded.bytes.length !== grading.checkpoint.bytes ||
          jsonHash(controllerActionClaimSchema.strip().parse(revised)) !==
            jsonHash(controllerActionClaimSchema.strip().parse(grading)) ||
          jsonHash(revised.source) !== canonical.hash ||
          revised.source_checkpoint.sha256 !== canonical.hash ||
          revised.files.find((f) => f.path === grade)?.sha256 !== grading.grade_sha256
        ) {
          throw apiClientError(
            'RESULT_SCOPE_INVALID',
            'Saved grading differs from the acknowledged parent and original trial.',
          );
        }
        if (gradingRevisions === 0) {
          await mkdir(join(output, 'grading-revisions'), { mode: 0o700 });
        }
        const revisedDirectory = await createDownloadDirectory(
          join(output, 'grading-revisions', String(entry.ordinal)),
          revised.files.map((f) => f.path),
        );
        const revisedReceipt = join(revisedDirectory, '.malm-download.json');
        const revisedState = {
          schema_version: 1,
          protocol: 'controller_saved_download_v1',
          checkpoint_sha256: encoded.hash,
          manifest: revised,
          head: grading,
        };
        await writeLocalJson(
          revisedReceipt,
          toJsonValue({ ...revisedState, complete: false }),
          true,
        );
        for (const [index, file] of revised.files.entries()) {
          const original = native.files.find(
            (f) => f.path === file.path && f.sha256 === file.sha256 && f.bytes === file.bytes,
          );
          if (original) {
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
          } else {
            await writeArtifact(
              context.account,
              `${savedRoot}/artifacts/${String(index)}`,
              revisedDirectory,
              file,
              signal,
            );
          }
          files++;
          bytes += file.bytes;
        }
        await writeLocalJson(revisedReceipt, toJsonValue({ ...revisedState, complete: true }));
        gradingRevisions++;
        reportTrial.savedGrade = `grading-revisions/${String(entry.ordinal)}/${grade}`;
        const saved = gradeSchema.safeParse(
          await readLocalJson(join(revisedDirectory, grade), jsonValueSchema, 1024 ** 2),
        );
        if (
          saved.success &&
          saved.data.execution_id === manifest.execution_id &&
          saved.data.trial_id === entry.trial_id
        ) {
          reportTrial.savedReviews = saved.data.reviews;
        }
      }
    }
    reference = page.next;
  }
  if (ordinal !== manifest.result_entries) {
    throw apiClientError(
      'RESULT_INCOMPLETE',
      'The parent result index ended before all retained entries were read.',
    );
  }
  return {
    reportTrials,
    stats: {
      trials: ordinal,
      checkpoints,
      files,
      bytes,
      ...(gradingRevisions ? { grading_revisions: gradingRevisions } : {}),
    },
  };
};
