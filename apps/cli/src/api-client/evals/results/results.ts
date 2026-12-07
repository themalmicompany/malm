import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { toJsonValue, parseJson } from '@malm/contracts';
import {
  checkpointJsonBytes,
  gradeSchema,
  runRecordSchema,
  isControlCheckpoint,
  trialGradeVerdict,
  type controllerExecutionCheckpointSchema,
  type executionSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { accountArguments } from '../../account.ts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { ApiHttpError, apiClientError, requestApiJson } from '../../client.ts';
import { writeLocalJson } from '../../files/local.ts';
import { jsonHash } from '../setup/definition.ts';
import {
  artifactBytes,
  createDownloadOutputDirectory,
  writeArtifact,
  resultError,
} from './transfer.ts';
import { loadEvidence, unchanged } from './context.ts';
import { loadAttemptEvidence, unchangedAttemptEvidence } from '../history/evidence.ts';
import {
  resultOptionsSchema,
  downloadOptionsSchema,
  interactiveReportResponseSchema,
} from './results.schema.ts';
import { downloadControllerTrials, readControllerResultPage } from './controller.ts';
import { retainedReportPath, writeDownloadReport } from './report.ts';

const jsonArtifact = async <T extends z.ZodType>(
  context: Awaited<ReturnType<typeof loadEvidence>>,
  path: string,
  schema: T,
  signal: AbortSignal,
): Promise<z.infer<T>> => {
  const index = context.manifest?.files.findIndex((file) => file.path === path) ?? -1;
  const file = context.manifest?.files[index];
  if (!file || !context.manifest || file.bytes > checkpointJsonBytes(context.manifest, path)) {
    throw apiClientError('RESULT_INCOMPLETE', 'Required result metadata is missing or oversized.');
  }
  const chunks: Uint8Array[] = [];
  await artifactBytes(
    context.account,
    `${context.root}/artifacts/${String(index)}`,
    file,
    (chunk) => {
      chunks.push(chunk);
      return Promise.resolve();
    },
    signal,
  );
  return schema.parse(parseJson(Buffer.concat(chunks).toString('utf8')));
};
const judgePreview = (context: Awaited<ReturnType<typeof loadEvidence>>, trialId: string) => ({
  message:
    'Independent reviews are incomplete. Preview recovery using this trial’s saved evidence.',
  next_action: {
    argv: [
      'malm',
      ...accountArguments(context.account),
      'execution',
      'review',
      '--evaluation',
      context.execution.evaluation_id,
      '--execution',
      context.execution.id,
      '--trial',
      trialId,
      '--dry-run',
    ],
    cwd: process.cwd(),
  },
});

/** Name the first indexed trial whose final verdict is still incomplete; stop at the first match. */
const firstIncompleteTrial = async (
  context: Awaited<ReturnType<typeof loadEvidence>>,
  manifest: z.infer<typeof controllerExecutionCheckpointSchema>,
  signal: AbortSignal,
) => {
  const baseline = jsonHash(manifest);
  let reference = manifest.result_pages;
  let entries = 0;
  while (reference) {
    const page = await readControllerResultPage(context, manifest, reference, baseline, signal);
    entries += page.entries.length;
    if (entries > manifest.result_entries) {
      throw apiClientError(
        'RESULT_SCOPE_INVALID',
        'The parent result page differs from its frozen checkpoint.',
      );
    }
    const entry = page.entries.find(
      (item) =>
        (item.grading_revision?.verdict ?? item.grading?.verdict ?? 'incomplete') ===
          'incomplete' &&
        // Only a trial with independent reviews can be recovered by `malm execution review`.
        Boolean(
          context.execution.config_snapshot.scenarios.find(
            (scenario) => scenario.id === item.scenario_id,
          )?.expectations?.length,
        ),
    );
    if (entry) {
      return entry.trial_id;
    }
    reference = page.next;
  }
  return undefined;
};

/** The controller-recorded launch causes for failed or incomplete trials, when any exist. */
const failureCauses = (execution: z.infer<typeof executionSchema>) =>
  execution.kubernetes_status?.trial_failures.length
    ? execution.kubernetes_status.trial_failures
    : undefined;

const preparationFailure = (execution: z.infer<typeof executionSchema>) =>
  execution.kubernetes_status?.preparation_failure ?? undefined;

// Trial and reviewer processes must both be proven stopped; anything unproven stays unverified.
const processStop = (
  execution: z.infer<typeof executionSchema>,
): 'verified' | 'not_started' | 'unverified' => {
  const status = execution.kubernetes_status;
  if (!status || status.review_release.pending > 0) {
    return 'unverified';
  }
  const { stop } = status;
  const total = stop.verified + stop.not_started + stop.unverified;
  if (total === 0 || stop.unverified > 0) {
    return 'unverified';
  }
  return stop.verified > 0 ? 'verified' : 'not_started';
};

export const readResults = async (
  options: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof resultOptionsSchema>,
  signal?: AbortSignal,
  expectedAction?: Pick<
    z.infer<typeof executionSchema>['work_request'],
    'request_id' | 'action_revision'
  >,
) => {
  const parsed = resultOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw apiClientError(
      'RESULT_OPTIONS_INVALID',
      'Select valid execution IDs and, if supplied, a timer-safe timeout.',
    );
  }
  const query = parsed.data,
    deadline = AbortSignal.any([
      ...(query.timeout === undefined ? [] : [AbortSignal.timeout(query.timeout * 1000)]),
      ...(signal ? [signal] : []),
    ]);
  try {
    const context = await loadEvidence(options, query, deadline),
      { execution, manifest } = context;
    if (
      expectedAction &&
      (execution.work_request.request_id !== expectedAction.request_id ||
        execution.work_request.action_revision !== expectedAction.action_revision)
    ) {
      throw apiClientError(
        'RESULT_CHANGED',
        'The action changed while reading its results. Watch the new action explicitly; no execution was retried.',
      );
    }
    if (
      manifest &&
      'protocol' in manifest &&
      manifest.protocol === 'controller_execution_checkpoint_v1'
    ) {
      const grading = manifest.grading ?? {
        total: manifest.progress.total,
        passed: 0,
        failed: 0,
        incomplete: manifest.progress.total,
      };
      const verdict =
        !context.current ||
        execution.status !== 'completed' ||
        manifest.status !== 'completed' ||
        grading.incomplete
          ? 'incomplete'
          : grading.failed
            ? 'failed'
            : 'passed';
      const { selection_manifest: selection } = execution;
      let reviewTrial: string | undefined;
      if (
        verdict === 'incomplete' &&
        context.current &&
        execution.status === 'completed' &&
        execution.work_request.action === 'execute' &&
        manifest.status === 'completed' &&
        manifest.redaction_checked &&
        manifest.grading?.incomplete &&
        manifest.progress.completed === manifest.progress.total &&
        selection
      ) {
        reviewTrial = await firstIncompleteTrial(context, manifest, deadline);
      }
      await unchanged(context, deadline);
      return {
        data: {
          evaluation_id: execution.evaluation_id,
          execution_id: execution.id,
          current_request_id: execution.work_request.request_id,
          action_revision: execution.work_request.action_revision,
          status: execution.status,
          checkpoint_sha256: context.hash,
          evidence: 'available',
          verdict,
          grading,
          ...(failureCauses(execution) ? { trial_failures: failureCauses(execution) } : {}),
          ...(preparationFailure(execution)
            ? { preparation_failure: preparationFailure(execution) }
            : {}),
          ...(reviewTrial ? judgePreview(context, reviewTrial) : {}),
          ...(context.source ? { result_source: context.source } : {}),
          trial_index: { entries: manifest.result_entries, page_size: 100 },
          process_stop: processStop(execution),
        },
        exitCode: query.check ? (verdict === 'passed' ? 0 : verdict === 'failed' ? 2 : 3) : 0,
      };
    }
    const trials: { trial_id: string; attempt: number; complete: boolean; failed: boolean }[] = [];
    let pendingReviewTrial: string | undefined;
    let complete =
      context.current && execution.status === 'completed' && manifest?.status === 'completed';
    if (manifest && !isControlCheckpoint(manifest)) {
      const native = await jsonArtifact(context, 'execution.json', runRecordSchema, deadline);
      if (
        native.execution_id !== execution.id ||
        native.evaluation_id !== execution.evaluation_id ||
        jsonHash(native.config) !== manifest.config_sha256
      ) {
        throw apiClientError(
          'RESULT_SCOPE_INVALID',
          'The retained execution record differs from this execution.',
        );
      }
      complete &&=
        native.status === 'completed' &&
        !native.failure &&
        !native.finalization_errors?.length &&
        (('kind' in manifest && manifest.kind === 'grade') || !native.grading_errors?.length);
      for (const attempt of manifest.attempts) {
        const selected = execution.selected_trials.find(
          (item) => item.trial_id === attempt.trial_id,
        );
        const scenario = execution.config_snapshot.scenarios.find(
          (item) => item.id === selected?.scenario_id,
        );
        let graded = false,
          failed = false;
        if (attempt.grade) {
          const grade = await jsonArtifact(context, attempt.grade, gradeSchema, deadline);
          if (
            grade.execution_id !== execution.id ||
            grade.trial_id !== attempt.trial_id ||
            attempt.grade !== `grades/${attempt.trial_id}/${grade.grade_id}.json` ||
            jsonHash(grade.checks.requirements) !== jsonHash(scenario?.requirements ?? []) ||
            jsonHash(
              grade.reviews.map((review) => ({
                id: review.expectation_id,
                expectation: review.expectation,
              })),
            ) !== jsonHash(scenario?.expectations ?? [])
          ) {
            throw apiClientError(
              'RESULT_SCOPE_INVALID',
              'A retained grade differs from the selected trial requirements.',
            );
          }
          if (
            context.current &&
            'kind' in manifest &&
            (execution.work_request.action === 'grade' || execution.work_request.action === 'judge')
          ) {
            const revision = execution.work_request.grading_revisions.find(
              (item) => item.trial_id === attempt.trial_id,
            );
            if (
              revision &&
              (grade.grade_id !== revision.grade_id ||
                grade.created_at !== revision.created_at ||
                attempt.attempt !== revision.attempt)
            ) {
              throw apiClientError(
                'RESULT_SCOPE_INVALID',
                'A graded grade differs from its allocated revision.',
              );
            }
          }
          if (
            context.current &&
            execution.status === 'completed' &&
            manifest.status === 'completed' &&
            manifest.redaction_checked &&
            attempt.status === 'completed' &&
            grade.reviews.some((review) => review.grade === 'pending')
          ) {
            pendingReviewTrial ??= attempt.trial_id;
          }
          graded = trialGradeVerdict(attempt, grade) !== 'incomplete';
          failed =
            grade.checks.findings.some((finding) => finding.verdict === 'fail') ||
            grade.reviews.some((review) => review.grade === 'failed');
        }
        trials.push({
          trial_id: attempt.trial_id,
          attempt: attempt.attempt,
          complete: graded,
          failed,
        });
        complete &&= graded;
      }
      await unchanged(context, deadline);
    }
    const verdict = complete
      ? trials.some((trial) => trial.failed)
        ? 'failed'
        : 'passed'
      : 'incomplete';
    return {
      data: {
        evaluation_id: execution.evaluation_id,
        execution_id: execution.id,
        current_request_id: execution.work_request.request_id,
        action_revision: execution.work_request.action_revision,
        status: execution.status,
        checkpoint_sha256: context.hash,
        evidence: manifest ? 'available' : 'unavailable',
        ...(context.source ? { result_source: context.source } : {}),
        verdict,
        ...(pendingReviewTrial ? judgePreview(context, pendingReviewTrial) : {}),
        ...(failureCauses(execution) ? { trial_failures: failureCauses(execution) } : {}),
        ...(preparationFailure(execution)
          ? { preparation_failure: preparationFailure(execution) }
          : {}),
        trials,
        process_stop: processStop(execution),
        ...(execution.observation ? { observation: execution.observation } : {}),
      },
      exitCode: query.check ? (verdict === 'passed' ? 0 : verdict === 'failed' ? 2 : 3) : 0,
    };
  } catch (error) {
    throw resultError(error instanceof Error ? error : new Error(), false);
  }
};

