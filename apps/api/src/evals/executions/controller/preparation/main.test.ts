import { beforeEach, expect, test, vi } from 'vitest';
import { basename } from 'node:path';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import { openDatabase } from '../../../../database/connection.ts';
import { createObjectStore } from '@malm/object-storage';
import { ChildPodError } from '../runtime/child-pod.ts';
import {
  controllerExecutionActionSchema,
  controllerPreparationObservationSchema,
  controllerPreparationRequest,
  controllerPreparationResources,
  controllerPreparationStopSchema,
  evalConfigSchema,
  preparationOptionsFromRequest,
  preparationImageExportSchema,
  preparedEvalCandidateSchema,
} from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import type * as Diagnostics from '../diagnostics.ts';
import type * as ChildPod from '../runtime/child-pod.ts';

const host = vi.hoisted(() => ({
  readWork: vi.fn(),
  requestPreparation: vi.fn(),
  renew: vi.fn(),
  uncertain: vi.fn(),
  fail: vi.fn(),
  commit: vi.fn(),
  findReusable: vi.fn(),
  reuse: vi.fn(),
  pinnedRuntime: vi.fn(),
  runChild:
    vi.fn<
      (...args: unknown[]) => Promise<{ code: number | null; stdout: string; stderr: string }>
    >(),
  recoverPod: vi.fn(),
  kubectl: vi.fn(),
  optionalFact: vi.fn<(path: string) => Promise<unknown>>(),
  saveFact: vi.fn(),
  credentials: vi.fn(),
  validateArchive: vi.fn(),
  mkdir: vi.fn(),
  lstat: vi.fn(),
  stage: vi.fn(),
  reportError:
    vi.fn<
      (
        config: unknown,
        error: Error & { code: string },
        scope: unknown,
        event: string,
      ) => Promise<void>
    >(),
}));

vi.mock('node:fs/promises', () => ({ mkdir: host.mkdir, lstat: host.lstat }));
vi.mock('../actions/ownership.ts', () => ({
  readControllerActionWork: host.readWork,
  requestControllerPreparation: host.requestPreparation,
  renewControllerAction: host.renew,
  markControllerActionUncertain: host.uncertain,
  failControllerPreparation: host.fail,
  commitControllerPreparation: host.commit,
  findReusableControllerPreparation: host.findReusable,
  reuseControllerPreparation: host.reuse,
}));
vi.mock('../release.ts', () => ({
  pinnedControllerRuntime: host.pinnedRuntime,
}));
vi.mock('../runtime/child.ts', () => ({
  runControllerRegistry: (runtime: unknown, invocation: object, signal: AbortSignal) =>
    host.runChild(runtime, { entry: 'registry.py', invocation }, signal),
}));
vi.mock('./builder.ts', () => ({
  registryCredentials: () => ({}),
  runBuilderPreparation: (runtime: unknown, request: object, signal: AbortSignal) =>
    host.runChild(runtime, { request, invocation: { operation: 'prepare' } }, signal),
  readBuilderExport: () => host.optionalFact('builder-export.json'),
  validateBuilderArchive: host.validateArchive,
}));
vi.mock('../runtime/child-pod.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildPod>()),
  recoverPreparationPod: host.recoverPod,
}));
vi.mock('../diagnostics.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Diagnostics>()),
  reportControllerError: host.reportError,
}));
vi.mock('../control.ts', () => ({ controllerKubectl: host.kubectl }));
vi.mock('../state.ts', () => ({
  optionalControllerFact: host.optionalFact,
  saveControllerFact: host.saveFact,
}));
vi.mock('../credentials.ts', () => ({ controllerTargetCredentials: host.credentials }));
vi.mock('./inputs.ts', () => ({
  controllerExecutionRoot: () =>
    '/var/lib/malm/work/orgs/10000000-0000-4000-8000-000000000001/evaluations/10000000-0000-4000-8000-000000000002/executions/10000000-0000-4000-8000-000000000003',
  stageControllerInputs: host.stage,
}));

import { runControllerPreparation } from './main.ts';

