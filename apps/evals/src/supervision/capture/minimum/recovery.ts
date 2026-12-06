import { parseJson } from '@malm/contracts';
import {
  checkpointAttemptStarted,
  checkpointRecoveryEnvelopeSchema,
  checkpointRecoverySchema,
  checkpointRecoveryMissing,
  checkpointNativeDiagnostic,
  evaluationTraceArtifactSchema,
  checkpointRecoveryTrajectorySchema,
  checkpointPublicTraceUsable,
  checkpointFrozenTraceUsable,
  judgeEvidenceManifestSchema,
  checkpointRecoveryJsonLimit,
  checkpointStartupFailureSchema,
  checkpointStartupFailureMatches,
  type TrialRecord,
  type EvalRunRecord,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { inventory } from '../inventory.ts';
import { digest } from '../files.ts';

export const retainRecoveryMinimum = async (
  files: ReturnType<typeof inventory>,
  execution: EvalRunRecord,
  trial: TrialRecord,
  ownerEpoch: number,
) => {
  if (!checkpointAttemptStarted(trial)) {
    return checkpointRecoverySchema.parse({ status: 'not_started', envelope: null, missing: [] });
  }
  let trace: z.infer<typeof checkpointRecoveryEnvelopeSchema>['trace'] = null;
  let usable = false;
  for (const [path, body] of files.files) {
    if (path.startsWith('results/revisions/') && path.endsWith(`/traces/${trial.trial_id}.json`)) {
      if (body.length > checkpointRecoveryJsonLimit) {
        continue;
      }
      const publicTrace = evaluationTraceArtifactSchema.parse(parseJson(body.toString('utf8')));
      if (
        publicTrace.execution_id !== execution.execution_id ||
        publicTrace.evaluation_id !== execution.evaluation_id ||
        publicTrace.trial_id !== trial.trial_id ||
        publicTrace.attempt !== trial.attempt ||
        publicTrace.scenario_id !== trial.scenario_id
      ) {
        throw new Error('Recovery trace differs from its native attempt.');
      }
      trace = { kind: 'public_trace', file: { path, sha256: digest(body) } };
      usable = checkpointPublicTraceUsable(publicTrace);
    }
  }
  if (!usable) {
    for (const [path, body] of files.files) {
      if (
        !path.startsWith(`judgments/${trial.trial_id}/`) ||
        !path.endsWith('/evidence/manifest.json')
      ) {
        continue;
      }
      const snapshot = judgeEvidenceManifestSchema.parse(parseJson(body.toString('utf8')));
      for (const source of snapshot.sources) {
        if (source.status !== 'available' || source.role !== 'trajectory') {
          continue;
        }
        const sourcePath = `${path.slice(0, -'manifest.json'.length)}${source.path}`;
        const trajectoryBody = await files.required(sourcePath, source.sha256);
        if (trajectoryBody.length > checkpointRecoveryJsonLimit) {
          continue;
        }
        const parsed = checkpointRecoveryTrajectorySchema.safeParse(
          parseJson(trajectoryBody.toString('utf8')),
        );
        if (parsed.success && checkpointFrozenTraceUsable(parsed.data)) {
          trace = {
            kind: 'frozen_trajectory',
            file: { path: sourcePath, sha256: source.sha256 },
            manifest: { path, sha256: digest(body) },
          };
          usable = true;
          break;
        }
      }
      if (usable) {
        break;
      }
    }
  }
  const record = `trials/${trial.trial_id}/attempts/${String(trial.attempt)}/trial.json`;
  let startupFailure: z.infer<typeof checkpointRecoveryEnvelopeSchema>['startup_failure'];
  if (!usable && ['failed', 'cancelled'].includes(trial.status)) {
    const source = await files.source.read(
      record.replace(
        /trial\.json$/u,
        `evidence/harbor/${trial.trial_id}__a${String(trial.attempt)}/result.json`,
      ),
      true,
    );
    const failure =
      source && checkpointStartupFailureSchema.safeParse(parseJson(source.toString('utf8')));
    if (failure && failure.success && checkpointStartupFailureMatches(trial, failure.data)) {
      const path = record.replace(/trial\.json$/u, 'startup-failure.json');
      const body = Buffer.from(JSON.stringify(failure.data));
      files.generated(path, body);
      startupFailure = { path, sha256: digest(body) };
      trace = null;
    }
  }
  const missing = checkpointRecoveryMissing(trial, usable || Boolean(startupFailure));
  const envelope = checkpointRecoveryEnvelopeSchema.parse({
    schema_version: 1,
    execution_id: execution.execution_id,
    trial_id: trial.trial_id,
    attempt: trial.attempt,
    owner_epoch: ownerEpoch,
    harbor_trial_id: trial.harbor_trial_id ?? null,
    execution_sha256: digest(await files.required('execution.json')),
    record_sha256: digest(await files.required(record)),
    native_status: trial.status,
    finished_at: trial.finished_at ?? null,
    diagnostic: checkpointNativeDiagnostic(execution),
    trace,
    ...(startupFailure ? { startup_failure: startupFailure } : {}),
    missing,
  });
  const path = record.replace(/trial\.json$/u, 'recovery.json');
  files.generated(path, Buffer.from(JSON.stringify(envelope)));
  return checkpointRecoverySchema.parse({
    status: missing.length ? 'incomplete' : 'complete',
    envelope: path,
    missing,
  });
};
