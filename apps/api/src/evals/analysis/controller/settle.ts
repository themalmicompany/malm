import { dirname, join } from 'node:path';
import type { z } from 'zod';
import { analysisCheckpointSchema } from '@malm/eval-contracts';
import type { analysisRowSchema } from '../analysis.schema.ts';
import {
  finishAnalysis,
  grantAnalysisTransfer,
  analysisRestartInterimMessage,
  analysisOutputRecoveryMessage,
} from '../controller.ts';
import { analysisPreparationMessage } from '../selection.ts';
import { analysisPrefix } from '../artifacts.ts';
import { ControllerAnalysisDrainError } from './drain.ts';
import { publishAnalysisOutput } from './output.ts';
import { analysisLaunchSchema } from './controller.schema.ts';
import type { AnalystResult } from './launch.ts';
import type { PreparedAnalysis } from './prepare.ts';
import { currentAnalysis, type AnalysisJob, type ObservedAnalysis } from './job.ts';
import { optionalControllerFact } from '../../executions/controller/state.ts';
import { childHostProof } from '../../executions/controller/runtime/child-pod.ts';
import {
  stopSavedReviewer,
  releaseSavedReviewer,
  recoverUnstartedReviewer,
} from '../../executions/controller/reviewers/runtime.ts';

type RestartRow = Pick<
  z.infer<typeof analysisRowSchema>,
  'evaluation_id' | 'execution_id' | 'source' | 'reviewer_index'
>;
type AnalysisManifest = z.infer<typeof analysisCheckpointSchema>;

/**
 * Explain a terminal stop that a platform restart caused, not a user cancellation. It names the
 * exact resubmit command with the row's ids, source and analyst, ready to authorize.
 */
export const analysisRestartMessage = (row: RestartRow) =>
  'Interrupted by a platform restart before the analyst finished. Resubmitting is safe: ' +
  `malm analysis start --evaluation ${row.evaluation_id} --execution ${row.execution_id}` +
  ('kind' in row.source ? ' --source ready' : '') +
  (row.reviewer_index === 0 ? '' : ` --reviewer ${String(row.reviewer_index)}`) +
  ' --yes (use --dry-run instead of --yes to preview first).';

/** Release a reviewer that never launched, then settle the row. */
export const releaseUnstartedAnalysis = async (
  job: AnalysisJob,
  observed: ObservedAnalysis,
  settlement: { status: 'cancelled' | 'error'; message: string },
) => {
  if (observed.reviewer && observed.anchor) {
    await recoverUnstartedReviewer(
      { config: job.runtime, owner: job.owner, scope: job.scope },
      { trial: observed.anchor.trial_id, reviewer: observed.reviewer },
      job.config,
    );
  }
  await finishAnalysis(job.pool, job.scope, { ...settlement, released: true });
};

const outputDirectoryOwned = (directory: string, output: string) =>
  output === join(directory, 'output') ||
  (dirname(dirname(output)) === directory &&
    output.endsWith('/report') &&
    /^recovered-[A-Za-z0-9]+$/u.test(dirname(output).slice(directory.length + 1)));

const manifestMatchesGrant = (
  job: AnalysisJob,
  observed: ObservedAnalysis,
  manifest: AnalysisManifest,
) =>
  manifest.org_id === job.row.org_id &&
  manifest.evaluation_id === job.row.evaluation_id &&
  manifest.execution_id === job.row.execution_id &&
  manifest.analysis_id === job.row.id &&
  manifest.source_request_id === job.identity.request_id &&
  manifest.source_sha256 === job.identity.sha256 &&
  manifest.settings_sha256 === job.row.settings_sha256 &&
  manifest.input_sha256 === observed.input_sha256;

/**
 * A drain deadline records `cancelled` in the child because the analyst was stopped on TERM;
 * nobody actually cancelled, so a restart-interrupted analysis settles `error`.
 */
const settledStatus = (job: AnalysisJob, cancelled: boolean, manifest: AnalysisManifest) => {
  if (cancelled) {
    return 'cancelled';
  }
  return job.restartInterrupted && manifest.status === 'cancelled' ? 'error' : manifest.status;
};

