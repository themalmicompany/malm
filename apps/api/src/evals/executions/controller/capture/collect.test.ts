import { lstat, mkdir } from 'node:fs/promises';
import { controllerConfig } from '../config.fixture.ts';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeEach, expect, test, vi, type Mock } from 'vitest';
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
import { errorCode } from '@malm/os-compat';
import { controllerRequestedFactSchema } from '../config.schema.ts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { computeAllocationSchema } from '../runtime/compute.schema.ts';
import {
  computeCollectionFailureSchema,
  controllerCaptureRequestedSchema,
  controllerCollectedCaptureSchema,
} from './capture.schema.ts';
import { collectControllerCapture } from './collect.ts';
import type * as ControllerModel from '../model.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';

const host = vi.hoisted(
  (): {
    writes: string[];
    readWork: Mock<(...args: unknown[]) => Promise<unknown>>;
    readOutcome: Mock<(...args: unknown[]) => Promise<unknown>>;
    readSecrets: Mock<typeof ControllerModel.readControllerCaptureSecrets>;
    runChild: Mock<
      (
        config: unknown,
        input: {
          unit: string;
          directory: string;
          entry: string;
          invocation: unknown;
          computeCapture?: unknown;
        },
        signal: AbortSignal,
      ) => Promise<{ code: number | null; stdout: string; stderr: string }>
    >;
    download: Mock<(...args: unknown[]) => Promise<unknown>>;
  } => ({
    writes: [],
    readWork: vi.fn(),
    readOutcome: vi.fn(),
    readSecrets: vi.fn(),
    runChild: vi.fn(),
    download: vi.fn(),
  }),
);

/**
 * The no-DAC controller host. Fact publication, custody renames and the sealed
 * spool all run against the same fake kernel permissions the rehearsal host has.
 */
vi.mock('node:fs/promises', async () => {
  const { runtimeHostFileSystem } = await import('../runtime-host.fixture.ts');
  return runtimeHostFileSystem();
});
vi.mock('./work.ts', () => ({
  readControllerCaptureWork: host.readWork,
}));
vi.mock('./compute-download.ts', () => ({ downloadComputeCapture: host.download }));
vi.mock('./outcome.ts', () => ({ readCaptureOutcome: host.readOutcome }));
vi.mock('../model.ts', () => ({ readControllerCaptureSecrets: host.readSecrets }));
vi.mock('../runtime/child.ts', () => ({
  runBoundedChild: host.runChild,
}));

import { readControllerFact, saveControllerFact } from '../state.ts';

