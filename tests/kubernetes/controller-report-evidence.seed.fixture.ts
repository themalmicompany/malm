import { expect } from 'vitest';
import { Readable } from 'node:stream';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from '../../apps/api/src/database/connection.ts';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  controllerExecutionActionSchema,
  controllerTrialCheckpointSchema,
  checkpointReferenceSchema,
  nativeCheckpointLimits,
  runRecordSchema,
  sealTrialSelection,
  trialAt,
  trialRecordSchema,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import {
  claimTrialAttempt,
  grantTrialStart,
  pinTrialLaunch,
  recordTrialSandbox,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { holdTrialFinalization } from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import {
  finishTrialCaptureFile,
  finishTrialCaptureVerification,
  planTrialCapture,
  reserveTrialCaptureFile,
  reserveTrialCaptureVerification,
} from '../../apps/api/src/evals/executions/controller/capture/plans.ts';
import { applyTrialCapture } from '../../apps/api/src/evals/executions/controller/capture/plans-apply.ts';
import { releaseCapturedTrial } from '../../apps/api/src/evals/executions/controller/capture/plans-release.ts';
import {
  trialCaptureStaging,
  verifyTrialCapture,
} from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { acknowledgeTrialReleaseReceipt } from '../../apps/api/src/evals/executions/controller/capture/receipts.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import {
  claimControllerReport,
  controllerReportKey,
} from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import {
  acknowledgeControllerReportPage,
  grantControllerReportTransfer,
  readControllerReportPage,
} from '../../apps/api/src/evals/executions/controller/actions/report-pages.ts';
import { readControllerReportSummary } from '../../apps/api/src/evals/executions/controller/actions/report-commit.ts';
import {
  candidate as preparedCandidate,
  config as frozenConfig,
} from '../../apps/evals/src/execution/rerun.fixture.ts';

export const bucket = 'test';
export const org = '83000000-0000-4000-8000-000000000001';
export const evaluation = '83000000-0000-4000-8000-000000000002';
export const controllerId = '83000000-0000-4000-8000-000000000003';
const artifact = 'b'.repeat(64);
export const trialIds: [string, string] = [
  'scenario-0-coding-agent-0-repeat-1',
  'scenario-0-coding-agent-0-repeat-2',
];
export const resources = {
  concurrency: 2,
  cpu_millis: 1000,
  memory_mib: 3072,
  disk_mib: 16384,
  pids: 256,
  timeout_seconds: 120,
};
export const frozen = { ...frozenConfig, evaluation_id: evaluation };

const trialFiles = (execution: string, ordinal: number) => {
  const trial = trialAt(execution, frozen, ordinal);
  const record = `trials/${trial.trial_id}/attempts/1/trial.json`;
  const run = runRecordSchema.parse({
    schema_version: '0.2.0',
    execution_id: execution,
    evaluation_id: evaluation,
    status: 'failed',
    created_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    config: frozen,
    grading_policy: 'independent-v1',
    candidate: preparedCandidate,
    trials: [
      {
        trial_id: trial.trial_id,
        scenario_id: trial.scenario_id,
        coding_agent_index: trial.coding_agent_index,
        repetition: trial.repetition,
      },
    ],
    selected_trial_ids: [trial.trial_id],
    redaction_sha256: ['a'.repeat(64)],
    harbor_directory: '/harbor/run',
  });
  const recordBody = trialRecordSchema.parse({
    trial_id: trial.trial_id,
    execution_id: execution,
    attempt: 1,
    scenario_id: trial.scenario_id,
    coding_agent_index: trial.coding_agent_index,
    repetition: trial.repetition,
    status: 'failed',
  });
  const executionBytes = canonicalJson(toJsonValue(run)).bytes;
  const recordBytes = canonicalJson(toJsonValue(recordBody)).bytes;
  return {
    trial,
    record,
    contents: [Buffer.from(executionBytes), Buffer.from(recordBytes)],
    files: [
      {
        path: 'execution.json',
        bytes: executionBytes.byteLength,
        sha256: sha256(executionBytes),
      },
      { path: record, bytes: recordBytes.byteLength, sha256: sha256(recordBytes) },
    ],
  };
};

type Services = { admin: Database; controller: Database; store: ObjectStore };

