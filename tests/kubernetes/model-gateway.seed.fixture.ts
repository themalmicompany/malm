import { expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { bindControllerModelGrant } from '../../apps/api/src/evals/executions/controller/model-grant.ts';
import {
  claimTrialAttempt,
  pinTrialLaunch,
  recordTrialSandbox,
  grantTrialStart,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import {
  kubernetesIntentRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { sha256 } from '@malm/contracts';
import { admin, controller, org, evaluation } from './model-gateway.fixture.ts';

export const seed = async (tenant = org, definition = evaluation) => {
  const execution = randomUUID(),
    id = randomUUID();
  const frozen = { ...config, evaluation_id: definition };
  const resources = {
    concurrency: 1,
    cpu_millis: 1000,
    memory_mib: 3072,
    disk_mib: 16384,
    pids: 256,
    timeout_seconds: 120,
  };
  const work = {
    action: 'execute',
    action_revision: 1,
    request_id: id,
    request_hash: 'a'.repeat(64),
    state: 'queued',
    requested_by: { kind: 'api-key', id: 'fixture-key' },
    requested_at: new Date().toISOString(),
  };
  const trial = {
    trial_id: 'scenario-0-coding-agent-0-repeat-1',
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: 1,
    attempt: 1,
  };
  await admin.execute(
    sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,review_agents,inputs,selection,status,current_request_id,created_by_kind,created_by_id) VALUES (${execution},${tenant},${definition},${JSON.stringify(frozen)}::jsonb,${JSON.stringify(frozen.agents)}::jsonb,${JSON.stringify({ key: 'inputs/model-fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,${JSON.stringify({ manifest: null, trials: [trial] })}::jsonb,'queued',${id},'api-key','fixture-key')`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${id},${execution},${tenant},'submit',${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${'a'.repeat(64)})`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_states(execution_id,org_id) VALUES (${execution},${tenant})`,
  );
  await admin.execute(
    sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status) VALUES (${tenant},${execution},${trial.trial_id},1,${id},${'a'.repeat(64)},0,0,1,'queued')`,
  );
  const scope = await claimTrialAttempt(controller, {
    org_id: tenant,
    execution_id: execution,
    trial_id: trial.trial_id,
    attempt: 1,
    request_id: id,
    controller_id: randomUUID(),
  });
  expect.assert(scope);
  const nonce = randomBytes(32).toString('base64url');
  const route = {
    ...scope,
    runtime: 'kubernetes_v1' as const,
    purpose: 'task' as const,
    provider: 'openai' as const,
    operation: 'responses' as const,
    model: 'model-a',
  };
  await bindControllerModelGrant(controller, {
    scope: route,
    nonceSha256: sha256(Buffer.from(nonce)),
    create: true,
  });
  const launch = {
    protocol: 'kubernetes_attempt_v1' as const,
    intent_id: randomUUID(),
    pod_name: 'trial-' + randomUUID().replaceAll('-', ''),
    namespace: 'malm-rehearsal',
    image: 'registry.invalid/fixture@sha256:' + 'a'.repeat(64),
    artifact_sha256: 'b'.repeat(64),
    pod_spec_sha256: 'c'.repeat(64),
    created_at: new Date().toISOString(),
  };
  await pinTrialLaunch(controller, scope, kubernetesIntentRecord(launch));
  const identity = {
    namespace: launch.namespace,
    name: launch.pod_name,
    uid: randomUUID(),
    disk_uid: randomUUID(),
    node_name: 'fixture-node',
    node_uid: randomUUID(),
    volume_uid: randomUUID(),
  };
  const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
  await recordTrialSandbox(controller, scope, sandbox);
  await grantTrialStart(controller, scope, { identity: sandbox });
  return { scope, route, nonce };
};
/** One live plan-auth attempt whose trial agent is Claude on the messages route. */
export const seedPlan = async () => {
  const execution = randomUUID(),
    id = randomUUID();
  const frozen = {
    ...config,
    evaluation_id: evaluation,
    agents: [
      {
        kind: 'claude' as const,
        model: 'claude-sonnet-5-5',
        auth: { kind: 'api-key', key_env: 'SECOND_KEY' },
      },
    ],
  };
  const resources = {
    concurrency: 1,
    cpu_millis: 1000,
    memory_mib: 3072,
    disk_mib: 16384,
    pids: 256,
    timeout_seconds: 120,
  };
  const work = {
    action: 'execute',
    action_revision: 1,
    request_id: id,
    request_hash: 'a'.repeat(64),
    state: 'queued',
    requested_by: { kind: 'api-key', id: 'fixture-key' },
    requested_at: new Date().toISOString(),
  };
  const trial = {
    trial_id: 'scenario-0-coding-agent-0-repeat-1',
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: 1,
    attempt: 1,
  };
  await admin.execute(
    sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,review_agents,inputs,selection,status,current_request_id,uses_plan_auth,created_by_kind,created_by_id) VALUES (${execution},${org},${evaluation},${JSON.stringify(frozen)}::jsonb,${JSON.stringify(frozen.agents)}::jsonb,${JSON.stringify({ key: 'inputs/model-fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,${JSON.stringify({ manifest: null, trials: [trial] })}::jsonb,'queued',${id},true,'api-key','fixture-key')`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${id},${execution},${org},'submit',${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${'a'.repeat(64)})`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_states(execution_id,org_id) VALUES (${execution},${org})`,
  );
  await admin.execute(
    sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status) VALUES (${org},${execution},${trial.trial_id},1,${id},${'a'.repeat(64)},0,0,1,'queued')`,
  );
  const scope = await claimTrialAttempt(controller, {
    org_id: org,
    execution_id: execution,
    trial_id: trial.trial_id,
    attempt: 1,
    request_id: id,
    controller_id: randomUUID(),
  });
  expect.assert(scope);
  const nonce = randomBytes(32).toString('base64url');
  const route = {
    ...scope,
    runtime: 'kubernetes_v1' as const,
    purpose: 'task' as const,
    provider: 'anthropic' as const,
    operation: 'messages' as const,
    model: 'claude-sonnet-5-5',
    plan_auth: true as const,
  };
  await bindControllerModelGrant(controller, {
    scope: route,
    nonceSha256: sha256(Buffer.from(nonce)),
    create: true,
  });
  const launch = {
    protocol: 'kubernetes_attempt_v1' as const,
    intent_id: randomUUID(),
    pod_name: 'trial-' + randomUUID().replaceAll('-', ''),
    namespace: 'malm-rehearsal',
    image: 'registry.invalid/fixture@sha256:' + 'a'.repeat(64),
    artifact_sha256: 'b'.repeat(64),
    pod_spec_sha256: 'c'.repeat(64),
    created_at: new Date().toISOString(),
  };
  await pinTrialLaunch(controller, scope, kubernetesIntentRecord(launch));
  const identity = {
    namespace: launch.namespace,
    name: launch.pod_name,
    uid: randomUUID(),
    disk_uid: randomUUID(),
    node_name: 'fixture-node',
    node_uid: randomUUID(),
    volume_uid: randomUUID(),
  };
  const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
  await recordTrialSandbox(controller, scope, sandbox);
  await grantTrialStart(controller, scope, { identity: sandbox });
  return { execution, route, nonce };
};