const artifact = 'a'.repeat(64);
const modelSecret = 'fixture-model-password';
const scope = controllerScopeSchema.parse({
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
});
const sibling = controllerScopeSchema.parse({
  ...scope,
  trial_id: 'scenario-0-coding-agent-0-repeat-2',
  request_id: '30000000-0000-4000-8000-000000000002',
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

const configSha = canonicalJson(toJsonValue(workConfig)).hash;
const preparationSha = canonicalJson(toJsonValue(workCandidate)).hash;
const inputSha = work.input_manifest.sha256;
const scopeHash = canonicalJson(toJsonValue(scope)).hash;
const runtimeUnit = 'malm-kube-' + scopeHash.slice(0, 32);
const captureUnit = 'malm-capture-' + scopeHash.slice(0, 32);
const computeName = 'runtime-' + scopeHash.slice(0, 32);

const configFor = (directory: string) =>
  controllerConfig({
    CONTROLLER_STATE_DIRECTORY: directory,
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1:1/malm',
    CONTROLLER_RUNTIME_SHA256: artifact,
    CONTROLLER_REHEARSAL_MODEL_KEY: modelSecret,
  });

/** One never-connected pool; the capture work reader is the mocked boundary. */
const pool = Object.assign(
  openDatabase('postgresql://malm_controller:fixture-db-password@127.0.0.1:1/malm'),
  { execute: () => Promise.resolve({ rows: [] }) },
);

let root: string;
let config: ReturnType<typeof configFor>;
const attempt = () => controllerAttemptDirectory(config, scope);
const attemptPath = (...parts: string[]) => join(attempt(), ...parts);
const runtimeDirectory = () =>
  join(
    config.CONTROLLER_STATE_DIRECTORY,
    'runs',
    scope.execution_id,
    scope.trial_id,
    '1',
    'runtime',
  );
const computeSpool = () => join(computeCaptureDirectory(scope), 'checkpoint');
const vault = () => join(attempt(), 'capture', 'sealed');

const saveFact = async (path: string, value: object) => {
  // The attempt root is created 0:2000 0750 by the controller, so children can
  // traverse to a directory handed to them.
  await mkdir(dirname(path), { recursive: true, mode: 0o750 });
  await saveControllerFact(path, value);
};
const collectedAbsent = async () => {
  const error: unknown = await lstat(attemptPath('capture-collected.json')).catch(
    (reason: unknown) => reason,
  );
  expect(errorCode(error)).toStrictEqual('ENOENT');
};
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const refusal = async (promise: Promise<unknown>, message: string) => {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(messageOf(error)).toStrictEqual(message);
};

const requestedFor = (compute: boolean) =>
  controllerRequestedFactSchema.parse({
    scope,
    unit: runtimeUnit,
    artifact_sha256: artifact,
    runtime_directory: runtimeDirectory(),
    ...(compute ? { compute_name: computeName } : {}),
  });
const allocation = () =>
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
const outcomeFor = (status: 'unknown' | 'completed') => ({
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
const resultFor = (directory: string, status: 'unknown' | 'completed') => {
  const manifest = manifestFor(status);
  return controllerCaptureResultSchema.parse({
    protocol: 'controller_capture_v1',
    directory,
    sha256: canonicalJson(toJsonValue(manifest)).hash,
    manifest,
  });
};
const invocationFor = (status: 'unknown' | 'completed') => {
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
const intentFor = (status: 'unknown' | 'completed') => {
  const invocation = invocationFor(status);
  return controllerCaptureRequestedSchema.parse({
    scope,
    unit: captureUnit,
    artifact_sha256: artifact,
    fingerprint: canonicalJson(toJsonValue(invocation)).hash,
  });
};
const collectedFor = (result: ReturnType<typeof resultFor>) =>
  controllerCollectedCaptureSchema.parse({
    scope,
    artifact_sha256: artifact,
    result,
  });
const run = (signal = new AbortController().signal) => {
  host.writes = [];
  return collectControllerCapture(config, pool, scope, signal);
};
const hydrate = () => {
  host.readWork.mockResolvedValue(work);
  host.readOutcome.mockResolvedValue(outcomeFor('completed'));
  host.readSecrets.mockResolvedValue({ grant: modelSecret, durable: [] });
  host.runChild.mockRejectedValue(new Error('Unexpected capture child.'));
  host.download.mockRejectedValue(new Error('Unexpected compute download.'));
};
beforeEach(() => {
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
});

afterAll(async () => {
  await pool.$client.end();
});

test('a retained capture is returned unchanged without reading or collecting again', async () => {
  const result = resultFor(vault(), 'unknown');
  const retained = collectedFor(result);
  await saveFact(attemptPath('capture-collected.json'), retained);

  await expect(run()).resolves.toStrictEqual(result);

  expect(host.readOutcome).not.toHaveBeenCalled();
  expect(host.readWork).not.toHaveBeenCalled();
  expect(host.readSecrets).not.toHaveBeenCalled();
  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.download).not.toHaveBeenCalled();
  expect(host.writes).toStrictEqual([]);
  await expect(
    readControllerFact(attemptPath('capture-collected.json'), controllerCollectedCaptureSchema),
  ).resolves.toStrictEqual(retained);
});

const retainedMismatches = [
  {
    name: 'scope',
    fact: () => ({ ...collectedFor(resultFor(vault(), 'unknown')), scope: sibling }),
  },
  {
    name: 'artifact',
    fact: () => ({
      ...collectedFor(resultFor(vault(), 'unknown')),
      artifact_sha256: 'b'.repeat(64),
    }),
  },
  {
    name: 'directory',
    fact: () => ({
      ...collectedFor(resultFor(vault(), 'unknown')),
      result: { ...resultFor(vault(), 'unknown'), directory: attemptPath('capture', 'elsewhere') },
    }),
  },
];

test.each(retainedMismatches)(
  'a retained capture with a different $name is refused',
  async ({ fact }) => {
    await saveFact(attemptPath('capture-collected.json'), fact());

    await refusal(run(), 'Retained capture belongs to another scope or release.');

    expect(host.readOutcome).not.toHaveBeenCalled();
    expect(host.runChild).not.toHaveBeenCalled();
    expect(host.download).not.toHaveBeenCalled();
  },
);

test('the compute path publishes the child spool and records the exact facts in order', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
  const allocationFact = allocation();
  await saveFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
    allocationFact,
  );
  host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
  const captured = resultFor(vault(), 'unknown');
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(resultFor(computeSpool(), 'unknown')),
    stderr: '',
  });
  host.download.mockResolvedValue(captured);

  const expectedInvocation = invocationFor('unknown');
  const signal = new AbortController().signal;
  await expect(run(signal)).resolves.toStrictEqual(captured);

  expect(host.download.mock.calls).toStrictEqual([
    [
      config,
      allocationFact,
      expectedInvocation.collection.identity,
      attempt(),
      signal,
      captured.sha256,
    ],
  ]);
  expect(host.runChild.mock.calls[0]?.[1]).toStrictEqual({
    unit: captureUnit,
    directory: attemptPath('capture-runtime'),
    entry: 'trial-capture.js',
    invocation: expectedInvocation,
    computeCapture: allocationFact,
  });
  expect(host.writes).toStrictEqual(['capture-requested.json', 'capture-collected.json']);
  await expect(
    readControllerFact(attemptPath('capture-requested.json'), controllerCaptureRequestedSchema),
  ).resolves.toStrictEqual(intentFor('unknown'));
  await expect(
    readControllerFact(attemptPath('capture-collected.json'), controllerCollectedCaptureSchema),
  ).resolves.toStrictEqual(collectedFor(captured));
});