const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  evaluation_id: '10000000-0000-4000-8000-000000000002',
  execution_id: '10000000-0000-4000-8000-000000000003',
  request_id: '10000000-0000-4000-8000-000000000004',
  controller_id: '10000000-0000-4000-8000-000000000005',
  action_revision: 1,
};
const artifact = 'a'.repeat(64);
const unit = 'malm-preparation-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
const namespace = 'malm-preparation';
const name = 'preparation-' + 'b'.repeat(32);
const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: scope.controller_id,
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'c'.repeat(64),
  CONTROLLER_PREPARATION_NAMESPACE: namespace,
  CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
  CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_REHEARSAL: '1',
  CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
  CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
  CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
});
const evalConfig = evalConfigSchema.parse({
  name: 'Preparation fixture',
  evaluation_id: scope.evaluation_id,
  company: {
    id: 'malm',
    name: 'Malm',
    logo_url: 'https://example.com/logo.svg',
    product: { id: 'mtest', name: 'MTEST' },
  },
  source: { kind: 'npm', package: 'example', version: '1.0.0' },
  interface: { kind: 'cli', command: 'example' },
  env: { EXAMPLE_API_KEY: { kind: 'env', from_env: 'EXAMPLE_API_KEY' } },
  agents: [
    {
      kind: 'codex',
      model: 'gpt-5.5',
      auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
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
const action = controllerExecutionActionSchema.parse({
  protocol: 'controller_execution_action_v1',
  scope,
  phase: 'preparation',
  state: 'claimed',
  artifact_sha256: artifact,
  resources: controllerPreparationResources,
  lease_expires_at: new Date().toISOString(),
});
const pool = openDatabase('postgresql://malm_controller:fixture@127.0.0.1:1/malm');
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:8333',
  region: 'test',
  accessKeyId: 'fixture-access-key',
  secretAccessKey: 'fixture-storage-password',
});
const podHost = {
  kind: 'pod' as const,
  protocol: 'controller_preparation_pod_v1' as const,
  unit,
  namespace,
  name,
  uid: 'pod-uid',
  pod_absent: true as const,
  observed_at: new Date().toISOString(),
};
const inputSha256 = 'd'.repeat(64);
const preparationSha256 = canonicalJson(
  toJsonValue(
    preparationOptionsFromRequest(
      controllerPreparationRequest(scope, evalConfig, inputSha256, controllerPreparationResources),
    ),
  ),
).hash;
const work = (requestSha256?: string) => ({
  prepared_image: null,
  controller_action: { ...action, ...(requestSha256 ? { request_sha256: requestSha256 } : {}) },
  config: evalConfig,
  input_manifest: { sha256: inputSha256 },
  eligible: true,
});

beforeEach(() => {
  vi.clearAllMocks();
  host.readWork.mockResolvedValue(work());
  host.pinnedRuntime.mockResolvedValue({ runtime: config, manifest: { files: {} } });
  host.optionalFact.mockResolvedValue(null);
  host.findReusable.mockResolvedValue(null);
  host.saveFact.mockResolvedValue(undefined);
  host.credentials.mockResolvedValue({ environment: { TARGET_TOKEN: 'value' }, policy: [] });
  host.validateArchive.mockResolvedValue(undefined);
  host.fail.mockResolvedValue('failed');
  host.mkdir.mockResolvedValue(undefined);
  host.stage.mockResolvedValue(undefined);
  host.renew.mockResolvedValue(true);
  host.lstat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
});

/** The one private diagnostic a failed preparation reports, compared in full. */
const diagnostic = () => {
  expect(host.reportError).toHaveBeenCalledTimes(1);
  const call = host.reportError.mock.calls[0];
  expect(call?.[2]).toStrictEqual(scope);
  expect(call?.[3]).toBe('controller_preparation_failed');
  const error = call?.[1];
  return { name: error?.name, code: error?.code, message: error?.message, cause: error?.cause };
};

test('claimed preparation passes the resolved binding identity to its launch gate', async () => {
  const policy = [
    {
      reference: 'TARGET_REF',
      revision: 1,
      purpose: 'product-test',
      destination: 'https://example.invalid',
      vault: {
        store: 'malm',
        connection_id: '10000000-0000-4000-8000-000000000006',
        version: 2,
        field: 'token',
      },
    },
  ];
  const refusal = new ApiError(409, 'CONNECTION_REFERENCE_UNAVAILABLE', 'Fixture binding changed.');
  host.credentials.mockResolvedValue({ environment: {}, policy });
  host.requestPreparation.mockRejectedValueOnce(refusal);

  await expect(
    runControllerPreparation(config, pool, store, action, new AbortController().signal),
  ).rejects.toBe(refusal);
  expect(host.requestPreparation).toHaveBeenCalledWith(pool, scope, expect.any(String), policy);
  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.uncertain).toHaveBeenCalledWith(pool, scope);
});

test.each(['CONNECTION_VERSION_UNAVAILABLE', 'CONNECTION_CHANGED'] as const)(
  'a claimed preparation closes without requesting launch when resolving credentials returns %s',
  async (code) => {
    const refusal = new ApiError(409, code, 'Fixture credential refused.');
    host.credentials.mockRejectedValueOnce(refusal);

    await expect(
      runControllerPreparation(config, pool, store, action, new AbortController().signal),
    ).rejects.toBe(refusal);

    expect(host.fail.mock.calls).toStrictEqual([[pool, scope]]);
    expect(host.uncertain).not.toHaveBeenCalled();
    expect(host.stage).not.toHaveBeenCalled();
    expect(host.requestPreparation).not.toHaveBeenCalled();
    expect(host.runChild).not.toHaveBeenCalled();
    expect(diagnostic()).toStrictEqual({
      name: 'ControllerOperationError',
      code,
      message: `Preparation could not resolve its connection credentials.; cause=Error[${code}]: Fixture credential refused.`,
      cause: undefined,
    });
  },
);

test('a claimed preparation cannot launch with missing vault provenance', async () => {
  host.credentials.mockResolvedValue({
    environment: { TARGET: 'fixture' },
    policy: [
      {
        reference: 'TARGET_REF',
        revision: 1,
        purpose: 'product-test',
        destination: 'https://example.invalid',
      },
    ],
  });

  await expect(
    runControllerPreparation(config, pool, store, action, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'CONNECTION_VERSION_UNAVAILABLE' });

  expect(host.fail.mock.calls).toStrictEqual([[pool, scope]]);
  expect(host.uncertain).not.toHaveBeenCalled();
  expect(host.stage).not.toHaveBeenCalled();
  expect(host.requestPreparation).not.toHaveBeenCalled();
  expect(host.renew).not.toHaveBeenCalled();
  expect(host.runChild).not.toHaveBeenCalled();
});

test('a claimed preparation leaves a transient credential error retryable', async () => {
  const transient = new Error('Database blip');
  host.credentials.mockRejectedValueOnce(transient);

  await expect(
    runControllerPreparation(config, pool, store, action, new AbortController().signal),
  ).rejects.toBe(transient);

  expect(host.fail).not.toHaveBeenCalled();
  expect(host.uncertain).not.toHaveBeenCalled();
  expect(host.stage).not.toHaveBeenCalled();
  expect(host.requestPreparation).not.toHaveBeenCalled();
  expect(host.runChild).not.toHaveBeenCalled();
});

test('a Connection-backed preparation never carries target credential values', async () => {
  host.requestPreparation.mockResolvedValue(true);
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: '' });
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(host.runChild).toHaveBeenCalledTimes(1);
  const intent = host.saveFact.mock.calls.find(([path]) => String(path).endsWith('intent.json'));
  expect(JSON.stringify(intent?.[1])).not.toContain('"environment"');
  expect(JSON.stringify(host.saveFact.mock.calls)).not.toContain('TARGET_TOKEN');
  expect(JSON.stringify(host.requestPreparation.mock.calls)).not.toContain('TARGET_TOKEN');
});

