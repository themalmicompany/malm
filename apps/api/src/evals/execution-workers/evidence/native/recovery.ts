import type { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { resourceIdSchema, ApiError } from '@malm/contracts';
import {
  checkpointAttemptStarted,
  checkpointRecoveryEnvelopeSchema,
  checkpointRecoveryMissing,
  checkpointNativeDiagnostic,
  checkpointRecoveryTrajectorySchema,
  checkpointPublicTraceUsable,
  checkpointFrozenTraceUsable,
  evaluationTraceArtifactSchema,
  judgeEvidenceManifestSchema,
  automaticJudgmentStateSchema,
  checkpointRecoveryJsonLimit,
  checkpointStartupFailureSchema,
  checkpointStartupFailureMatches,
} from '@malm/eval-contracts';
import type {
  workerCheckpointSchema,
  runRecordSchema,
  trialRecordSchema,
} from '@malm/eval-contracts';
import { readNativeFile, type NativeFiles } from './read.ts';

type Attempt = z.infer<typeof workerCheckpointSchema>['attempts'][number];
type Trial = z.infer<typeof trialRecordSchema>;
type Envelope = z.infer<typeof checkpointRecoveryEnvelopeSchema>;
type Trace = NonNullable<Envelope['trace']>;
type Reference = NonNullable<Envelope['startup_failure']>;
type Recovery = { native: NativeFiles; trial: Trial };
export type NativeRecoveryCheck = {
  native: NativeFiles;
  execution: z.infer<typeof runRecordSchema>;
};

const invalidMinimum = () =>
  new ApiError(
    409,
    'TRIAL_CHECKPOINT_INCOMPLETE',
    'Started trial recovery evidence is missing or its completeness is inconsistent.',
  );

const reference = (manifest: NativeFiles['manifest'], path: string, hash: string) => {
  const file = manifest.files.find((file) => file.path === path);
  if (!file || file.sha256 !== hash) {
    throw invalidMinimum();
  }
  return file;
};

const publicTraceDiffers = (
  { native, trial }: Recovery,
  publicTrace: z.infer<typeof evaluationTraceArtifactSchema>,
) =>
  publicTrace.execution_id !== native.row.id ||
  publicTrace.evaluation_id !== native.row.evaluation_id ||
  publicTrace.trial_id !== trial.trial_id ||
  publicTrace.attempt !== trial.attempt ||
  publicTrace.scenario_id !== trial.scenario_id;

const verifyPublicTrace = async (
  recovery: Recovery,
  trace: Extract<Trace, { kind: 'public_trace' }>,
) => {
  const { native, trial } = recovery;
  const file = reference(native.manifest, trace.file.path, trace.file.sha256);
  if (
    !trace.file.path.startsWith('results/revisions/') ||
    !trace.file.path.endsWith(`/traces/${trial.trial_id}.json`)
  ) {
    throw invalidMinimum();
  }
  const publicTrace =
    file.bytes <= checkpointRecoveryJsonLimit
      ? await readNativeFile(native, trace.file.path, evaluationTraceArtifactSchema)
      : null;
  if (publicTrace && publicTraceDiffers(recovery, publicTrace)) {
    throw invalidMinimum();
  }
  return publicTrace !== null && checkpointPublicTraceUsable(publicTrace);
};

const reviewManifestPathDiffers = (path: string, trial: Trial) => {
  const parts = path.split('/');
  return (
    parts.length !== 5 ||
    parts[0] !== 'judgments' ||
    parts[1] !== trial.trial_id ||
    !resourceIdSchema.safeParse(parts[2]).success ||
    parts[3] !== 'evidence' ||
    parts[4] !== 'manifest.json'
  );
};

const verifyReviewState = async (
  { native, trial }: Recovery,
  path: string,
  snapshot: { path: string; sha256: string },
) => {
  const state = await readNativeFile(native, path, automaticJudgmentStateSchema);
  if (
    state.execution_id !== native.row.id ||
    state.trial_id !== trial.trial_id ||
    state.task_execution_id !== trial.harbor_trial_id ||
    state.status === 'superseded' ||
    state.snapshot?.path !== snapshot.path ||
    state.snapshot.sha256 !== snapshot.sha256
  ) {
    throw invalidMinimum();
  }
};

const verifyFrozenTrace = async (
  recovery: Recovery,
  trace: Extract<Trace, { kind: 'frozen_trajectory' }>,
) => {
  const { native, trial } = recovery;
  reference(native.manifest, trace.manifest.path, trace.manifest.sha256);
  if (reviewManifestPathDiffers(trace.manifest.path, trial)) {
    throw invalidMinimum();
  }
  const snapshot = await readNativeFile(native, trace.manifest.path, judgeEvidenceManifestSchema);
  const directory = trace.manifest.path.slice(0, -'/manifest.json'.length);
  await verifyReviewState(
    recovery,
    `judgments/${trial.trial_id}/executions/${trial.harbor_trial_id ?? 'not-started'}/state.json`,
    { path: directory, sha256: trace.manifest.sha256 },
  );
  const file = reference(native.manifest, trace.file.path, trace.file.sha256);
  if (
    snapshot.execution_id !== native.row.id ||
    snapshot.trial_id !== trial.trial_id ||
    !snapshot.sources.some(
      (source) =>
        source.status === 'available' &&
        source.role === 'trajectory' &&
        source.format === 'json' &&
        `${directory}/${source.path}` === file.path &&
        source.sha256 === file.sha256 &&
        source.bytes === file.bytes,
    )
  ) {
    throw invalidMinimum();
  }
  return (
    file.bytes <= checkpointRecoveryJsonLimit &&
    checkpointFrozenTraceUsable(
      await readNativeFile(native, trace.file.path, checkpointRecoveryTrajectorySchema),
    )
  );
};

const verifyStartupFailure = async (
  { native, trial }: Recovery,
  startupFailure: Reference,
  trace: Envelope['trace'],
) => {
  if (
    trace ||
    startupFailure.path !==
      `trials/${trial.trial_id}/attempts/${String(trial.attempt)}/startup-failure.json`
  ) {
    throw invalidMinimum();
  }
  reference(native.manifest, startupFailure.path, startupFailure.sha256);
  const failure = await readNativeFile(native, startupFailure.path, checkpointStartupFailureSchema);
  if (!checkpointStartupFailureMatches(trial, failure)) {
    throw invalidMinimum();
  }
};

const verifyRecoveryEvidence = async (
  recovery: Recovery,
  trace: Envelope['trace'],
  startupFailure: Envelope['startup_failure'],
) => {
  let usable = false;
  if (trace?.kind === 'public_trace') {
    usable = await verifyPublicTrace(recovery, trace);
  } else if (trace) {
    usable = await verifyFrozenTrace(recovery, trace);
  }
  if (startupFailure) {
    await verifyStartupFailure(recovery, startupFailure, trace);
    usable = true;
  }
  return usable;
};

const verifyEnvelopeScope = (
  { native, execution }: NativeRecoveryCheck,
  { attempt, trial }: { attempt: Attempt; trial: Trial },
  scope: Omit<Envelope, 'trace' | 'startup_failure' | 'missing'>,
) => {
  const { row, manifest } = native;
  if (
    !isDeepStrictEqual(scope, {
      schema_version: 1,
      execution_id: row.id,
      trial_id: trial.trial_id,
      attempt: trial.attempt,
      owner_epoch: manifest.owner_epoch,
      harbor_trial_id: trial.harbor_trial_id ?? null,
      execution_sha256: manifest.files.find((file) => file.path === 'execution.json')?.sha256,
      record_sha256: manifest.files.find((file) => file.path === attempt.record)?.sha256,
      native_status: trial.status,
      finished_at: trial.finished_at ?? null,
      diagnostic: checkpointNativeDiagnostic(execution),
    })
  ) {
    throw invalidMinimum();
  }
};

const recoveryMissingDiffers = (
  attempt: Attempt,
  missing: Envelope['missing'],
  expectedMissing: Envelope['missing'],
) =>
  !isDeepStrictEqual(missing, expectedMissing) ||
  !isDeepStrictEqual(attempt.recovery.missing, expectedMissing) ||
  attempt.recovery.status !== (expectedMissing.length ? 'incomplete' : 'complete');

export const verifyRecovery = async (
  check: NativeRecoveryCheck,
  attempt: Attempt,
  trial: Trial,
) => {
  if (!checkpointAttemptStarted(trial)) {
    if (attempt.recovery.status !== 'not_started') {
      throw invalidMinimum();
    }
    return;
  }
  if (attempt.recovery.status === 'not_started' || !attempt.recovery.envelope) {
    throw invalidMinimum();
  }
  const { native } = check;
  const envelope = await readNativeFile(
    native,
    attempt.recovery.envelope,
    checkpointRecoveryEnvelopeSchema,
  );
  const { trace, startup_failure: startupFailure, missing, ...scope } = envelope;
  verifyEnvelopeScope(check, { attempt, trial }, scope);
  const usable = await verifyRecoveryEvidence({ native, trial }, trace, startupFailure);
  if (recoveryMissingDiffers(attempt, missing, checkpointRecoveryMissing(trial, usable))) {
    throw invalidMinimum();
  }
};