test.each([true, false])('capture scans durable values with grant present %s', async (hasGrant) => {
  const component = 'fixture-nested-value';
  const structured = JSON.stringify({ nested: [component] });
  const grant = 'x'.repeat(43);
  const model = await vi.importActual<typeof ControllerModel>('../model.ts');
  host.readSecrets.mockImplementationOnce(model.readControllerCaptureSecrets);
  if (hasGrant) {
    await saveFact(attemptPath('model-nonce.json'), {
      scope: {
        ...scope,
        runtime: 'kubernetes_v1',
        purpose: 'task',
        provider: 'openai',
        model: 'gpt-5.5',
        operation: 'responses',
      },
      nonce: grant,
      base_url: 'https://models.invalid',
      ca_sha256: '0'.repeat(64),
    });
  }
  await saveFact(attemptPath('target-credentials.json'), {
    scope,
    config_sha256: configSha,
    environment: { TARGET_REF: structured },
    candidate_env: ['TARGET_REF'],
    secrets: [structured],
    policy: [
      {
        reference: 'TARGET_REF',
        revision: 1,
        purpose: 'product-test',
        destination: 'https://example.invalid',
        vault: { store: 'malm', connection_id: scope.org_id, version: 1, field: 'token' },
      },
    ],
    egress: [],
  });
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
  await saveFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
    allocation(),
  );
  host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(resultFor(computeSpool(), 'unknown')),
    stderr: '',
  });
  host.download.mockResolvedValue(resultFor(vault(), 'unknown'));

  await run();

  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: {
      collection: {
        secrets: [hasGrant ? grant : modelSecret, structured, component],
        ephemeral_secrets: hasGrant ? [grant] : [],
      },
    },
  });
});

test('a capture without its compute placement is refused before any child runs', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(false));

  await refusal(run(), 'Capture requires its original compute runtime placement.');

  expect(host.runChild).not.toHaveBeenCalled();
  await collectedAbsent();
});

test('a rerun after the durable intent completes without rewriting the intent', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
  await saveFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
    allocation(),
  );
  host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: 'fixture child failed' });
  await refusal(run(), 'Compute capture failed; retain its source and workspace.');
  await expect(
    readControllerFact(attemptPath('capture-requested.json'), controllerCaptureRequestedSchema),
  ).resolves.toStrictEqual(intentFor('unknown'));
  host.writes = [];

  const captured = resultFor(vault(), 'unknown');
  host.runChild.mockReset();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(resultFor(computeSpool(), 'unknown')),
    stderr: '',
  });
  host.download.mockReset();
  host.download.mockResolvedValue(captured);

  await expect(run()).resolves.toStrictEqual(captured);
  expect(host.writes).toStrictEqual(['capture-collected.json']);
  await expect(
    readControllerFact(attemptPath('capture-collected.json'), controllerCollectedCaptureSchema),
  ).resolves.toStrictEqual(collectedFor(captured));
});

