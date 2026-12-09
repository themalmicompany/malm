import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { ApiHttpError, apiClientError, requestApiJson } from '../../client.ts';
import { writeLocalJson } from '../../files/local.ts';
import { createDownloadOutputDirectory, writeArtifact, resultError } from './transfer.ts';
import { loadEvidence, unchanged } from './context.ts';
import { loadAttemptEvidence, unchangedAttemptEvidence } from '../history/evidence.ts';
import {
  resultOptionsSchema,
  downloadOptionsSchema,
  interactiveReportResponseSchema,
} from './results.schema.ts';
import { isControllerCheckpoint } from './controller.ts';
import {
  assertExpectedAction,
  controllerResults,
  nativeResults,
  verdictExitCode,
  type ResultRead,
} from './result-data.ts';
import { downloadControllerTrials } from './controller-download.ts';
import { retainedReportPath, writeDownloadReport, type DownloadReportTrial } from './report.ts';

type DownloadContext =
  Awaited<ReturnType<typeof loadAttemptEvidence>> | Awaited<ReturnType<typeof loadEvidence>>;
type DownloadManifest = NonNullable<DownloadContext['manifest']>;
type DownloadQuery = z.infer<typeof downloadOptionsSchema>;
type InteractiveReport = z.infer<typeof interactiveReportResponseSchema> | null;

/** The report-writing step after every checkpoint file is on disk. */
type DownloadReports = {
  context: DownloadContext;
  manifest: DownloadManifest;
  output: string;
  reportTrials: DownloadReportTrial[] | null;
  deadline: AbortSignal;
};

const loadDownloadContext = async (
  options: z.infer<typeof accountOptionsSchema>,
  query: DownloadQuery,
  deadline: AbortSignal,
) =>
  query.trial !== undefined && query.attempt !== undefined
    ? await loadAttemptEvidence(
        options,
        { ...query, trial: query.trial, attempt: query.attempt },
        deadline,
      )
    : await loadEvidence(options, query, deadline);

const currentSource = (context: DownloadContext) =>
  context.source
    ? {
        current_request_id: context.execution.work_request.request_id,
        result_source: context.source,
      }
    : {};

const confirmUnchanged = async (context: DownloadContext, deadline: AbortSignal) => {
  if ('historical_attempt' in context) {
    await unchangedAttemptEvidence(context, deadline);
  } else {
    await unchanged(context, deadline);
  }
};

const nativeReportPath = async (step: DownloadReports, hasSummary: boolean) => {
  const { manifest } = step;
  if (step.reportTrials || hasSummary) {
    return null;
  }
  return await retainedReportPath(
    step.output,
    manifest.files,
    'kind' in manifest && manifest.kind === 'grade' ? manifest.result_revision : undefined,
  );
};

const readInteractiveReport = async (step: DownloadReports, route: string) =>
  step.reportTrials && step.context.hash !== null
    ? await requestApiJson(
        step.context.account.origin,
        step.context.account.key,
        route,
        interactiveReportResponseSchema,
        { maxBytes: 4096, timeoutMs: null, signal: step.deadline },
      ).catch((error: unknown) => {
        if (error instanceof ApiHttpError && error.status === 404) {
          return null;
        }
        throw error;
      })
    : null;

/** Write the interactive report when the API serves one, otherwise the local download report. */
const writeReports = async (step: DownloadReports) => {
  const { context, manifest, output } = step;
  const name = context.execution.config_snapshot.name;
  const hasSummary = manifest.files.some((file) => file.path === 'report.html');
  const nativeReport = await nativeReportPath(step, hasSummary);
  const reportRoute = `${context.root}/report`;
  const reportQuery = `?baseline=${context.hash ?? ''}`;
  const interactive = await readInteractiveReport(step, reportRoute + reportQuery);
  if (interactive?.file) {
    await writeArtifact(
      context.account,
      reportRoute + '/files/' + interactive.file.path + reportQuery,
      output,
      interactive.file,
      step.deadline,
    );
    const summaryPath = 'execution-summary.html';
    await rename(join(output, 'report.html'), join(output, summaryPath));
    await rename(join(output, interactive.file.path), join(output, 'report.html'));
    return { summaryPath, interactive };
  }
  const summaryPath = await writeDownloadReport(
    output,
    name,
    step.reportTrials ?? nativeReport ?? [],
    hasSummary,
  );
  return { summaryPath, interactive };
};