const captureTrial = async ({ controller, store }: Services, trialScope: ControllerScope) => {
  const ordinal = trialIds.indexOf(trialScope.trial_id);
  expect(ordinal).toBeGreaterThanOrEqual(0);
  const {
    trial,
    record,
    contents: files,
    files: inventory,
  } = trialFiles(trialScope.execution_id, ordinal);
  const launch = {
    protocol: 'kubernetes_attempt_v1' as const,
    intent_id: randomUUID(),
    pod_name: 'trial-' + randomUUID().replaceAll('-', ''),
    namespace: 'malm-rehearsal',
    image: 'registry.invalid/fixture@sha256:' + 'a'.repeat(64),
    artifact_sha256: artifact,
    pod_spec_sha256: 'c'.repeat(64),
    created_at: new Date().toISOString(),
  };
  await pinTrialLaunch(controller, trialScope, kubernetesIntentRecord(launch));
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
  await recordTrialSandbox(controller, trialScope, sandbox);
  await grantTrialStart(controller, trialScope, { identity: sandbox });
  const stop = kubernetesProofRecord({
    identity,
    node_runtime_absent: true,
    observed_at: new Date().toISOString(),
  });
  await holdTrialFinalization(controller, trialScope, { proof: stop });
  const manifest = controllerTrialCheckpointSchema.parse({
    ...trialScope,
    owner_epoch: trialScope.controller_epoch,
    protocol: 'trial_capture_v1',
    schema_version: 1,
    evaluation_id: evaluation,
    action_revision: 1,
    sequence: 1,
    status: 'failed',
    config_sha256: canonicalJson(toJsonValue(frozen)).hash,
    preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
    input_sha256: 'a'.repeat(64),
    release_hash: artifact,
    redaction_checked: true,
    attempts: [
      {
        trial_id: trial.trial_id,
        attempt: 1,
        status: 'failed',
        record,
        grade: null,
        recovery: { status: 'not_started', envelope: null, missing: [] },
      },
    ],
    files: inventory,
  });
  const encoded = canonicalJson(toJsonValue(manifest));
  await planTrialCapture(controller, trialScope, { manifest, stop });
  const uploaded: { index: number; transfer_id: string }[] = [];
  for (const [index, file] of manifest.files.entries()) {
    const bytes = files[index];
    expect.assert(bytes);
    const reserved = await reserveTrialCaptureFile(controller, trialScope, {
      hash: encoded.hash,
      index,
    });
    expect.assert(reserved);
    await store.writeStaging(
      {
        bucket,
        key: trialCaptureStaging(manifest, encoded.hash, {
          index,
          transfer_id: reserved.transfer.id,
        }),
        bytes: file.bytes,
        sha256: file.sha256,
      },
      Readable.from([bytes]),
    );
    await finishTrialCaptureFile(controller, trialScope, {
      hash: encoded.hash,
      index,
      token: reserved.transfer.id,
      success: true,
    });
    uploaded.push({ index, transfer_id: reserved.transfer.id });
  }
  const verification = await reserveTrialCaptureVerification(controller, trialScope, encoded.hash);
  expect.assert(verification);
  const verified = await verifyTrialCapture({
    store,
    bucket,
    manifest,
    work: verification.work,
    hash: encoded.hash,
    uploaded,
    signal: AbortSignal.timeout(30000),
  });
  await finishTrialCaptureVerification(controller, trialScope, {
    hash: encoded.hash,
    token: verification.transfer.id,
    reference: verified.reference,
    outcome: verified.outcome,
  });
  await applyTrialCapture(controller, trialScope, encoded.hash);
  await releaseCapturedTrial(
    controller,
    trialScope,
    kubernetesProofRecord({
      identity,
      acknowledgement_sha256: encoded.hash,
      workspace_absent: true,
      observed_at: new Date().toISOString(),
    }),
  );
  await acknowledgeTrialReleaseReceipt(controller, trialScope);
  return { manifest, reference: verified.reference, contents: files };
};