const computeRefusals: {
  name: string;
  arrange: () => Promise<void>;
  message: string;
}[] = [
  {
    name: 'compute runtime name',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), {
        ...requestedFor(true),
        compute_name: 'runtime-' + '0'.repeat(32),
      });
    },
    message: 'Capture differs from its original compute runtime name.',
  },
  {
    name: 'acknowledged outcome',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue({
        ...outcomeFor('unknown'),
        directory: join(controllerComputeWorkspace, 'elsewhere'),
      });
    },
    message: 'Capture requires the original acknowledged runtime outcome.',
  },
  {
    name: 'changed capture request',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      await saveFact(attemptPath('capture-requested.json'), {
        ...intentFor('unknown'),
        fingerprint: 'b'.repeat(64),
      });
    },
    message: 'Capture request changed after its durable intent.',
  },
  {
    name: 'recorded compute failure',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      await saveFact(attemptPath('compute-collection-failed.json'), {
        code: 'TRIAL_CHECKPOINT_INCOMPLETE',
        phase: 'execution',
      });
    },
    message:
      'Compute capture failed during execution (TRIAL_CHECKPOINT_INCOMPLETE); retain its source and workspace.',
  },
  {
    name: 'unanchored compute child failure',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: 'not a capture failure' });
    },
    message: 'Compute capture failed; retain its source and workspace.',
  },
  {
    name: 'different compute spool',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      host.runChild.mockResolvedValue({
        code: 0,
        stdout: JSON.stringify(resultFor(join(controllerComputeWorkspace, 'other'), 'unknown')),
        stderr: '',
      });
    },
    message: 'Compute capture returned a different spool.',
  },
  {
    name: 'missing compute checkpoint',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      host.runChild.mockResolvedValue({
        code: 0,
        stdout: JSON.stringify(resultFor(computeSpool(), 'unknown')),
        stderr: '',
      });
      host.download.mockResolvedValue(null);
    },
    message: 'Compute capture reported a checkpoint that could not be found.',
  },
];

test.each(computeRefusals)('the compute path refuses a $name', async ({ arrange, message }) => {
  expect.hasAssertions();
  await arrange();

  await refusal(run(), message);

  await collectedAbsent();
});

test('a confirmed compute failure stays durable and refuses the retry without running the child again', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
  await saveFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
    allocation(),
  );
  host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
  host.runChild.mockResolvedValue({
    code: 1,
    stdout: '',
    stderr:
      'CaptureError: Worker evidence capture failed: TRIAL_CHECKPOINT_INCOMPLETE during execution. Preserve the native evidence.',
  });
  const failure = { code: 'TRIAL_CHECKPOINT_INCOMPLETE', phase: 'execution' };
  const message =
    'Compute capture failed during execution (TRIAL_CHECKPOINT_INCOMPLETE); retain its source and workspace.';

  await refusal(run(), message);

  expect(host.writes).toStrictEqual(['capture-requested.json', 'compute-collection-failed.json']);
  await expect(
    readControllerFact(
      attemptPath('compute-collection-failed.json'),
      computeCollectionFailureSchema,
    ),
  ).resolves.toStrictEqual(failure);
  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.download).not.toHaveBeenCalled();

  host.runChild.mockReset();
  host.runChild.mockRejectedValue(new Error('Unexpected capture child.'));
  host.download.mockReset();
  host.download.mockRejectedValue(new Error('Unexpected compute download.'));

  await refusal(run(), message);

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.download).not.toHaveBeenCalled();
  expect(host.writes).toStrictEqual([]);
  await expect(
    readControllerFact(
      attemptPath('compute-collection-failed.json'),
      computeCollectionFailureSchema,
    ),
  ).resolves.toStrictEqual(failure);
  await collectedAbsent();
});

test('a retry with an existing durable intent rejects a pre-aborted signal with its original reason', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
  await saveFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
    allocation(),
  );
  await saveFact(attemptPath('capture-requested.json'), intentFor('unknown'));
  host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
  host.runChild.mockImplementation((_config, _input, signal) => {
    signal.throwIfAborted();
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  });
  const reason = new Error('cancel fixture');
  const controller = new AbortController();
  controller.abort(reason);

  const error: unknown = await run(controller.signal).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  expect(error).toBe(reason);

  expect(host.runChild.mock.calls[0]?.[2]).toBe(controller.signal);
  expect(host.download).not.toHaveBeenCalled();
  expect(host.writes).toStrictEqual([]);
  await collectedAbsent();
});