const failedHostStopped = {
  schema_version: 1 as const,
  preparation_sha256: 'f'.repeat(64),
  drained_sha256: '0'.repeat(64),
  stopped_sha256: '1'.repeat(64),
  operations: 0,
};

const terminal = async (launched: { code: number | null; stdout: string; stderr: string }) => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.runChild.mockResolvedValue(launched);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  await runControllerPreparation(config, pool, store, action, new AbortController().signal);
  return controllerPreparationStopSchema.parse(host.fail.mock.calls[0]?.[2]);
};

test('empty stdout still closes the deleted pod with a terminal failure', async () => {
  const proof = await terminal({ code: 0, stdout: '', stderr: '' });
  expect(proof).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_RESULT_MISSING',
      message: 'Pod preparation coordinator exited 0 without a valid result.',
    },
  });
  expect(diagnostic()).toStrictEqual({
    name: 'ControllerOperationError',
    code: 'PREPARATION_POD_RESULT_MISSING',
    message: 'Pod preparation coordinator exited 0 without a valid result.; exit=0',
    cause: undefined,
  });
});

test('a non-zero coordinator exit records the exit code and closes the pod', async () => {
  const proof = await terminal({ code: 1, stdout: '', stderr: 'container runner refused' });
  expect(proof).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 1,
      refusal_code: 'PREPARATION_POD_RESULT_MISSING',
      message:
        'Pod preparation coordinator exited 1 without a valid result. container runner refused',
    },
  });
});

test('a thrown pod preparation keeps its exec exit and stderr in one diagnostic', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  // The builder's own process failure: exit and stripped stderr in the
  // message, the status on the error, and never the raw exec error as a cause.
  const exec = Object.assign(
    new Error('The owned preparation builder command failed. (exit 1): builder failed at its tail'),
    { code: 1 },
  );
  host.runChild.mockRejectedValueOnce(exec);

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: null,
      refusal_code: 'PREPARATION_POD_FAILED',
      message: `Pod-mode preparation did not complete: ${exec.message}`,
    },
  });
  expect(diagnostic()).toStrictEqual({
    name: 'ControllerOperationError',
    code: 'PREPARATION_POD_FAILED',
    message: `Pod-mode preparation did not complete: ${exec.message}; exit=1; cause=Error[1]: ${exec.message}`,
    cause: undefined,
  });
});

test('an unexpected coordinator outcome is terminal, not a thrown uncertainty', async () => {
  const proof = await terminal({
    code: 0,
    stdout: JSON.stringify({ outcome: 'failed', stopped: failedHostStopped }) + '\n',
    stderr: '',
  });
  expect(proof).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_OUTCOME_UNEXPECTED',
      message: 'Pod preparation returned an unexpected failed result (exit 0).',
    },
  });
});

