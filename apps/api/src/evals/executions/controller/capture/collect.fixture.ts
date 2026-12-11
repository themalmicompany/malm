import { host } from './collect-mocks.fixture.ts';
import { controllerConfig } from '../config.fixture.ts';
import { basename, join } from 'node:path';
import { vi } from 'vitest';
import { openDatabase } from '../../../../database/connection.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  computeCaptureDirectory,
  controllerCaptureInvocationSchema,
  controllerCaptureResultSchema,
  controllerComputeWorkspace,
  controllerScopeSchema,
  controllerTrialCheckpointSchema,
  evalConfigSchema,
  inputReferenceSchema,
  preparedEvalCandidateSchema,
  workRequestSchema,
} from '@malm/eval-contracts';
import { controllerRequestedFactSchema } from '../config.schema.ts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { computeAllocationSchema } from '../runtime/compute.schema.ts';
import {
  controllerCaptureRequestedSchema,
  controllerCollectedCaptureSchema,
} from './capture.schema.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';

export const artifact = 'a'.repeat(64);
export const modelSecret = 'fixture-model-password';
export const scope = controllerScopeSchema.parse({
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
});
const podIdentity = {
  namespace: 'malm-trials',
  name: 'trial-' + 'f'.repeat(32),
  uid: 'pod-uid',
  disk_uid: 'disk-uid',
};
const observedAt = '2026-12-02T00:00:00.000Z';
const proof = { identity: podIdentity, node_runtime_absent: true, observed_at: observedAt };
const resources = {
  memory_max: '768M',
  swap_max: '0',
  pids_max: '192',
  cpu_max: '50%',
  memory_peak: '100M',
};