const restartExplanation = (job: AnalysisJob, cancelled: boolean, manifest: AnalysisManifest) =>
  job.restartInterrupted && !cancelled && manifest.status !== 'completed'
    ? { message: analysisRestartMessage(job.row) }
    : {};

/** Verify and publish the analyst's output, settle the row and release the reviewer. */
export const publishAnalysis = async (
  job: AnalysisJob,
  prepared: PreparedAnalysis,
  { output, resumingPublication }: AnalystResult,
) => {
  const trialId = prepared.anchor.trial_id;
  const observed = await currentAnalysis(job);
  if (observed.reviewer?.launch_requested && !observed.reviewer.release_proof) {
    await stopSavedReviewer(
      { config: job.runtime, owner: job.owner, scope: job.scope },
      { trial: trialId, reviewer: observed.reviewer },
    );
  }
  if (!output) {
    throw new Error(
      'Analysis output requires original-pod recovery. No new model launch is authorized.',
    );
  }
  const manifest = analysisCheckpointSchema.parse(output.manifest);
  if (
    !outputDirectoryOwned(job.directory, output.directory) ||
    !manifestMatchesGrant(job, observed, manifest)
  ) {
    throw new Error('Analysis output differs from the granted input and source identities.');
  }
  const ref = await publishAnalysisOutput({
    store: job.store,
    bucket: job.config.S3_BUCKET,
    root: job.root,
    prefix: analysisPrefix(job.row, job.row.id),
    output: { directory: output.directory, manifest },
    grant: (bytes, operations) =>
      grantAnalysisTransfer(job.pool, job.scope, bytes, operations, true),
    resuming: resumingPublication,
    signal: job.signal,
  });
  const cancelled = Boolean(observed.cancel_requested_at);
  await finishAnalysis(job.pool, job.scope, {
    status: settledStatus(job, cancelled, manifest),
    output: ref,
    ...restartExplanation(job, cancelled, manifest),
  });
  await releaseSavedReviewer({ config: job.runtime, owner: job.owner, scope: job.scope }, trialId);
};

/** Hold a launched analyst for original-pod recovery; it is never replayed. */
const holdLaunchedAnalysis = async (
  job: AnalysisJob,
  observed: ObservedAnalysis,
  reviewer: NonNullable<ObservedAnalysis['reviewer']>,
) => {
  if (observed.output) {
    return;
  }
  const restartExpired =
    job.signal.aborted && job.signal.reason instanceof ControllerAnalysisDrainError;
  await stopSavedReviewer(
    { config: job.runtime, owner: job.owner, scope: job.scope },
    { trial: observed.anchor?.trial_id ?? '', reviewer },
  );
  await finishAnalysis(job.pool, job.scope, {
    status: 'recovery_required',
    message:
      restartExpired || job.restartInterrupted
        ? analysisRestartInterimMessage
        : analysisOutputRecoveryMessage,
  });
};

/**
 * A shutdown before the analyst launched is not an analysis failure: leave the claimed
 * preparation resumable for the next controller and launch no model.
 */
const resumableAfterShutdown = (
  job: AnalysisJob,
  observed: ObservedAnalysis,
  launched: z.infer<typeof analysisLaunchSchema> | null,
) => job.shutdown.aborted && !observed.reviewer?.launch_requested && !launched;

/** Settle a failed job: hold a launched analyst, release an unlaunched one. */
export const settleAnalysisFailure = async (job: AnalysisJob, error: unknown) => {
  // The stop confirmation runs before the launch record is read (FOUND-208).
  await childHostProof(job.config, job.unit);
  const observed = await currentAnalysis(job);
  const launched = await optionalControllerFact(
    join(job.root, 'launch.json'),
    analysisLaunchSchema,
  );
  if (resumableAfterShutdown(job, observed, launched)) {
    return;
  }
  if (observed.reviewer && (observed.reviewer.launch_requested || launched)) {
    await holdLaunchedAnalysis(job, observed, observed.reviewer);
    return;
  }
  await releaseUnstartedAnalysis(job, observed, {
    status: observed.cancel_requested_at ? 'cancelled' : 'error',
    message: analysisPreparationMessage(error),
  });
};