test('a prepared pod image is published and committed against its pod stop proof', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  const candidate = preparedEvalCandidateSchema.parse({
    kind: 'mcp-http',
    name: 'inventory',
    url: 'https://example.invalid/mcp',
    identity: { name: 'inventory' },
    inspection: { kind: 'mcp', tools: [] },
    runtime: {
      kind: 'docker',
      image: 'saved-image',
      image_id: `sha256:${'c'.repeat(64)}`,
      platform: 'linux/arm64',
      agent_installations: ['codex'],
      working_directory: '/workspace',
    },
  });
  const options = preparationOptionsFromRequest(
    controllerPreparationRequest(scope, evalConfig, inputSha256, controllerPreparationResources),
  );
  const digest = `sha256:${'e'.repeat(64)}`;
  const exported = preparationImageExportSchema.parse({
    protocol: 'preparation_image_export_v1',
    owner: options.owner,
    candidate_sha256: canonicalJson(toJsonValue(candidate)).hash,
    archive: `${options.directory}/.oci-exports/image.tar`,
    archive_sha256: 'f'.repeat(64),
    archive_bytes: 1024,
    digest,
    image_id: candidate.runtime.image_id,
    platform: 'linux/arm64',
  });
  const stopped = {
    schema_version: 1 as const,
    preparation_sha256: preparationSha256,
    exit_code: 0,
    kind: 'pod' as const,
  };
  const published = {
    protocol: 'prepared_registry_image_v1' as const,
    image: `registry.example/malm/prepared/${scope.org_id}/${scope.evaluation_id}@${digest}`,
    digest,
    config_digest: candidate.runtime.image_id,
    platform: 'linux/arm64' as const,
    image_id: candidate.runtime.image_id,
    archive_sha256: exported.archive_sha256,
    verified_bytes: 1024,
    verified_files: 2,
  };
  host.runChild
    .mockResolvedValueOnce({
      code: 0,
      stdout:
        JSON.stringify({
          outcome: 'prepared',
          preparation: { candidate, image_export: exported, stopped },
        }) + '\n',
      stderr: '',
    })
    .mockResolvedValueOnce({ code: 0, stdout: JSON.stringify(published) + '\n', stderr: '' });

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(host.recoverPod).toHaveBeenCalledTimes(2);
  expect(host.fail).not.toHaveBeenCalled();
  expect(host.commit).toHaveBeenCalledTimes(1);
  expect(host.commit.mock.calls[0]?.[2]).toMatchObject({
    protocol: 'controller_prepared_image_v1',
    artifact_sha256: artifact,
    preparation: { candidate, image_export: exported, stopped },
    registry: published,
  });
  expect(host.commit.mock.calls[0]?.[3]).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: stopped,
  });
  expect(host.commit.mock.calls[0]?.[4]).toStrictEqual({
    preparation_pod_namespace: namespace,
    preparation_pod_mode: true,
    preparation_exit_code: 0,
  });
  // A restart can resume only if the coordinator result is recorded before publish.
  const observedSave = host.saveFact.mock.calls.findIndex(([path]) =>
    String(path).endsWith('observed.json'),
  );
  expect(host.saveFact.mock.calls[observedSave]?.[1]).toStrictEqual({
    outcome: 'prepared',
    preparation: { candidate, image_export: exported, stopped },
  });
  expect(host.saveFact.mock.invocationCallOrder[observedSave]).toBeLessThan(
    host.runChild.mock.invocationCallOrder[1] ?? 0,
  );
});

test('a rejected archive validation never writes the publish marker, publishes or commits', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValueOnce({
    code: 0,
    stdout: JSON.stringify({ outcome: 'prepared', preparation: recorded.preparation }) + '\n',
    stderr: '',
  });
  host.validateArchive.mockRejectedValueOnce(new Error('Fixture archive invalid.'));

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  // Only the coordinator ran: validation refused before any registry work.
  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({ invocation: { operation: 'prepare' } });
  // The publish grant/marker is never written and the registry is never asked to
  // publish; the action fails with the validation refusal instead of committing.
  expect(host.saveFact).not.toHaveBeenCalledWith(
    expect.stringMatching(/publish-requested\.json$/u),
    expect.anything(),
  );
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]).toMatchObject({
    preparation: { refusal_code: 'PREPARATION_POD_FAILED' },
  });
});

test('a coded builder refusal reaches the user with its code and reason, an uncoded one stays generic', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  host.runChild.mockRejectedValueOnce(
    new ChildPodError('PREPARATION_INTERFACE_UNSUPPORTED', 'Plugin evals cannot run here yet.'),
  );

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(host.fail.mock.calls[0]?.[4]).toStrictEqual({
    code: 'PREPARATION_INTERFACE_UNSUPPORTED',
    message: 'Plugin evals cannot run here yet.',
    next: 'Switch the eval to a CLI interface (published package or uploaded Linux executable), a stdio MCP server from a published package, a plugin from an npm package, or a remote HTTP MCP server, then run eval setup again.',
  });

  host.fail.mockClear();
  host.runChild.mockRejectedValueOnce(
    new ChildPodError('CONTROLLER_REGISTRY_ENDPOINT', 'operator-only /var/lib/x'),
  );

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(host.fail.mock.calls[0]?.[4]).toMatchObject({
    code: 'PREPARATION_POD_FAILED',
    message: 'Preparation failed before any trial could start.',
  });
});