export const downloadEvidence = async (
  options: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof downloadOptionsSchema>,
  signal?: AbortSignal,
) => {
  const parsed = downloadOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw apiClientError(
      'DOWNLOAD_OPTIONS_INVALID',
      'Select valid execution IDs, a new output directory and timeout; use --trial and --attempt together.',
    );
  }
  const query = parsed.data,
    deadline = AbortSignal.any([
      ...(query.timeout === undefined ? [] : [AbortSignal.timeout(query.timeout * 1000)]),
      ...(signal ? [signal] : []),
    ]);
  try {
    const context =
      query.trial !== undefined && query.attempt !== undefined
        ? await loadAttemptEvidence(
            options,
            { ...query, trial: query.trial, attempt: query.attempt },
            deadline,
          )
        : await loadEvidence(options, query, deadline);
    if (!context.manifest) {
      throw apiClientError(
        'RESULT_INCOMPLETE',
        'No verified evidence checkpoint is available to download.',
      );
    }
    const output = await createDownloadOutputDirectory(
      query.output,
      context.manifest.files.map((file) => file.path),
    );
    const receipt = join(output, '.malm-download.json');
    const historical =
      'historical_attempt' in context ? { historical_attempt: context.historical_attempt } : {};
    const state = {
      schema_version: 1,
      origin: context.account.origin,
      organization_id: context.execution.org_id,
      evaluation_id: query.evaluation,
      execution_id: query.execution,
      checkpoint_sha256: context.hash,
      manifest: context.manifest,
      ...historical,
      ...(context.source
        ? {
            current_request_id: context.execution.work_request.request_id,
            result_source: context.source,
          }
        : {}),
    };
    await writeLocalJson(receipt, toJsonValue({ ...state, complete: false }), true);
    for (const [index, file] of context.manifest.files.entries()) {
      await writeArtifact(
        context.account,
        `${context.root}/artifacts/${String(index)}`,
        output,
        file,
        deadline,
      );
    }
    const { reportTrials, stats } =
      'protocol' in context.manifest &&
      context.manifest.protocol === 'controller_execution_checkpoint_v1'
        ? await downloadControllerTrials(context, context.manifest, output, deadline)
        : { reportTrials: null, stats: null };
    if ('historical_attempt' in context) {
      await unchangedAttemptEvidence(context, deadline);
    } else {
      await unchanged(context, deadline);
    }
    const name = context.execution.config_snapshot.name;
    const hasSummary = context.manifest.files.some((file) => file.path === 'report.html');
    const nativeReport =
      !reportTrials && !hasSummary
        ? await retainedReportPath(
            output,
            context.manifest.files,
            'kind' in context.manifest && context.manifest.kind === 'grade'
              ? context.manifest.result_revision
              : undefined,
          )
        : null;
    const reportRoute = `${context.root}/report`;
    const reportQuery = `?baseline=${context.hash ?? ''}`;
    const interactive =
      reportTrials && context.hash !== null
        ? await requestApiJson(
            context.account.origin,
            context.account.key,
            reportRoute + reportQuery,
            interactiveReportResponseSchema,
            { maxBytes: 4096, timeoutMs: null, signal: deadline },
          ).catch((error: unknown) => {
            if (error instanceof ApiHttpError && error.status === 404) {
              return null;
            }
            throw error;
          })
        : null;
    let summaryPath: string | null | undefined;
    if (interactive?.file) {
      await writeArtifact(
        context.account,
        reportRoute + '/files/' + interactive.file.path + reportQuery,
        output,
        interactive.file,
        deadline,
      );
      summaryPath = 'execution-summary.html';
      await rename(join(output, 'report.html'), join(output, summaryPath));
      await rename(join(output, interactive.file.path), join(output, 'report.html'));
    } else {
      summaryPath = await writeDownloadReport(
        output,
        name,
        reportTrials ?? nativeReport ?? [],
        hasSummary,
      );
    }
    await writeLocalJson(
      receipt,
      toJsonValue({
        ...state,
        ...(summaryPath ? { execution_summary_path: summaryPath } : {}),
        ...(interactive?.file
          ? { interactive_report: { ...interactive.file, path: 'report.html' } }
          : {}),
        complete: true,
      }),
    );
    return {
      evaluation_id: query.evaluation,
      execution_id: query.execution,
      output,
      receipt_path: receipt,
      checkpoint_sha256: context.hash,
      ...historical,
      ...(context.source
        ? {
            current_request_id: context.execution.work_request.request_id,
            result_source: context.source,
          }
        : {}),
      files: context.manifest.files.length + (stats?.files ?? 0) + (interactive?.file ? 1 : 0),
      bytes:
        context.manifest.files.reduce((sum, file) => sum + file.bytes, 0) +
        (stats?.bytes ?? 0) +
        (interactive?.file?.bytes ?? 0),
      ...(stats ? { trial_index: stats } : {}),
      complete: true,
    };
  } catch (error) {
    throw resultError(error instanceof Error ? error : new Error(), true);
  }
};
