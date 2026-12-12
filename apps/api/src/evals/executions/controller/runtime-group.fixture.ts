import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { openDatabase, type Database } from '../../../database/connection.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  evalConfigSchema,
  controllerRuntimeGroupResultSchema,
  type ControllerScope,
} from '@malm/eval-contracts';
import { executionControllerConfigSchema } from './config.schema.ts';
import { LinearObservationError } from './observation.ts';
import { host } from './runtime-group-host.fixture.ts';
import { kubernetesIntentRecord, kubernetesSandboxRecord } from './sandbox/kubernetes.ts';

/** A three-member grouped runtime: frozen work, credentials and placements for each attempt. */
export const artifact = 'a'.repeat(64);
const certificate =
  '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(120) + '\n-----END CERTIFICATE-----';
export const candidate = {
  kind: 'cli' as const,
  identity: { name: 'candidate' },
  inspection: { kind: 'cli' as const, command: 'example' },
  runtime: {
    kind: 'docker' as const,
    image: 'registry.example/malm/eval/trial@sha256:' + 'b'.repeat(64),
    image_id: 'sha256:' + 'c'.repeat(64),
    platform: 'linux/amd64' as const,
    agent_installations: ['codex 1.0.0'],
    working_directory: '/workspace',
  },
  command: 'example',
  args: [],
};
export const configFor = () =>
  evalConfigSchema.parse({
    name: 'MTEST group',
    evaluation_id: 'mtest-group',
    company: {
      id: 'malm',
      name: 'Malm',
      logo_url: 'https://example.com/logo.svg',
      product: { id: 'mtest', name: 'MTEST' },
    },
    source: { kind: 'local', path: 'example' },
    interface: { kind: 'cli', command: 'example' },
    env: { EXAMPLE_API_KEY: { kind: 'env', from_env: 'EXAMPLE_API_KEY' } },
    agents: [
      {
        kind: 'codex',
        model: 'gpt-5.5',
        auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' },
      },
    ],
    settings: { repetitions: 3, concurrency: 1, network: 'sealed' },
    scenarios: [
      {
        id: 'update',
        prompt: 'Update MTEST-1.',
        requirements: [
          {
            id: 'help',
            kind: 'cli',
            match: { any_of: [{ prefix: ['example', '--help'] }] },
            expect: { exit_code: 0 },
          },
        ],
      },
    ],
  });
export const frozen = configFor();
export const configSha = canonicalJson(toJsonValue(frozen)).hash;
export const executionId = '20000000-0000-4000-8000-000000000001';
const scopeFor = (repetition: number): ControllerScope => ({
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: executionId,
  trial_id: `scenario-0-coding-agent-0-repeat-${String(repetition)}`,
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
});
export const failed = scopeFor(1);
export const ordinary = scopeFor(2);
export const declaring = scopeFor(3);
export const scopes = [failed, ordinary, declaring];
export const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_REHEARSAL: '1',
  CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8080',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
});
export const pool: Database = openDatabase(
  'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
);
export const store: ObjectStore = {
  writeStaging: () => Promise.reject(new Error('Unexpected staging write.')),
  verify: () => Promise.reject(new Error('Unexpected verify.')),
  seal: () => Promise.reject(new Error('Unexpected seal.')),
  deleteStaging: () => Promise.reject(new Error('Unexpected delete.')),
  putJson: () => Promise.reject(new Error('Unexpected put.')),
  readJson: () => Promise.reject(new Error('Unexpected read.')),
  readVerified: () => Promise.reject(new Error('Unexpected read.')),
  close: () => undefined,
};

export const workFor = (scope: ControllerScope) => ({
  evaluation_id: executionId,
  input_manifest: {
    key: 'inputs/fixture',
    sha256: 'c'.repeat(64),
    bytes: 100,
    revision: 1,
  },
  prepared_image: null,
  config: frozen,
  candidate,
  resources: {
    concurrency: 1,
    cpu_millis: 1000,
    memory_mib: 2048,
    pids: 256,
    disk_mib: 1024,
  },
  attempt: {
    trial_id: scope.trial_id,
    scenario_id: 'update',
    coding_agent_index: Number(/agent-(\d+)/u.exec(scope.trial_id)?.[1] ?? 0),
    repetition: Number(scope.trial_id.slice(-1)),
    attempt: 1,
    execution_id: executionId,
    status: 'queued' as const,
  },
});