test('a non-zero coordinator exit is failed even when it reports a prepared image', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  const candidate = preparedEvalCandidateSchema.parse({
    kind: 'mcp-http',
    name: 'inventory',
    url: 'https://example.invalid/mcp',
    identity: { name: 'inventory' },
    inspection: { kind: 'mcp', tools: [] },
    runtime: {
      kind: 'docker',
      image: 'saved-image',
      image_id: `sha256:${'c'.repeat(64)}`,
      platform: 'linux/arm64',
      agent_installations: ['codex'],
      working_directory: '/workspace',
    },
  });
  const options = preparationOptionsFromRequest(
    controllerPreparationRequest(scope, evalConfig, inputSha256, controllerPreparationResources),
  );
  const digest = `sha256:${'e'.repeat(64)}`;
  const exported = preparationImageExportSchema.parse({
    protocol: 'preparation_image_export_v1',
    owner: options.owner,
    candidate_sha256: canonicalJson(toJsonValue(candidate)).hash,
    archive: `${options.directory}/.oci-exports/image.tar`,
    archive_sha256: 'f'.repeat(64),
    archive_bytes: 1024,
    digest,
    image_id: candidate.runtime.image_id,
    platform: 'linux/arm64',
  });
  const stopped = {
    schema_version: 1 as const,
    preparation_sha256: preparationSha256,
    exit_code: 1,
    kind: 'pod' as const,
  };
  host.runChild.mockResolvedValueOnce({
    code: 1,
    stdout:
      JSON.stringify({
        outcome: 'prepared',
        preparation: { candidate, image_export: exported, stopped },
      }) + '\n',
    stderr: '',
  });

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 1,
      refusal_code: 'PREPARATION_POD_EXIT_MISMATCH',
      message: 'Pod preparation reported prepared with exit 1.',
    },
  });
});

/**
 * The durable facts a restart finds: the launch marker, the controller's exit
 * observation and the coordinator result it captured before publishing. The
 * pod's own files are never inputs.
 */
const recordedPreparation = () => {
  const candidate = preparedEvalCandidateSchema.parse({
    kind: 'mcp-http',
    name: 'inventory',
    url: 'https://example.invalid/mcp',
    identity: { name: 'inventory' },
    inspection: { kind: 'mcp', tools: [] },
    runtime: {
      kind: 'docker',
      image: 'saved-image',
      image_id: `sha256:${'c'.repeat(64)}`,
      platform: 'linux/arm64',
      agent_installations: ['codex'],
      working_directory: '/workspace',
    },
  });
  const options = preparationOptionsFromRequest(
    controllerPreparationRequest(scope, evalConfig, inputSha256, controllerPreparationResources),
  );
  const digest = `sha256:${'e'.repeat(64)}`;
  const exported = preparationImageExportSchema.parse({
    protocol: 'preparation_image_export_v1',
    owner: options.owner,
    candidate_sha256: canonicalJson(toJsonValue(candidate)).hash,
    archive: `${options.directory}/.oci-exports/image.tar`,
    archive_sha256: 'f'.repeat(64),
    archive_bytes: 1024,
    digest,
    image_id: candidate.runtime.image_id,
    platform: 'linux/arm64',
  });
  const stopped = {
    schema_version: 1 as const,
    preparation_sha256: preparationSha256,
    exit_code: 0,
    kind: 'pod' as const,
  };
  const preparation = { candidate, image_export: exported, stopped };
  const registry = {
    protocol: 'prepared_registry_image_v1' as const,
    image: `registry.example/malm/prepared/${scope.org_id}/${scope.evaluation_id}@${digest}`,
    digest,
    config_digest: candidate.runtime.image_id,
    platform: 'linux/arm64' as const,
    image_id: candidate.runtime.image_id,
    archive_sha256: exported.archive_sha256,
    verified_bytes: 1024,
    verified_files: 2,
  };
  const saved = {
    protocol: 'controller_prepared_image_v1' as const,
    artifact_sha256: artifact,
    preparation,
    registry,
  };
  return { candidate, exported, stopped, preparation, registry, saved };
};

const restart = async (input: {
  exit?: { code: number | null } | null;
  observed?: unknown;
  publishRequested?: boolean;
  transferred?: boolean;
  recovered?: { created: boolean; host: object };
  /** The execution is cancelled after the controller's initial read of its action. */
  cancelledAfterRead?: () => boolean;
}) => {
  const initial = {
    ...work(),
    controller_action: { ...action, state: 'requested', request_sha256: 'e'.repeat(64) },
    organization_live: true,
  };
  host.readWork.mockResolvedValueOnce(initial).mockImplementation(() =>
    Promise.resolve({
      ...initial,
      cancelled: input.cancelledAfterRead?.() ?? false,
    }),
  );
  host.optionalFact.mockImplementation((path: string) => {
    if (path.endsWith('launch-requested.json')) {
      return Promise.resolve({ scope, artifact_sha256: artifact });
    }
    if (path.endsWith('prepare-exit.json')) {
      return Promise.resolve(input.exit ?? null);
    }
    if (path.endsWith('builder-export.json')) {
      const observed = controllerPreparationObservationSchema.safeParse(input.observed);
      return Promise.resolve(
        observed.success &&
          observed.data.outcome === 'prepared' &&
          (input.exit || input.transferred)
          ? { preparation: observed.data.preparation }
          : null,
      );
    }
    if (path.endsWith('observed.json')) {
      return Promise.resolve(input.observed ?? null);
    }
    if (path.endsWith('publish-requested.json') && input.publishRequested) {
      return Promise.resolve({ scope, artifact_sha256: artifact, archive_sha256: 'f'.repeat(64) });
    }
    return Promise.resolve(null);
  });
  host.recoverPod.mockResolvedValue(input.recovered ?? { created: true, host: podHost });
  await runControllerPreparation(config, pool, store, action, new AbortController().signal);
};