const reportReceiptFields = (
  summaryPath: string | null | undefined,
  interactive: InteractiveReport,
) => ({
  ...(summaryPath ? { execution_summary_path: summaryPath } : {}),
  ...(interactive?.file
    ? { interactive_report: { ...interactive.file, path: 'report.html' } }
    : {}),
});

const downloadedFiles = (
  manifest: DownloadManifest,
  stats: { files: number } | null,
  interactive: InteractiveReport,
) => manifest.files.length + (stats?.files ?? 0) + (interactive?.file ? 1 : 0);

const downloadedBytes = (
  manifest: DownloadManifest,
  stats: { bytes: number } | null,
  interactive: InteractiveReport,
) =>
  manifest.files.reduce((sum, file) => sum + file.bytes, 0) +
  (stats?.bytes ?? 0) +
  (interactive?.file?.bytes ?? 0);

const writeCheckpointFiles = async (step: Omit<DownloadReports, 'reportTrials'>) => {
  for (const [index, file] of step.manifest.files.entries()) {
    await writeArtifact(
      step.context.account,
      `${step.context.root}/artifacts/${String(index)}`,
      step.output,
      file,
      step.deadline,
    );
  }
};

/** Bound a result read by its optional timeout and the caller's signal. */
export const resultDeadline = (timeout: number | undefined, signal: AbortSignal | undefined) =>
  AbortSignal.any([
    ...(timeout === undefined ? [] : [AbortSignal.timeout(timeout * 1000)]),
    ...(signal ? [signal] : []),
  ]);

export const readResults = async (
  options: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof resultOptionsSchema>,
  read: ResultRead = {},
) => {
  const parsed = resultOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw apiClientError(
      'RESULT_OPTIONS_INVALID',
      'Select valid execution IDs and, if supplied, a timer-safe timeout.',
    );
  }
  const query = parsed.data,
    deadline = resultDeadline(query.timeout, read.signal);
  try {
    const context = await loadEvidence(options, query, deadline),
      { manifest } = context;
    assertExpectedAction(context.execution, read.expectedAction);
    const data =
      manifest && isControllerCheckpoint(manifest)
        ? await controllerResults(context, manifest, deadline)
        : await nativeResults(context, manifest, deadline);
    return { data, exitCode: verdictExitCode(query.check, data.verdict) };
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
    deadline = resultDeadline(query.timeout, signal);
  try {
    const context = await loadDownloadContext(options, query, deadline);
    const manifest = context.manifest;
    if (!manifest) {
      throw apiClientError(
        'RESULT_INCOMPLETE',
        'No verified evidence checkpoint is available to download.',
      );
    }
    const output = await createDownloadOutputDirectory(
      query.output,
      manifest.files.map((file) => file.path),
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
      manifest,
      ...historical,
      ...currentSource(context),
    };
    await writeLocalJson(receipt, toJsonValue({ ...state, complete: false }), true);
    const step = { context, manifest, output, deadline };
    await writeCheckpointFiles(step);
    const { reportTrials, stats } = isControllerCheckpoint(manifest)
      ? await downloadControllerTrials({ context, manifest, output, signal: deadline })
      : { reportTrials: null, stats: null };
    await confirmUnchanged(context, deadline);
    const { summaryPath, interactive } = await writeReports({ ...step, reportTrials });
    await writeLocalJson(
      receipt,
      toJsonValue({ ...state, ...reportReceiptFields(summaryPath, interactive), complete: true }),
    );
    return {
      evaluation_id: query.evaluation,
      execution_id: query.execution,
      output,
      receipt_path: receipt,
      checkpoint_sha256: context.hash,
      ...historical,
      ...currentSource(context),
      files: downloadedFiles(manifest, stats, interactive),
      bytes: downloadedBytes(manifest, stats, interactive),
      ...(stats ? { trial_index: stats } : {}),
      complete: true,
    };
  } catch (error) {
    throw resultError(error instanceof Error ? error : new Error(), true);
  }
};