/** Seeds one execution whose two trials are captured and released, then publishes its report page. */
export const seedReport = async (services: Services) => {
  const { admin, controller, store } = services;
  const checkpoints: z.infer<typeof controllerTrialCheckpointSchema>[] = [];
  const contents: Buffer[][] = [];
  const execution = randomUUID();
  const request = randomUUID();
  const selection = sealTrialSelection(frozen, trialIds);
  const selected = trialIds.map((_id, ordinal) => {
    const trial = trialAt(execution, frozen, ordinal);
    return {
      trial_id: trial.trial_id,
      scenario_id: trial.scenario_id,
      coding_agent_index: trial.coding_agent_index,
      repetition: trial.repetition,
      attempt: trial.attempt,
    };
  });
  const work = {
    action: 'execute',
    action_revision: 1,
    request_id: request,
    request_hash: 'a'.repeat(64),
    state: 'queued',
    requested_by: { kind: 'api-key', id: 'fixture-key' },
    requested_at: new Date().toISOString(),
  };
  await admin.execute(
    sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,materialized_count,is_materialized,created_by_kind,created_by_id)
    VALUES (${execution}::uuid,${org}::uuid,${evaluation}::uuid,${toJsonValue(frozen)}::jsonb,
      ${toJsonValue({ key: 'inputs/fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,
      ${JSON.stringify({ manifest: toJsonValue(selection), trials: selected })}::jsonb,
      'queued',${request}::uuid,2,true,'api-key','fixture-key')`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
    VALUES (${request}::uuid,${execution}::uuid,${org}::uuid,'submit',${toJsonValue(work)}::jsonb,
      ${toJsonValue(resources)}::jsonb,${'a'.repeat(64)})`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_states(execution_id,org_id,preparation)
    VALUES (${execution}::uuid,${org}::uuid,${toJsonValue(preparedCandidate)}::jsonb)`,
  );
  for (const trial of selected) {
    await admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status)
      VALUES (${org}::uuid,${execution}::uuid,${trial.trial_id},1,${request}::uuid,${'a'.repeat(64)},
        ${frozen.scenarios.findIndex((scenario) => scenario.id === trial.scenario_id)},
        ${trial.coding_agent_index},${trial.repetition},'queued')`,
    );
  }
  const scopes: ControllerScope[] = [];
  for (const trial of selected) {
    const claimed = await claimTrialAttempt(controller, {
      org_id: org,
      execution_id: execution,
      trial_id: trial.trial_id,
      attempt: 1,
      request_id: request,
      controller_id: controllerId,
    });
    expect.assert(claimed);
    scopes.push(claimed);
  }
  for (const trialScope of scopes) {
    const captured = await captureTrial(services, trialScope);
    checkpoints.push(captured.manifest);
    contents.push(captured.contents);
  }
  await admin.execute(
    sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state) VALUES (${org}::uuid,${execution}::uuid,${request}::uuid,${trialIds[0]},1,'grade',${randomUUID()},${toJsonValue(checkpointReferenceSchema.parse({ key: 'fixture/native', sha256: 'a'.repeat(64), bytes: 1 }))}::jsonb,'failed')`,
  );
  const scope = {
    org_id: org,
    evaluation_id: evaluation,
    execution_id: execution,
    request_id: request,
    controller_id: controllerId,
    action_revision: 1,
  };
  const closed = controllerExecutionActionSchema.parse({
    protocol: 'controller_execution_action_v1',
    scope,
    phase: 'trials',
    state: 'finished',
    artifact_sha256: artifact,
    resources,
    lease_expires_at: new Date(Date.now() + 120000).toISOString(),
  });
  await admin.execute(
    sql`UPDATE malm.execution_states SET action=${toJsonValue(closed)}::jsonb WHERE execution_id=${execution}::uuid`,
  );
  await claimControllerReport(controller, scope);
  const built = await readControllerReportPage(controller, scope);
  expect.assert(built);
  const first = built.entries[0];
  expect.assert(first);
  const encoded = canonicalJson(toJsonValue(built));
  const reference = {
    key: controllerReportKey(scope, encoded.hash, 'page'),
    bytes: encoded.bytes.length,
    sha256: encoded.hash,
  };
  await grantControllerReportTransfer(controller, scope, {
    reference,
    kind: 'page',
    nextOrdinal: first.ordinal,
    entries: built.entries.length,
  });
  await store.putJson(
    { bucket, key: reference.key },
    parseJson(Buffer.from(encoded.bytes).toString('utf8')),
    { maxBytes: nativeCheckpointLimits.metadata },
  );
  await acknowledgeControllerReportPage(controller, scope, reference);
  const summary = await readControllerReportSummary(controller, scope);
  return { scope, page: built, summary, checkpoints, contents };
};