const recoveredRefusal = (input: {
  exit_code: number | null;
  refusal_code?: string;
  message: string;
}) => ({
  protocol: 'controller_preparation_stop_v1',
  scope,
  host: podHost,
  preparation: {
    schema_version: 1,
    preparation_sha256: preparationSha256,
    exit_code: input.exit_code,
    ...(input.refusal_code ? { refusal_code: input.refusal_code } : {}),
    message: input.message,
  },
});

test('a restart resumes the recorded coordinator result and commits it', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry) + '\n',
    stderr: '',
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  expect(host.readWork).toHaveBeenCalledTimes(3);
  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    entry: 'registry.py',
    invocation: { operation: 'verify', image_export: recorded.exported },
  });
  expect(host.commit).toHaveBeenCalledTimes(1);
  expect(host.commit.mock.calls[0]?.[2]).toStrictEqual(recorded.saved);
  expect(host.commit.mock.calls[0]?.[3]).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: recorded.stopped,
  });
  expect(host.commit.mock.calls[0]?.[4]).toStrictEqual({
    preparation_pod_namespace: namespace,
    preparation_pod_mode: true,
    preparation_exit_code: 0,
  });
  expect(host.fail).not.toHaveBeenCalled();
});

test('a restart immediately after sealing the transfer reuses its recorded builder exit', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry),
    stderr: '',
  });

  await restart({
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    transferred: true,
  });

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify' },
  });
  expect(host.commit.mock.calls[0]?.[2]).toStrictEqual(recorded.saved);
  expect(host.fail).not.toHaveBeenCalled();
});

test.each(['verify', 'publish'] as const)(
  'a restart re-observes the recorded UID after slow registry %s',
  async (operation) => {
    const recorded = recordedPreparation();
    const afterRegistry = {
      ...podHost,
      observed_at: new Date(Date.parse(podHost.observed_at) + 61_000).toISOString(),
    };
    if (operation === 'publish') {
      host.runChild.mockResolvedValueOnce({ code: 1, stdout: '', stderr: '' });
    }
    host.runChild.mockImplementationOnce(() => {
      host.recoverPod.mockResolvedValue({ created: true, host: afterRegistry });
      return Promise.resolve({ code: 0, stdout: JSON.stringify(recorded.registry), stderr: '' });
    });

    await restart({
      exit: { code: 0 },
      observed: { outcome: 'prepared', preparation: recorded.preparation },
    });

    expect(host.runChild.mock.lastCall?.[1]).toMatchObject({ invocation: { operation } });
    expect(host.recoverPod).toHaveBeenCalledTimes(2);
    const lastRegistryCallOrder = host.runChild.mock.invocationCallOrder.at(-1);
    expect.assert(lastRegistryCallOrder !== undefined);
    expect(host.recoverPod.mock.invocationCallOrder[1]).toBeGreaterThan(lastRegistryCallOrder);
    expect(host.commit).toHaveBeenCalledTimes(1);
    expect(host.commit.mock.calls[0]?.[3]).toStrictEqual({
      protocol: 'controller_preparation_stop_v1',
      scope,
      host: afterRegistry,
      preparation: recorded.stopped,
    });
    expect(host.fail).not.toHaveBeenCalled();
  },
);

test('a replacement UID observed after registry work prevents the resumed commit', async () => {
  const recorded = recordedPreparation();
  const replaced = { ...podHost, replacement_uid: 'replacement-uid' };
  host.runChild.mockImplementationOnce(() => {
    host.recoverPod.mockResolvedValue({ created: true, host: replaced });
    return Promise.resolve({ code: 0, stdout: JSON.stringify(recorded.registry), stderr: '' });
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(
    host.saveFact.mock.calls.some(([path]) => basename(String(path)) === 'prepared-image.json'),
  ).toBe(false);
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]).toMatchObject({ host: replaced });
});

/** Emulates saveControllerFact's immutable fact: an identical re-save is a no-op. */
const immutableFacts = (recorded: Record<string, unknown>) => {
  const facts = new Map(Object.entries(recorded));
  host.saveFact.mockImplementation((path: string, value: object) => {
    const existing = facts.get(basename(path));
    if (
      existing !== undefined &&
      canonicalJson(toJsonValue(existing)).hash !== canonicalJson(toJsonValue(value)).hash
    ) {
      return Promise.reject(
        new Error('Controller fact conflicts with its original durable value.'),
      );
    }
    facts.set(basename(path), value);
    return Promise.resolve();
  });
  return facts;
};

test('a restart after verified publish re-saves the identical fact and commits', async () => {
  const recorded = recordedPreparation();
  const facts = immutableFacts({ 'prepared-image.json': recorded.saved });
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry) + '\n',
    stderr: '',
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  // The recorded export still verifies; replay never uploads it a second time.
  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    entry: 'registry.py',
    invocation: { operation: 'verify' },
  });
  // The pre-publish fact already exists and must be accepted unchanged.
  const reSave = host.saveFact.mock.calls.filter(([path]) =>
    String(path).endsWith('prepared-image.json'),
  );
  expect(reSave).toHaveLength(1);
  expect(reSave[0]?.[1]).toStrictEqual(recorded.saved);
  expect(facts.get('prepared-image.json')).toStrictEqual(recorded.saved);
  expect(host.commit).toHaveBeenCalledTimes(1);
  expect(host.commit.mock.calls[0]?.[2]).toStrictEqual(recorded.saved);
  expect(host.commit.mock.calls[0]?.[3]).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: recorded.stopped,
  });
  expect(host.fail).not.toHaveBeenCalled();
});

