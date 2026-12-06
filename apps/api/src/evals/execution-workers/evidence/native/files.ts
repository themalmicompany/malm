import type { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, toJsonValue, resourceIdSchema, ApiError } from '@malm/contracts';

import {
  gradeSchema,
  runRecordSchema,
  trialRecordSchema,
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
  trialGradeVerdict,
} from '@malm/eval-contracts';
import type { workerCheckpointSchema } from '@malm/eval-contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { workerExecutionRowSchema } from '../../worker.schema.ts';
import { capturePrefix } from '../allocation.ts';
import { verifyRetainedGrading } from '../grading.ts';

export const verifyNativeFiles = async (
  store: ObjectStore,
  bucket: string,
  row: Pick<
    z.infer<typeof workerExecutionRowSchema>,
    'id' | 'org_id' | 'evaluation_id' | 'config_snapshot' | 'selected_trials'
  >,
  manifest: Pick<
    z.infer<typeof workerCheckpointSchema>,
    | 'attempts'
    | 'files'
    | 'config_sha256'
    | 'input_sha256'
    | 'preparation_sha256'
    | 'redaction_checked'
    | 'status'
    | 'owner_epoch'
  >,
  signal: AbortSignal,
) => {
  const prefix = capturePrefix(row);
  const read = async <T extends z.ZodType>(path: string, schema: T) => {
    const file = manifest.files.find((item) => item.path === path);
    if (!file || file.bytes > 1024 ** 2) {
      throw new ApiError(
        409,
        'TRIAL_CHECKPOINT_INCOMPLETE',
        'Required checkpoint metadata is missing or oversized.',
      );
    }
    return store.readJson(
      { bucket, key: `${prefix}/objects/${file.sha256}` },
      schema,
      1024 ** 2,
      signal,
    );
  };
  const execution = await read('execution.json', runRecordSchema);
  if (
    execution.execution_id !== row.id ||
    execution.evaluation_id !== row.evaluation_id ||
    canonicalJson(toJsonValue(execution.config)).hash !== manifest.config_sha256 ||
    canonicalJson(toJsonValue(execution.candidate)).hash !== manifest.preparation_sha256 ||
    (manifest.redaction_checked && execution.redaction_sha256 === undefined) ||
    (manifest.status === 'completed' && execution.status !== 'completed')
  ) {
    throw new ApiError(
      409,
      'TRIAL_CHECKPOINT_SCOPE_INVALID',
      'Execution record differs from its frozen inputs.',
    );
  }
  const verifyRecovery = async (
    attempt: z.infer<typeof workerCheckpointSchema>['attempts'][number],
    trial: z.infer<typeof trialRecordSchema>,
  ) => {
    const invalidMinimum = () =>
      new ApiError(
        409,
        'TRIAL_CHECKPOINT_INCOMPLETE',
        'Started trial recovery evidence is missing or its completeness is inconsistent.',
      );
    if (!checkpointAttemptStarted(trial)) {
      if (attempt.recovery.status !== 'not_started') {
        throw invalidMinimum();
      }
      return;
    }
    if (attempt.recovery.status === 'not_started' || !attempt.recovery.envelope) {
      throw invalidMinimum();
    }
    const envelope = await read(attempt.recovery.envelope, checkpointRecoveryEnvelopeSchema);
    const { trace, startup_failure: startupFailure, missing, ...native } = envelope;
    if (
      !isDeepStrictEqual(native, {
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
    const reference = (path: string, hash: string) => {
      const file = manifest.files.find((file) => file.path === path);
      if (!file || file.sha256 !== hash) {
        throw invalidMinimum();
      }
      return file;
    };
    let usable = false;
    if (trace?.kind === 'public_trace') {
      const file = reference(trace.file.path, trace.file.sha256);
      if (
        !trace.file.path.startsWith('results/revisions/') ||
        !trace.file.path.endsWith(`/traces/${trial.trial_id}.json`)
      ) {
        throw invalidMinimum();
      }
      const publicTrace =
        file.bytes <= checkpointRecoveryJsonLimit
          ? await read(trace.file.path, evaluationTraceArtifactSchema)
          : null;
      if (
        publicTrace &&
        (publicTrace.execution_id !== row.id ||
          publicTrace.evaluation_id !== row.evaluation_id ||
          publicTrace.trial_id !== trial.trial_id ||
          publicTrace.attempt !== trial.attempt ||
          publicTrace.scenario_id !== trial.scenario_id)
      ) {
        throw invalidMinimum();
      }
      usable = publicTrace !== null && checkpointPublicTraceUsable(publicTrace);
    } else if (trace) {
      reference(trace.manifest.path, trace.manifest.sha256);
      const parts = trace.manifest.path.split('/');
      if (
        parts.length !== 5 ||
        parts[0] !== 'judgments' ||
        parts[1] !== trial.trial_id ||
        !resourceIdSchema.safeParse(parts[2]).success ||
        parts[3] !== 'evidence' ||
        parts[4] !== 'manifest.json'
      ) {
        throw invalidMinimum();
      }
      const snapshot = await read(trace.manifest.path, judgeEvidenceManifestSchema);
      const directory = trace.manifest.path.slice(0, -'/manifest.json'.length);
      const state = await read(
        `judgments/${trial.trial_id}/executions/${trial.harbor_trial_id ?? 'not-started'}/state.json`,
        automaticJudgmentStateSchema,
      );
      if (
        state.execution_id !== row.id ||
        state.trial_id !== trial.trial_id ||
        state.task_execution_id !== trial.harbor_trial_id ||
        state.status === 'superseded' ||
        state.snapshot?.path !== directory ||
        state.snapshot.sha256 !== trace.manifest.sha256
      ) {
        throw invalidMinimum();
      }
      const file = reference(trace.file.path, trace.file.sha256);
      if (
        snapshot.execution_id !== row.id ||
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
      usable =
        file.bytes <= checkpointRecoveryJsonLimit &&
        checkpointFrozenTraceUsable(
          await read(trace.file.path, checkpointRecoveryTrajectorySchema),
        );
    }
    if (startupFailure) {
      if (
        trace ||
        startupFailure.path !==
          `trials/${trial.trial_id}/attempts/${String(trial.attempt)}/startup-failure.json`
      ) {
        throw invalidMinimum();
      }
      reference(startupFailure.path, startupFailure.sha256);
      const failure = await read(startupFailure.path, checkpointStartupFailureSchema);
      if (!checkpointStartupFailureMatches(trial, failure)) {
        throw invalidMinimum();
      }
      usable = true;
    }
    const expectedMissing = checkpointRecoveryMissing(trial, usable);
    if (
      !isDeepStrictEqual(missing, expectedMissing) ||
      !isDeepStrictEqual(attempt.recovery.missing, expectedMissing) ||
      attempt.recovery.status !== (expectedMissing.length ? 'incomplete' : 'complete')
    ) {
      throw invalidMinimum();
    }
  };
  const citationBudget = { remaining: 128 };
  const outcomes = [];
  for (const attempt of manifest.attempts) {
    const trial = await read(attempt.record, trialRecordSchema);
    const selected = row.selected_trials.find((item) => item.trial_id === attempt.trial_id);
    if (
      trial.execution_id !== row.id ||
      trial.trial_id !== attempt.trial_id ||
      trial.attempt !== attempt.attempt ||
      trial.status !== attempt.status ||
      trial.scenario_id !== selected?.scenario_id ||
      trial.coding_agent_index !== selected.coding_agent_index ||
      trial.repetition !== selected.repetition
    ) {
      throw new ApiError(
        409,
        'TRIAL_CHECKPOINT_SCOPE_INVALID',
        'Trial record differs from its assigned identity.',
      );
    }
    if (manifest.status === 'completed' && trial.status === 'completed' && !attempt.grade) {
      throw new ApiError(
        409,
        'TRIAL_CHECKPOINT_INCOMPLETE',
        'Completed trial requires retained grading.',
      );
    }
    await verifyRecovery(attempt, trial);
    let verdict: ReturnType<typeof trialGradeVerdict> = 'incomplete';
    if (attempt.grade) {
      if (!attempt.grade.startsWith(`grades/${trial.trial_id}/`)) {
        throw new ApiError(
          409,
          'TRIAL_CHECKPOINT_SCOPE_INVALID',
          'Grade is outside its selected attempt.',
        );
      }
      const grade = await read(attempt.grade, gradeSchema);
      const scenario = row.config_snapshot.scenarios.find((item) => item.id === trial.scenario_id);
      if (
        grade.execution_id !== row.id ||
        grade.trial_id !== trial.trial_id ||
        attempt.grade !== `grades/${trial.trial_id}/${grade.grade_id}.json` ||
        canonicalJson(toJsonValue(grade.checks.requirements)).hash !==
          canonicalJson(toJsonValue(scenario?.requirements ?? [])).hash
      ) {
        throw new ApiError(
          409,
          'TRIAL_CHECKPOINT_SCOPE_INVALID',
          'Grade differs from accepted grading requirements.',
        );
      }
      await verifyRetainedGrading({
        store,
        bucket,
        prefix,
        org_id: row.org_id,
        manifest,
        grade,
        trial,
        config: row.config_snapshot,
        signal,
        citationBudget,
      });
      const references = [
        ...grade.checks.findings.flatMap((finding) => finding.evidence),
        ...grade.reviews.flatMap((review) => review.evidence),
      ];
      if (
        references.some((reference) => !manifest.files.some((file) => file.path === reference.path))
      ) {
        throw new ApiError(
          409,
          'TRIAL_CHECKPOINT_INCOMPLETE',
          'Required grading evidence is missing from the retained inventory.',
        );
      }
      if (
        manifest.status === 'completed' &&
        execution.status === 'completed' &&
        !execution.failure &&
        !execution.finalization_errors?.length &&
        !execution.grading_errors?.length
      ) {
        verdict = trialGradeVerdict(attempt, grade);
      }
    }
    outcomes.push({
      trial_id: attempt.trial_id,
      attempt: attempt.attempt,
      grade_sha256: manifest.files.find((file) => file.path === attempt.grade)?.sha256 ?? null,
      verdict,
    });
  }
  return { outcomes, diagnostic: checkpointNativeDiagnostic(execution) };
};
