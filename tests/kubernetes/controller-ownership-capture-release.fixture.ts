import { expect } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import {
  pinTrialLaunch,
  recordTrialSandbox,
  grantTrialStart,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { holdTrialFinalization } from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import { applyTrialCapture } from '../../apps/api/src/evals/executions/controller/capture/plans-apply.ts';
import {
  finishTrialCaptureFile,
  finishTrialCaptureVerification,
  planTrialCapture,
  reserveTrialCaptureFile,
  reserveTrialCaptureVerification,
} from '../../apps/api/src/evals/executions/controller/capture/plans.ts';
import { trialCaptureKey } from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerTrialCheckpointSchema, type ControllerScope } from '@malm/eval-contracts';

import { evaluation, admin, controller, intent, own } from './controller-ownership.fixture.ts';

export const captureJson = async (executionId: string) =>
  (await admin.execute(sql`SELECT capture FROM malm.attempts WHERE execution_id=${executionId}`))
    .rows[0]?.['capture'];

export const startedTrial = async () => {
  const scope = await own();
  await admin.execute(
    sql`UPDATE malm.execution_states SET preparation=${toJsonValue(preparedCandidate)}::jsonb WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`,
  );
  const launch = intent();
  await pinTrialLaunch(controller, scope, kubernetesIntentRecord(launch));
  const identity = {
    namespace: launch.namespace,
    name: launch.pod_name,
    uid: randomUUID(),
    disk_uid: randomUUID(),
    node_name: 'malm-k3s-a',
    node_uid: randomUUID(),
    volume_uid: randomUUID(),
  };
  const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
  await recordTrialSandbox(controller, scope, sandbox);
  await grantTrialStart(controller, scope, { identity: sandbox });
  return { scope, launch, identity };
};

export const stopProof = (identity: Awaited<ReturnType<typeof startedTrial>>['identity']) =>
  kubernetesProofRecord({
    identity,
    node_runtime_absent: true,
    observed_at: new Date(Date.now() - 2000).toISOString(),
  });

export const captureManifest = (
  scope: ControllerScope,
  launch: ReturnType<typeof intent>,
  outcome: {
    status?: 'completed' | 'failed';
    failure?: { code: string; message: string; next: string };
  } = {},
) => {
  const record = `trials/${scope.trial_id}/attempts/${String(scope.attempt)}/trial.json`;
  const status = outcome.status ?? 'completed';
  return controllerTrialCheckpointSchema.parse({
    ...scope,
    evaluation_id: evaluation,
    owner_epoch: scope.controller_epoch,
    protocol: 'trial_capture_v1',
    schema_version: 1,
    sequence: 1,
    status,
    action_revision: 1,
    config_sha256: canonicalJson(toJsonValue({ ...config, evaluation_id: evaluation })).hash,
    input_sha256: 'a'.repeat(64),
    preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
    release_hash: launch.artifact_sha256,
    attempts: [
      {
        trial_id: scope.trial_id,
        attempt: scope.attempt,
        status,
        record,
        grade: null,
        ...(outcome.failure ? { failure: outcome.failure } : {}),
        recovery: { status: 'not_started', envelope: null, missing: [] },
      },
    ],
    files: [
      { path: 'execution.json', bytes: 10, sha256: 'e'.repeat(64) },
      { path: record, bytes: 10, sha256: 'f'.repeat(64) },
    ],
  });
};

export const uploadCapture = async (
  trial: Awaited<ReturnType<typeof startedTrial>>,
  stop: ReturnType<typeof stopProof>,
  outcome: Parameters<typeof captureManifest>[2] = {},
) => {
  const manifest = captureManifest(trial.scope, trial.launch, outcome);
  const encoded = canonicalJson(toJsonValue(manifest));
  await planTrialCapture(controller, trial.scope, { manifest, stop });
  for (const index of manifest.files.keys()) {
    const reserved = await reserveTrialCaptureFile(controller, trial.scope, {
      hash: encoded.hash,
      index,
    });
    expect.assert(reserved);
    await finishTrialCaptureFile(controller, trial.scope, {
      hash: encoded.hash,
      index,
      token: reserved.transfer.id,
      success: true,
    });
  }
  const verification = await reserveTrialCaptureVerification(controller, trial.scope, encoded.hash);
  expect.assert(verification);
  const reference = {
    key: trialCaptureKey(manifest, encoded.hash),
    bytes: encoded.bytes.byteLength,
    sha256: encoded.hash,
  };
  await finishTrialCaptureVerification(controller, trial.scope, {
    hash: encoded.hash,
    token: verification.transfer.id,
    reference,
  });
  return { manifest, hash: encoded.hash, reference };
};

export const appliedCapture = async () => {
  const trial = await startedTrial();
  const stop = stopProof(trial.identity);
  await holdTrialFinalization(controller, trial.scope, { proof: stop });
  const captured = await uploadCapture(trial, stop);
  const applied = await applyTrialCapture(controller, trial.scope, captured.hash);
  expect(applied.state).toBe('applied');
  return { ...trial, stop, ...captured };
};
