import { expect } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerComputeWorkspace,
  runRecordSchema,
  trialRecordSchema,
} from '@malm/eval-contracts';
import {
  claimTrialAttempt,
  grantTrialStart,
  pinTrialLaunch,
  recordTrialSandbox,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { holdTrialFinalization } from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { computeName } from '../../apps/api/src/evals/executions/controller/runtime/compute-placement.ts';
import { candidate as preparedCandidate } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { controllerAttemptDirectory } from '../../apps/api/src/evals/executions/controller/runtime.ts';
import { controllerRuntimeLocation } from '../../apps/api/src/evals/executions/controller/runtime/paths.ts';
import { host } from './controller-capture.host.fixture.ts';
import {
  artifact,
  evaluation,
  frozen,
  org,
  recordPath,
  resources,
  sha256,
  trialId,
  type CaptureSuite,
} from './controller-capture.constants.fixture.ts';

export const seedCapture = async (
  suite: CaptureSuite,
  cancelRunning?: (execution: string) => Promise<void>,
) => {
  const { admin, controller, config } = suite;
  const execution = randomUUID();
  const request = randomUUID();
  const work = {
    action: 'execute',
    action_revision: 1,
    request_id: request,
    request_hash: 'a'.repeat(64),
    state: 'queued',
    requested_by: { kind: 'api-key', id: 'fixture-key' },
    requested_at: new Date().toISOString(),
  };
  const selected = [
    {
      trial_id: trialId,
      scenario_id: 'scenario-0',
      coding_agent_index: 0,
      repetition: 1,
      attempt: 1,
    },
  ];
  await admin.execute(
    sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,created_by_kind,created_by_id) VALUES (${execution},${org},${evaluation},${toJsonValue(frozen)}::jsonb,${toJsonValue({ key: 'inputs/fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,${JSON.stringify({ manifest: null, trials: selected })}::jsonb,'queued',${request},'api-key','fixture-key')`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${request},${execution},${org},'submit',${toJsonValue(work)}::jsonb,${toJsonValue(resources)}::jsonb,${'a'.repeat(64)})`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_states(execution_id,org_id) VALUES (${execution},${org})`,
  );
  await admin.execute(
    sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status) VALUES (${org},${execution},${trialId},1,${request},${'a'.repeat(64)},0,0,1,'queued')`,
  );
  const scope = await claimTrialAttempt(controller, {
    org_id: org,
    execution_id: execution,
    trial_id: trialId,
    attempt: 1,
    request_id: request,
    controller_id: config.CONTROLLER_ID,
  });
  expect.assert(scope);
  expect(scope).toStrictEqual({
    org_id: org,
    execution_id: execution,
    trial_id: trialId,
    attempt: 1,
    request_id: request,
    controller_id: config.CONTROLLER_ID,
    controller_epoch: 1,
  });
  await admin.execute(
    sql`UPDATE malm.execution_states SET preparation=${toJsonValue(preparedCandidate)}::jsonb WHERE org_id=${org} AND execution_id=${scope.execution_id}`,
  );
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
  const intent = kubernetesIntentRecord(launch);
  await pinTrialLaunch(controller, scope, intent);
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
  await cancelRunning?.(execution);
  const status = cancelRunning ? 'cancelled' : 'failed';
  const proof = kubernetesProofRecord({
    identity,
    node_runtime_absent: true,
    observed_at: new Date().toISOString(),
  });
  await holdTrialFinalization(controller, scope, { proof });

  const root = controllerAttemptDirectory(config, scope);
  const runtime = controllerRuntimeLocation(config.CONTROLLER_STATE_DIRECTORY, scope);
  const run = join(runtime.directory, 'run');
  host.vaultDirectory = join(root, 'capture');
  host.runDirectory = run;
  host.computeSpool = join(runtime.directory, 'compute-spool');
  await mkdir(run, { recursive: true, mode: 0o700 });
  const runRecord = runRecordSchema.parse({
    schema_version: '0.2.0',
    execution_id: scope.execution_id,
    evaluation_id: evaluation,
    status,
    created_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    config: frozen,
    grading_policy: 'independent-v1',
    candidate: preparedCandidate,
    trials: [
      {
        trial_id: trialId,
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition: 1,
      },
    ],
    selected_trial_ids: [trialId],
    harbor_directory: '/harbor/run',
  });
  const trialRecord = trialRecordSchema.parse({
    trial_id: trialId,
    execution_id: scope.execution_id,
    attempt: 1,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: 1,
    status,
  });
  const executionBytes = canonicalJson(toJsonValue(runRecord)).bytes;
  const recordBytes = canonicalJson(toJsonValue(trialRecord)).bytes;
  await writeFile(join(run, 'execution.json'), executionBytes);
  await mkdir(dirname(join(run, recordPath)), { recursive: true, mode: 0o700 });
  await writeFile(join(run, recordPath), recordBytes);

  host.facts.set(
    join(root, 'launch-intent.json'),
    JSON.stringify({
      scope,
      intent,
      operation: {
        protocol: 'controller_kubernetes_v1',
        operation: 'stop',
        directory: root,
        context_id: randomUUID(),
        environment: {
          kubeconfig: '/private/kubeconfig',
          namespace: 'malm-trials',
          image: launch.image,
          allow_fixture: true,
        },
        scope,
        intent_id: launch.intent_id,
      },
    }),
  );
  host.facts.set(
    join(root, 'outcome.json'),
    JSON.stringify({
      scope,
      result: {
        execution_id: scope.execution_id,
        status,
        resources: {
          memory_max: '1G',
          swap_max: '0',
          pids_max: '64',
          cpu_max: '1',
          memory_peak: '512M',
        },
      },
      proof,
      directory: join(controllerComputeWorkspace, 'run'),
    }),
  );
  host.facts.set(
    join(root, 'runtime-exit.json'),
    JSON.stringify({ scope, code: 1, stdout: '', stderr: '' }),
  );
  host.facts.set(
    join(root, 'runtime-requested.json'),
    JSON.stringify({
      scope,
      unit: runtime.unit,
      artifact_sha256: artifact,
      runtime_directory: runtime.directory,
      compute_name: computeName(config, scope),
    }),
  );
  host.facts.set(
    join(
      config.CONTROLLER_STATE_DIRECTORY,
      'compute',
      computeName(config, scope),
      'placement.json',
    ),
    JSON.stringify({
      name: computeName(config, scope),
      namespace: 'malm-rehearsal',
      image: config.CONTROLLER_COMPUTE_IMAGE,
      intent_id: randomUUID(),
      placement: {
        pod_uid: randomUUID(),
        claim_uid: randomUUID(),
        volume_uid: identity.volume_uid,
        volume_name: 'runtime-volume',
        node_name: identity.node_name,
        node_uid: identity.node_uid,
        artifact_sha256: artifact,
      },
    }),
  );
  return {
    scope,
    launch,
    identity,
    proof,
    root,
    run,
    files: [
      {
        path: 'execution.json',
        bytes: executionBytes.byteLength,
        sha256: sha256(executionBytes),
      },
      { path: recordPath, bytes: recordBytes.byteLength, sha256: sha256(recordBytes) },
    ],
  };
};