test.each(['verify', 'publish'] as const)(
  'a restart cancelled during registry %s closes the recorded pod before committing',
  async (operation) => {
    const recorded = recordedPreparation();
    const afterRegistry = {
      ...podHost,
      observed_at: new Date(Date.parse(podHost.observed_at) + 61_000).toISOString(),
    };
    const missing = { code: 1, stdout: '', stderr: '' };
    const verified = { code: 0, stdout: JSON.stringify(recorded.registry), stderr: '' };
    let cancelled = false;
    host.runChild.mockResolvedValue(verified);
    if (operation === 'publish') {
      host.runChild.mockResolvedValueOnce(missing);
    }
    host.runChild.mockImplementationOnce(async () => {
      await Promise.resolve();
      cancelled = true;
      host.recoverPod.mockResolvedValue({ created: true, host: afterRegistry });
      return operation === 'verify' ? missing : verified;
    });

    await restart({
      exit: { code: 0 },
      observed: { outcome: 'prepared', preparation: recorded.preparation },
      cancelledAfterRead: () => cancelled,
    });

    const operations = operation === 'verify' ? ['verify'] : ['verify', 'publish'];
    expect(host.runChild).toHaveBeenCalledTimes(operations.length);
    operations.forEach((expected, index) => {
      expect(host.runChild.mock.calls[index]?.[1]).toMatchObject({
        invocation: { operation: expected },
      });
    });
    expect(host.commit).not.toHaveBeenCalled();
    expect(host.saveFact).not.toHaveBeenCalledWith(
      expect.stringMatching(/prepared-image\.json$/),
      expect.anything(),
    );
    expect(host.fail).toHaveBeenCalledExactlyOnceWith(
      pool,
      scope,
      {
        protocol: 'controller_preparation_stop_v1',
        scope,
        host: afterRegistry,
        preparation: recorded.stopped,
      },
      {
        preparation_pod_namespace: namespace,
        preparation_pod_mode: true,
        preparation_exit_code: 0,
      },
    );
  },
);

test('a restart cancelled during registry verification never starts an upload', async () => {
  const recorded = recordedPreparation();
  let cancelled = false;
  host.runChild.mockImplementation(async () => {
    await Promise.resolve();
    cancelled = true;
    return { code: 1, stdout: '', stderr: '' };
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    cancelledAfterRead: () => cancelled,
  });

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify' },
  });
  expect(host.fail).toHaveBeenCalledOnce();
  expect(host.commit).not.toHaveBeenCalled();
});

test('a live pod cancelled during registry verification never starts an upload', async () => {
  const recorded = recordedPreparation();
  const active = { ...work(), organization_live: true, cancelled: false };
  host.readWork.mockImplementation(() => Promise.resolve({ ...active }));
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  host.runChild
    .mockResolvedValueOnce({
      code: 0,
      stdout: JSON.stringify({ outcome: 'prepared', preparation: recorded.preparation }),
      stderr: '',
    })
    .mockImplementationOnce(async () => {
      await Promise.resolve();
      active.cancelled = true;
      return { code: 1, stdout: '', stderr: '' };
    });

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(active.cancelled).toBe(true);
  expect(host.runChild).toHaveBeenCalledTimes(2);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({ invocation: { operation: 'prepare' } });
  expect(host.runChild.mock.calls[1]?.[1]).toMatchObject({ invocation: { operation: 'verify' } });
  expect(host.fail).toHaveBeenCalledOnce();
  expect(host.commit).not.toHaveBeenCalled();
});

test('a live pod stop proof with a replacement UID refuses before registry work', async () => {
  const recorded = recordedPreparation();
  const replaced = { ...podHost, replacement_uid: 'replacement-uid' };
  host.readWork.mockResolvedValue({ ...work(), organization_live: true, cancelled: false });
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: replaced });
  host.runChild
    .mockResolvedValueOnce({
      code: 0,
      stdout: JSON.stringify({ outcome: 'prepared', preparation: recorded.preparation }),
      stderr: '',
    })
    .mockResolvedValueOnce({ code: 1, stdout: '', stderr: '' })
    .mockResolvedValue({ code: 0, stdout: JSON.stringify(recorded.registry), stderr: '' });

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({ invocation: { operation: 'prepare' } });
  expect(host.saveFact).not.toHaveBeenCalledWith(
    expect.stringMatching(/prepared-image\.json$/),
    expect.anything(),
  );
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledOnce();
  expect(host.fail.mock.calls[0]?.[2]).toMatchObject({
    host: replaced,
    preparation: { refusal_code: 'PREPARATION_POD_FAILED' },
  });
});

test('a restart with a prior upload intent verifies without sending a second upload', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: '' });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    publishRequested: true,
  });

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify' },
  });
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledOnce();
});