export const placementFor = (scope: ControllerScope, contextId: string) => {
  const intent = {
    protocol: 'kubernetes_attempt_v1' as const,
    intent_id: randomUUID(),
    pod_name: 'trial-' + contextId.replaceAll('-', ''),
    namespace: 'malm-rehearsal',
    image: candidate.runtime.image,
    artifact_sha256: artifact,
    pod_spec_sha256: 'd'.repeat(64),
    created_at: new Date().toISOString(),
  };
  const identity = {
    namespace: 'malm-rehearsal',
    name: 'trial-' + contextId.replaceAll('-', ''),
    uid: 'pod-uid',
    disk_uid: 'disk-uid',
    volume_uid: 'volume-uid',
    node_name: 'node',
    node_uid: 'node-uid',
  };
  return {
    operation: { scope },
    intent: kubernetesIntentRecord(intent),
    sandbox: kubernetesSandboxRecord(identity, intent.intent_id),
    placement: { scope, intent, identity },
  };
};

export const replies: Array<{ status: string }> = [];
export const resources = {
  memory_max: '1G',
  swap_max: '0',
  pids_max: '256',
  cpu_max: '100%',
  memory_peak: '100M',
};

export type ChildInput = {
  dispatch: (line: string) => Promise<{ status: string }>;
  invocation: { assignment: { directory: string } };
};

export const dispatchStarts = async (input: ChildInput) => {
  const directory = input.invocation.assignment.directory;
  for (const scope of scopes) {
    replies.push(
      await input.dispatch(
        JSON.stringify({
          protocol: 'controller_kubernetes_v1',
          request_id: randomUUID(),
          event: 'trial_start',
          trial_id: scope.trial_id,
          attempt: scope.attempt,
          harbor_trial_id: randomUUID(),
          harbor_directory: join(
            directory,
            'trials',
            scope.trial_id,
            'attempts',
            String(scope.attempt),
            'evidence',
            'harbor',
            `${scope.trial_id}__a${String(scope.attempt)}`,
          ),
        }),
      ),
    );
  }
};

export const completeGroup = () => ({
  code: 0,
  stdout: JSON.stringify(
    controllerRuntimeGroupResultSchema.parse({
      execution_id: executionId,
      status: 'completed',
      resources,
      attempts: scopes.map((scope) => ({
        trial_id: scope.trial_id,
        attempt: scope.attempt,
        status: 'completed',
      })),
    }),
  ),
  stderr: '',
});

/** The default host: member 1 fails Linear observation, every other call succeeds. */
export const resetHost = () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  replies.length = 0;
  host.readControllerWork.mockImplementation((_pool, scope) => Promise.resolve(workFor(scope)));
  host.controllerTargetCredentials.mockImplementation((_config, { scope }) =>
    Promise.resolve({
      scope,
      config_sha256: configSha,
      environment: {},
      candidate_env: [],
      secrets: [],
      policy: [],
      egress: [],
    }),
  );
  host.controllerModelCredential.mockImplementation(({ owner }) =>
    Promise.resolve({
      base_url: 'https://10.68.0.2:8080',
      nonce: 'nonce-' + owner.trial_id.padEnd(43, '0'),
      network: {
        model_gateway: { address: '10.68.0.2', port: 8080 },
        model_ca: certificate,
      },
    }),
  );
  host.place.mockImplementation(({ scope, contextId }) => {
    if (scope.trial_id === failed.trial_id) {
      return Promise.reject(
        new LinearObservationError(
          'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE',
          'The controller has no Linear read credential.',
        ),
      );
    }
    return Promise.resolve(placementFor(scope, contextId));
  });
  host.kubernetesControl.mockImplementation((_config, request) =>
    Promise.resolve({
      identity: request.identity,
      node_runtime_absent: true,
      observed_at: new Date().toISOString(),
    }),
  );
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    await dispatchStarts(input);
    return completeGroup();
  });
  host.saveControllerFact.mockResolvedValue();
  host.holdTrialFinalization.mockResolvedValue();
  host.markTrialUncertain.mockResolvedValue();
  host.renewTrialLease.mockResolvedValue(true);
};
