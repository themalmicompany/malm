import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerTrialCheckpointSchema,
  trialRecordSchema,
  type ControllerFailureCause,
  type ControllerScope,
} from '@malm/eval-contracts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { readTrialExecutionFailure } from '../../apps/evals/src/supervision/capture/trial-failure.ts';
import { readExecution } from '../../apps/api/src/evals/executions/service.ts';
import {
  grantTrialStart,
  holdTrialFinalization,
  pinTrialLaunch,
  recordTrialPod,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import {
  applyTrialCapture,
  finishTrialCaptureFile,
  finishTrialCaptureVerification,
  planTrialCapture,
  reserveTrialCaptureFile,
  reserveTrialCaptureVerification,
} from '../../apps/api/src/evals/executions/controller/capture/plans.ts';
import { trialCaptureKey } from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useControllerDatabase,
  org,
  evaluation,
  admin,
  controller,
  api,
  intent,
  own,
} from './controller-ownership.fixture.ts';

/** A trial secret the agent's stderr echoes; capture must redact it. */
const secret = 'trial-secret-provider-failure-fixture';
const harbor = 'harbor/trial';

/** How Harbor records Claude Code 2.1.308 exiting after the gateway answered 402. */
const claudeNoCredit = [
  'Command failed (exit 1): claude --print --output-format=stream-json',
  '{"is_error":true,"num_turns":1,"subtype":"success","api_error_status":402,"result":"Credit balance is too low","type":"result","duration_ms":128,"uuid":"00000000-0000-4000-8000-000000000402","queued_turn_count":0,"result_index":0}',
  `stderr: request rejected for token ${secret}`,
].join('\n');

/** Reads the cause the trial pod records from the agent's exception, as capture does. */
const capturedCause = async (scope: ControllerScope, message: string) => {
  const handoff = {
    version: 1,
    execution_id: scope.execution_id,
    trial_id: scope.trial_id,
    task_execution_id: randomUUID(),
    task_finished_at: new Date().toISOString(),
    outcome: 'failed',
    capture_gaps: [],
    step_result: {
      exception_info: { exception_type: 'NonZeroAgentExitCodeError', exception_message: message },
    },
  };
  const trial = trialRecordSchema.parse({
    execution_id: scope.execution_id,
    trial_id: scope.trial_id,
    attempt: scope.attempt,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: 1,
    status: 'failed',
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
  });
  const files = new Map([
    [`${harbor}/steps/task/malm-outcome.json`, Buffer.from(JSON.stringify(handoff))],
  ]);
  const cause = await readTrialExecutionFailure({
    read: (path) => Promise.resolve(files.get(path) ?? null),
    trial,
    harbor,
    secrets: [secret],
  });
  expect.assert(cause);
  return cause;
};

const failedCheckpoint = (
  scope: ControllerScope,
  launch: ReturnType<typeof intent>,
  failure: ControllerFailureCause,
) => {
  const record = `trials/${scope.trial_id}/attempts/${String(scope.attempt)}/trial.json`;
  return controllerTrialCheckpointSchema.parse({
    ...scope,
    evaluation_id: evaluation,
    owner_epoch: scope.controller_epoch,
    protocol: 'trial_capture_v1',
    schema_version: 1,
    sequence: 1,
    status: 'failed',
    action_revision: 1,
    config_sha256: canonicalJson(toJsonValue({ ...config, evaluation_id: evaluation })).hash,
    input_sha256: 'a'.repeat(64),
    preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
    release_hash: launch.artifact_sha256,
    attempts: [
      {
        trial_id: scope.trial_id,
        attempt: scope.attempt,
        status: 'failed',
        record,
        grade: null,
        failure,
        recovery: { status: 'not_started', envelope: null, missing: [] },
      },
    ],
    files: [
      { path: 'execution.json', bytes: 10, sha256: 'e'.repeat(64) },
      { path: record, bytes: 10, sha256: 'f'.repeat(64) },
    ],
  });
};

const startedTrial = async () => {
  const scope = await own();
  await admin.execute(
    sql`UPDATE malm.execution_states SET preparation=${toJsonValue(preparedCandidate)}::jsonb WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`,
  );
  const launch = intent();
  await pinTrialLaunch(controller, scope, launch);
  const identity = {
    namespace: launch.namespace,
    name: launch.pod_name,
    uid: randomUUID(),
    disk_uid: randomUUID(),
    node_name: 'malm-k3s-a',
    node_uid: randomUUID(),
    volume_uid: randomUUID(),
  };
  await recordTrialPod(controller, scope, identity);
  await grantTrialStart(controller, scope, identity);
  const stop = {
    identity,
    node_runtime_absent: true as const,
    observed_at: new Date(Date.now() - 2000).toISOString(),
  };
  await holdTrialFinalization(controller, scope, stop);
  return { scope, launch, stop };
};

/** Uploads and applies the checkpoint the trial pod publishes after the agent exits. */
const applyFailedCapture = async (
  failure: (scope: ControllerScope) => Promise<ControllerFailureCause>,
) => {
  const { scope, launch, stop } = await startedTrial();
  const manifest = failedCheckpoint(scope, launch, await failure(scope));
  const encoded = canonicalJson(toJsonValue(manifest));
  await planTrialCapture(controller, scope, manifest, stop);
  for (const index of manifest.files.keys()) {
    const reserved = await reserveTrialCaptureFile(controller, scope, encoded.hash, index);
    expect.assert(reserved);
    await finishTrialCaptureFile(
      controller,
      scope,
      encoded.hash,
      index,
      reserved.transfer.id,
      true,
    );
  }
  const verification = await reserveTrialCaptureVerification(controller, scope, encoded.hash);
  expect.assert(verification);
  await finishTrialCaptureVerification(controller, scope, encoded.hash, verification.transfer.id, {
    key: trialCaptureKey(manifest, encoded.hash),
    bytes: encoded.bytes.byteLength,
    sha256: encoded.hash,
  });
  expect((await applyTrialCapture(controller, scope, encoded.hash)).state).toBe('applied');
  return scope;
};

const readStatus = async (scope: ControllerScope) => {
  const execution = await inOrganization(
    api,
    { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org },
    (client, organization) =>
      readExecution(client, organization, {
        params: { orgId: org, evaluationId: evaluation, executionId: scope.execution_id },
        includeStatus: true,
      }),
  );
  expect.assert(execution.kubernetes_status);
  return execution.kubernetes_status;
};

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: provider failure',
  () => {
    useControllerDatabase();

    test('a provider with no credit ends the trial with MODEL_PROVIDER_CREDIT_EXHAUSTED and its text', async () => {
      const scope = await applyFailedCapture((owned) => capturedCause(owned, claudeNoCredit));
      expect((await readStatus(scope)).trial_failures).toStrictEqual([
        {
          trial_id: scope.trial_id,
          attempt: scope.attempt,
          code: 'MODEL_PROVIDER_CREDIT_EXHAUSTED',
          message:
            'The model provider account has no credit left: "api_error_status":402,"result":"Credit balance is too low","type":"result","duration_ms":128,"uuid":"00000000-0000-4000-8000-000000000402","queued_turn_count":0,"result_index":0} stderr: request rejected for token [redacted]',
          next: 'Add credit to the provider account and run the execution again, or export another key and run malm server up.',
        },
      ]);
    });
  },
);