const workConfig = evalConfigSchema.parse({
  name: 'Fixture evaluation',
  evaluation_id: 'found-246-collect',
  company: {
    id: 'malm',
    name: 'Malm',
    logo_url: 'https://example.com/logo.svg',
    product: { id: 'fixture', name: 'Fixture' },
  },
  source: { kind: 'local', path: 'fixture' },
  interface: { kind: 'cli', command: 'fixture' },
  env: { FIXTURE_KEY: { kind: 'env', from_env: 'FIXTURE_KEY' } },
  agents: [
    {
      kind: 'codex',
      model: 'gpt-5.5',
      auth: { kind: 'api-key', key_env: 'FIXTURE_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'scenario-0',
      prompt: 'Do the fixture task.',
      requirements: [
        {
          id: 'output',
          kind: 'cli',
          match: { any_of: [{ prefix: ['fixture', '--help'] }] },
          expect: { exit_code: 0 },
        },
      ],
    },
  ],
});
const workCandidate = preparedEvalCandidateSchema.parse({
  kind: 'mcp-http',
  name: 'fixture',
  url: 'https://example.invalid/mcp',
  identity: { name: 'fixture' },
  inspection: { kind: 'mcp', tools: [] },
  runtime: {
    kind: 'docker',
    image: 'fixture-image',
    image_id: 'sha256:' + 'b'.repeat(64),
    platform: 'linux/amd64',
    agent_installations: ['codex'],
    working_directory: '/workspace',
  },
});
const selected = {
  trial_id: scope.trial_id,
  scenario_id: 'scenario-0',
  coding_agent_index: 0,
  repetition: 1,
  attempt: 1,
};
const work = {
  evaluation_id: scope.execution_id,
  input_manifest: inputReferenceSchema.parse({
    key: 'inputs/fixture',
    sha256: 'c'.repeat(64),
    bytes: 100,
    revision: 1,
  }),
  config: workConfig,
  candidate: workCandidate,
  work_request: workRequestSchema.parse({
    action: 'execute',
    request_id: scope.request_id,
    request_hash: 'd'.repeat(64),
    action_revision: 1,
    state: 'started',
    requested_by: { kind: 'api-key', id: 'fixture-key' },
    requested_at: observedAt,
  }),
  selected,
};

export const configSha = canonicalJson(toJsonValue(workConfig)).hash;
const preparationSha = canonicalJson(toJsonValue(workCandidate)).hash;
const inputSha = work.input_manifest.sha256;
const scopeHash = canonicalJson(toJsonValue(scope)).hash;
const runtimeUnit = 'malm-kube-' + scopeHash.slice(0, 32);
export const captureUnit = 'malm-capture-' + scopeHash.slice(0, 32);
export const computeName = 'runtime-' + scopeHash.slice(0, 32);

const configFor = (directory: string) =>
  controllerConfig({
    CONTROLLER_STATE_DIRECTORY: directory,
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1:1/malm',
    CONTROLLER_RUNTIME_SHA256: artifact,
    CONTROLLER_REHEARSAL_MODEL_KEY: modelSecret,
  });

/** One never-connected pool; the capture work reader is the mocked boundary. */
export const pool = Object.assign(
  openDatabase('postgresql://malm_controller:fixture-db-password@127.0.0.1:1/malm'),
  { execute: () => Promise.resolve({ rows: [] }) },
);

export let root: string;
export let config: ReturnType<typeof configFor>;
export const attempt = () => controllerAttemptDirectory(config, scope);
export const attemptPath = (...parts: string[]) => join(attempt(), ...parts);
const runtimeDirectory = () =>
  join(
    config.CONTROLLER_STATE_DIRECTORY,
    'runs',
    scope.execution_id,
    scope.trial_id,
    '1',
    'runtime',
  );
export const computeSpool = () => join(computeCaptureDirectory(scope), 'checkpoint');
export const vault = () => join(attempt(), 'capture', 'sealed');

export const requestedFor = (compute: boolean) =>
  controllerRequestedFactSchema.parse({
    scope,
    unit: runtimeUnit,
    artifact_sha256: artifact,
    runtime_directory: runtimeDirectory(),
    ...(compute ? { compute_name: computeName } : {}),
  });
export const allocation = () =>
  computeAllocationSchema.parse({
    name: computeName,
    namespace: 'malm-trials',
    image: 'registry.example/malm/runtime@sha256:' + 'e'.repeat(64),
    intent_id: '50000000-0000-4000-8000-000000000001',
    placement: {
      pod_uid: '50000000-0000-4000-8000-000000000002',
      claim_uid: '50000000-0000-4000-8000-000000000003',
      volume_uid: '50000000-0000-4000-8000-000000000004',
      volume_name: 'runtime-volume',
      node_name: 'node-1',
      node_uid: '50000000-0000-4000-8000-000000000005',
      artifact_sha256: artifact,
    },
  });
export const outcomeFor = (status: 'unknown' | 'completed') => ({
  scope,
  result:
    status === 'unknown'
      ? { execution_id: scope.execution_id, status: 'unknown' }
      : { execution_id: scope.execution_id, status: 'completed', resources },
  proof,
  directory: join(controllerComputeWorkspace, 'run'),
});
const manifestFor = (status: 'unknown' | 'completed') =>
  controllerTrialCheckpointSchema.parse({
    ...scope,
    protocol: 'trial_capture_v1',
    owner_epoch: scope.controller_epoch,
    schema_version: 1,
    evaluation_id: scope.execution_id,
    action_revision: 1,
    sequence: 1,
    status,
    config_sha256: configSha,
    preparation_sha256: preparationSha,
    input_sha256: inputSha,
    release_hash: artifact,
    attempts: [
      {
        trial_id: scope.trial_id,
        attempt: 1,
        status: 'completed',
        record: `trials/${scope.trial_id}/attempts/1/trial.json`,
        grade: null,
      },
    ],
    files: [
      { path: 'execution.json', bytes: 2, sha256: '0'.repeat(64) },
      { path: `trials/${scope.trial_id}/attempts/1/trial.json`, bytes: 2, sha256: '1'.repeat(64) },
    ],
  });
export const resultFor = (directory: string, status: 'unknown' | 'completed') => {
  const manifest = manifestFor(status);
  return controllerCaptureResultSchema.parse({
    protocol: 'controller_capture_v1',
    directory,
    sha256: canonicalJson(toJsonValue(manifest)).hash,
    manifest,
  });
};
export const invocationFor = (status: 'unknown' | 'completed') => {
  const outcome = outcomeFor(status);
  return controllerCaptureInvocationSchema.parse({
    protocol: 'controller_capture_v1',
    collection: {
      directory: outcome.directory,
      controller_directory: controllerComputeWorkspace,
      compute_workspace: true,
      spool_directory: computeSpool(),
      identity: {
        ...scope,
        protocol: 'trial_capture_v1',
        owner_epoch: scope.controller_epoch,
        schema_version: 1,
        evaluation_id: scope.execution_id,
        action_revision: 1,
        sequence: 1,
        status,
        config_sha256: configSha,
        preparation_sha256: preparationSha,
        input_sha256: inputSha,
        release_hash: artifact,
      },
      selected_trials: [selected],
      secrets: [modelSecret],
      ephemeral_secrets: [modelSecret],
    },
  });
};
export const intentFor = (status: 'unknown' | 'completed') => {
  const invocation = invocationFor(status);
  return controllerCaptureRequestedSchema.parse({
    scope,
    unit: captureUnit,
    artifact_sha256: artifact,
    fingerprint: canonicalJson(toJsonValue(invocation)).hash,
  });
};
export const collectedFor = (result: ReturnType<typeof resultFor>) =>
  controllerCollectedCaptureSchema.parse({
    scope,
    artifact_sha256: artifact,
    result,
  });
const hydrate = () => {
  host.readWork.mockResolvedValue(work);
  host.readOutcome.mockResolvedValue(outcomeFor('completed'));
  host.readSecrets.mockResolvedValue({ grant: modelSecret, durable: [] });
  host.runChild.mockRejectedValue(new Error('Unexpected capture child.'));
  host.download.mockRejectedValue(new Error('Unexpected compute download.'));
};
export const resetCollectHost = () => {
  vi.resetAllMocks();
  const state = runtimeHost();
  state.reset();
  state.onCreate = (path) => {
    host.writes.push(basename(path.replace(/\.json\..*\.pending$/u, '.json')));
  };
  root = '/state';
  host.writes = [];
  config = configFor(root);
  hydrate();
};