test('a cancellation during the publish fence stops before transmitting the archive', async () => {
  const recorded = recordedPreparation();
  let cancelled = false;
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: '' });
  host.saveFact.mockImplementation(async (path: string) => {
    await Promise.resolve();
    if (path.endsWith('publish-requested.json')) {
      cancelled = true;
    }
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    cancelledAfterRead: () => cancelled,
  });

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify' },
  });
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledOnce();
});

test('cancellation at the commit fence does not log preparation success', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry),
    stderr: '',
  });
  host.commit.mockResolvedValue('cancelled');
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await restart({
      exit: { code: 0 },
      observed: { outcome: 'prepared', preparation: recorded.preparation },
    });

    expect(host.commit).toHaveBeenCalledOnce();
    expect(host.fail).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining('controller_preparation_finished'),
    );
  } finally {
    log.mockRestore();
  }
});

test('a restart cancelled after its first read closes the recorded pod without publishing', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry) + '\n',
    stderr: '',
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    cancelledAfterRead: () => true,
  });

  expect(host.readWork).toHaveBeenCalledTimes(2);
  expect(host.recoverPod).toHaveBeenCalledTimes(1);
  // A cancellation observed before publish never verifies, uploads or commits.
  expect(host.runChild.mock.calls).toHaveLength(0);
  expect(host.commit).not.toHaveBeenCalled();
  // The recorded UID still closes through the existing cancellation transaction.
  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: recorded.stopped,
  });
  expect(host.fail.mock.calls[0]?.[3]).toStrictEqual({
    preparation_pod_namespace: namespace,
    preparation_pod_mode: true,
    preparation_exit_code: 0,
  });
});

test('an export with no controller-recorded exit refuses without a commit', async () => {
  const recorded = recordedPreparation();

  await restart({
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]).toStrictEqual(
    recoveredRefusal({
      exit_code: null,
      refusal_code: 'PREPARATION_POD_RECOVERED',
      message:
        'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
    }),
  );
});

test('a retained pod result with a refusal code refuses without a commit', async () => {
  const recorded = recordedPreparation();

  await restart({
    exit: { code: 0 },
    observed: {
      outcome: 'prepared',
      preparation: {
        ...recorded.preparation,
        stopped: {
          ...recorded.stopped,
          refusal_code: 'PREPARATION_POD_CONTAINERS_UNAVAILABLE',
        },
      },
    },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]).toStrictEqual(
    recoveredRefusal({
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_RECOVERED',
      message:
        'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
    }),
  );
});

test('a retained pod result with a late message refuses without a commit', async () => {
  const recorded = recordedPreparation();

  await restart({
    exit: { code: 0 },
    observed: {
      outcome: 'prepared',
      preparation: {
        ...recorded.preparation,
        stopped: { ...recorded.stopped, message: 'late coordinator note' },
      },
    },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]).toStrictEqual(
    recoveredRefusal({
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_RECOVERED',
      message:
        'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
    }),
  );
});

test('an export that fails registry verification refuses without a commit', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: 'registry unavailable' });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  expect(host.runChild).toHaveBeenCalledTimes(2);
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]).toStrictEqual(
    recoveredRefusal({
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_FAILED',
      message:
        'Pod-mode preparation did not complete: Frozen preparation image is not completely verified in the private registry.',
    }),
  );
});

test('a stop proof for a different pod UID refuses without a commit', async () => {
  const recorded = recordedPreparation();
  const replacement = 'other-pod-uid';

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    recovered: {
      created: true,
      host: { ...podHost, uid: replacement, replacement_uid: replacement },
    },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: { ...podHost, uid: replacement, replacement_uid: replacement },
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_RECOVERED',
      message:
        'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
    },
  });
});

test('a restart without a recorded pod creation refuses without a commit', async () => {
  const recorded = recordedPreparation();
  const absent = {
    kind: 'pod' as const,
    protocol: 'controller_preparation_pod_v1' as const,
    unit,
    namespace,
    name,
    pod_absent: true as const,
    observed_at: new Date().toISOString(),
  };

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    recovered: { created: false, host: absent },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]).toStrictEqual({
    protocol: 'controller_preparation_no_start_v1',
    scope,
    host: absent,
    launch: 'not_requested',
    preparation_resources_absent: true,
  });
});

test('an unchanged revision adopts its verified prepared image without building', async () => {
  const { saved, registry } = recordedPreparation();
  host.findReusable.mockResolvedValue(saved);
  host.runChild.mockResolvedValueOnce({
    code: 0,
    stdout: JSON.stringify(registry) + '\n',
    stderr: '',
  });

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify', image_export: saved.preparation.image_export },
  });
  expect(host.reuse).toHaveBeenCalledWith(pool, scope, saved);
  expect(host.requestPreparation).not.toHaveBeenCalled();
  expect(host.stage).not.toHaveBeenCalled();
});

test('a reusable image missing from the registry falls back to a fresh build', async () => {
  const { saved } = recordedPreparation();
  host.findReusable.mockResolvedValue(saved);
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(false);
  host.runChild.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'missing' });

  await runControllerPreparation(config, pool, store, action, new AbortController().signal);

  expect(host.reuse).not.toHaveBeenCalled();
  expect(host.stage).toHaveBeenCalledTimes(1);
});
