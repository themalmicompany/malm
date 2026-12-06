import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { openDatabase, type Database } from '../../../database/connection.ts';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  mtestEvalConfigSchema,
  linearObservationReceiptSchema,
  linearObservationRequestSchema,
  mtestObservationEvidencePaths,
} from '@malm/eval-contracts';
import { controllerReleaseReceiptSchema } from './capture/capture.schema.ts';
import { executionControllerConfigSchema } from './config.schema.ts';
import {
  stageControllerObservation,
  verifyControllerObservation,
  type ControllerObservationExpectation,
} from './observation-grading.ts';
import {
  observationReceiptPath,
  observationRequestPath,
  observationUnresolvedPath,
} from './observation.ts';

const facts = vi.hoisted(() => ({ store: new Map<string, string>() }));
const host = vi.hoisted(
  (): { readTrialReleaseReceipt: Mock<(...args: unknown[]) => Promise<unknown>> } => ({
    readTrialReleaseReceipt: vi.fn(),
  }),
);

vi.mock('./state.ts', () => ({
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = facts.store.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    facts.store.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = facts.store.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = facts.store.get(path);
    if (text === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
}));
vi.mock('./capture/receipts.ts', () => ({
  readTrialReleaseReceipt: host.readTrialReleaseReceipt,
}));

const execution = '20000000-0000-4000-8000-000000000001';
const request = '30000000-0000-4000-8000-000000000001';
const controller = '40000000-0000-4000-8000-000000000001';
const issue = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const source = 'c'.repeat(64);
const artifact = 'a'.repeat(64);
const captureSha = 'e'.repeat(64);
const trialId = 'scenario-0-coding-agent-0-repeat-1';
const snapshot = 'evidence/snapshot';

const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  evaluation_id: '50000000-0000-4000-8000-000000000001',
  execution_id: execution,
  request_id: request,
  controller_id: controller,
  action_revision: 2,
};
const receiptScope = {
  org_id: scope.org_id,
  execution_id: execution,
  trial_id: trialId,
  attempt: 1,
  request_id: request,
  controller_id: controller,
  controller_epoch: 2,
};
const podIdentity = {
  namespace: 'malm-trials',
  name: 'trial-' + 'f'.repeat(32),
  uid: 'pod-uid',
  disk_uid: 'disk-uid',
};
const observedIssue = {
  id: issue,
  identifier: 'MTEST-1',
  title: 'Synthetic MTEST-1',
  description: 'Synthetic guarded MTEST verification issue.',
  priority: 2,
  archivedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  state: { id: '11111111-1111-4111-8111-111111111111', name: 'In Progress', type: 'started' },
  assignee: null,
  team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
  project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
  labels: [],
};

const frozenConfig = (declaring = true) =>
  mtestEvalConfigSchema.parse({
    name: 'MTEST observation grading',
    evaluation_id: 'mtest-observation-grading',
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
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'update',
        prompt: 'Update MTEST-1.',
        observation: {
          kind: 'linear_mtest_update',
          read_connection: {
            kind: 'connection',
            name: 'mtest-linear-read',
            field: 'read_token',
            id: '70000000-0000-4000-8000-000000000001',
            revision: 1,
          },
          allocations: [{ agent_index: 0, repetition: 1, issue_id: issue }],
        },
        requirements: [
          ...(declaring ? [{ id: 'protected-fields', kind: 'linear-observation' as const }] : []),
          {
            id: 'help',
            kind: 'cli' as const,
            match: { any_of: [{ prefix: ['example', '--help'] }] },
            expect: { exit_code: 0 },
          },
        ],
      },
    ],
  });

const controllerConfig = (directory: string) =>
  executionControllerConfigSchema.parse({
    CONTROLLER_STATE_DIRECTORY: directory,
    CONTROLLER_ID: controller,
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
    CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
    CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
    CONTROLLER_ADMISSION_ENABLED: '0',
    S3_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'test',
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'fixture-access-key',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
  });

const configValue = frozenConfig();
const configSha = canonicalJson(toJsonValue(configValue)).hash;
const stopProof = {
  identity: podIdentity,
  node_runtime_absent: true,
  observed_at: '2026-11-25T00:01:00.000Z',
};
const releasedAt = '2026-11-25T00:03:00.000Z';
const released = controllerReleaseReceiptSchema.parse({
  scope: receiptScope,
  proof: {
    identity: podIdentity,
    acknowledgement_sha256: captureSha,
    workspace_absent: true,
    observed_at: releasedAt,
  },
  status: 'completed',
});
const committed = {
  capture: {
    manifest: { release_hash: artifact, config_sha256: configSha, input_sha256: source },
    sha256: captureSha,
    stop_proof: stopProof,
  },
  proof: released.proof,
  status: 'completed',
};

const beforeReceipt = (overrides: Record<string, unknown> = {}) =>
  linearObservationReceiptSchema.parse({
    protocol: 'linear_mtest_observation_v2',
    phase: 'before',
    generation: 1,
    scope: receiptScope,
    identity: 'a1111111-1111-4111-8111-111111111111',
    issue_id: issue,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    destination: 'https://api.linear.app/graphql',
    observed_at: '2026-11-25T00:00:00.000Z',
    committed_at: '2026-11-25T00:00:01.000Z',
    issue: observedIssue,
    ...overrides,
  });
const afterReceipt = (overrides: Record<string, unknown> = {}) =>
  linearObservationReceiptSchema.parse({
    protocol: 'linear_mtest_observation_v2',
    phase: 'after',
    generation: 1,
    scope: receiptScope,
    identity: 'b2222222-2222-4222-8222-222222222222',
    issue_id: issue,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    destination: 'https://api.linear.app/graphql',
    observed_at: '2026-11-25T00:02:00.000Z',
    committed_at: '2026-11-25T00:02:01.000Z',
    issue: { ...observedIssue, title: 'Synthetic MTEST-1 updated' },
    capture_sha256: captureSha,
    stop_proof_sha256: canonicalJson(toJsonValue(stopProof)).hash,
    pod_identity_sha256: canonicalJson(toJsonValue(podIdentity)).hash,
    release_acknowledgement_sha256: captureSha,
    stopped_at: stopProof.observed_at,
    released_at: releasedAt,
    ...overrides,
  });

const requestFor = (phase: 'before' | 'after', identity: string) =>
  linearObservationRequestSchema.parse({
    protocol: 'linear_mtest_inspection_request_v2',
    phase,
    generation: 1,
    scope: receiptScope,
    identity,
    issue_id: issue,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
  });

const pool: Database = openDatabase(
  'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
);
let stateDirectory: string;
let target: string;
let attemptDirectory: string;
let config: ReturnType<typeof controllerConfig>;

const stateBody = () =>
  JSON.stringify({
    version: 1,
    execution_id: execution,
    trial_id: trialId,
    task_execution_id: '90000000-0000-4000-8000-000000000001',
    policy_version: 'independent-v1',
    advisory: false,
    status: 'completed',
    task_finished_at: releasedAt,
    evidence_ready_at: releasedAt,
    queued_at: releasedAt,
    started_at: null,
    finished_at: releasedAt,
    snapshot: { path: snapshot, sha256: 'd'.repeat(64) },
    reviews: [],
    error: null,
  });

const seed = async (input: {
  declaring?: boolean;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  release?: boolean;
}) => {
  if (input.before !== null) {
    const before = beforeReceipt(input.before ?? {});
    facts.store.set(
      observationRequestPath(attemptDirectory, 'before', 1),
      JSON.stringify(requestFor('before', before.identity)),
    );
    facts.store.set(
      observationReceiptPath(attemptDirectory, 'before', 1, before.identity),
      JSON.stringify(before),
    );
    await writeFile(join(attemptDirectory, `observation-before-1.json`), '{}');
    await writeFile(
      join(attemptDirectory, `observation-before-1-${before.identity}.json`),
      JSON.stringify(before),
    );
  }
  if (input.after !== null) {
    const after = afterReceipt(input.after ?? {});
    facts.store.set(
      observationRequestPath(attemptDirectory, 'after', 1),
      JSON.stringify(requestFor('after', after.identity)),
    );
    facts.store.set(
      observationReceiptPath(attemptDirectory, 'after', 1, after.identity),
      JSON.stringify(after),
    );
    await writeFile(join(attemptDirectory, `observation-after-1.json`), '{}');
    await writeFile(
      join(attemptDirectory, `observation-after-1-${after.identity}.json`),
      JSON.stringify(after),
    );
  }
  if (input.release !== false) {
    facts.store.set(join(attemptDirectory, 'capture-released.json'), JSON.stringify(released));
  }
  const text = stateBody();
  await writeFile(join(target, 'evidence/state.json'), text);
  return {
    work: {
      config: input.declaring === false ? frozenConfig(false) : configValue,
      input_manifest: { sha256: source },
      trials: [{ trial_id: trialId, attempt: 1 }],
    },
    attempt: { judge_state: { path: 'evidence/state.json', sha256: sha256(Buffer.from(text)) } },
  };
};

const sealedExpectation = () => {
  const paths = mtestObservationEvidencePaths(snapshot);
  const before = canonicalJson(toJsonValue(beforeReceipt()));
  const after = canonicalJson(toJsonValue(afterReceipt()));
  return {
    status: 'sealed' as const,
    files: [
      { path: paths.before, sha256: before.hash, bytes: before.bytes.length },
      { path: paths.after, sha256: after.hash, bytes: after.bytes.length },
    ],
  };
};

const stage = (input: {
  work: Awaited<ReturnType<typeof seed>>['work'];
  attempt: Awaited<ReturnType<typeof seed>>['attempt'];
  scope?: typeof scope;
  config?: ReturnType<typeof controllerConfig>;
  baseline?: { files: Array<{ path: string; sha256: string; bytes: number }> } | null;
}) =>
  stageControllerObservation({
    config: input.config ?? config,
    pool,
    scope: input.scope ?? scope,
    work: input.work,
    trial: { trial_id: trialId, attempt: 1 },
    attempt: input.attempt,
    target,
    baseline: input.baseline ?? null,
  });

beforeEach(async () => {
  vi.clearAllMocks();
  facts.store.clear();
  stateDirectory = await mkdtemp('/tmp/malm-observation-grading-');
  config = controllerConfig(stateDirectory);
  target = join(stateDirectory, 'saved', 'trial');
  attemptDirectory = join(stateDirectory, 'runs', execution, trialId, '1');
  await mkdir(attemptDirectory, { recursive: true, mode: 0o700 });
  await mkdir(join(target, snapshot), { recursive: true, mode: 0o700 });
  host.readTrialReleaseReceipt.mockResolvedValue(committed);
});

afterEach(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

afterAll(async () => {
  await pool.$client.end();
});

test('the sealed pair is placed at both fixed paths without another Linear read', async () => {
  const fixture = await seed({});
  const paths = mtestObservationEvidencePaths(snapshot);

  expect(await stage(fixture)).toStrictEqual(sealedExpectation());
  expect(JSON.parse(await readFile(join(target, paths.before), 'utf8'))).toStrictEqual(
    beforeReceipt(),
  );
  expect(JSON.parse(await readFile(join(target, paths.after), 'utf8'))).toStrictEqual(
    afterReceipt(),
  );
  expect(host.readTrialReleaseReceipt).toHaveBeenCalledWith(pool, released.scope);
});

test('a manual grade with a new request and controller id still stages', async () => {
  const fixture = await seed({});

  expect(
    await stage({
      ...fixture,
      scope: {
        ...scope,
        request_id: '30000000-0000-4000-8000-000000000002',
        controller_id: '40000000-0000-4000-8000-000000000002',
      },
    }),
  ).toStrictEqual(sealedExpectation());
});

test('a controller upgrade between the trial and the grade still stages', async () => {
  const fixture = await seed({});
  // The trial sealed its receipts with runtime `artifact`; the deployed controller now
  // runs a different runtime. The committed release, not the current runtime, binds.
  const upgraded = { ...config, CONTROLLER_RUNTIME_SHA256: 'b'.repeat(64) };

  expect(await stage({ ...fixture, config: upgraded })).toStrictEqual(sealedExpectation());
});

test('a sealed artifact that does not match the committed release never becomes a grade', async () => {
  const fixture = await seed({});
  const paths = mtestObservationEvidencePaths(snapshot);
  host.readTrialReleaseReceipt.mockResolvedValue({
    ...committed,
    capture: {
      ...committed.capture,
      manifest: { ...committed.capture.manifest, release_hash: 'b'.repeat(64) },
    },
  });

  expect(await stage(fixture)).toStrictEqual({
    status: 'incomplete',
    paths: [paths.before, paths.after],
  });
  await expect(readFile(join(target, paths.before))).rejects.toThrow();
});

test('a frozen source mismatch leaves the check incomplete', async () => {
  const fixture = await seed({});
  const paths = mtestObservationEvidencePaths(snapshot);

  expect(
    await stage({
      ...fixture,
      work: { ...fixture.work, input_manifest: { sha256: 'd'.repeat(64) } },
    }),
  ).toStrictEqual({ status: 'incomplete', paths: [paths.before, paths.after] });
});

test('an unresolved observation marker leaves the check incomplete', async () => {
  const fixture = await seed({});
  const paths = mtestObservationEvidencePaths(snapshot);
  facts.store.set(
    observationUnresolvedPath(attemptDirectory, 'before'),
    JSON.stringify({
      protocol: 'linear_mtest_observation_unresolved_v1',
      phase: 'before',
      scope: receiptScope,
      reason: 'READ_EXHAUSTED',
      observed_at: '2026-11-25T00:04:00.000Z',
    }),
  );

  expect(await stage(fixture)).toStrictEqual({
    status: 'incomplete',
    paths: [paths.before, paths.after],
  });
  await expect(readFile(join(target, paths.before))).rejects.toThrow();
});

test('an observation that is not bound to the committed release is refused', async () => {
  const fixture = await seed({});
  host.readTrialReleaseReceipt.mockResolvedValue({
    ...committed,
    proof: { ...committed.proof, observed_at: '2026-11-25T00:00:30.000Z' },
  });

  await expect(stage(fixture)).rejects.toThrow('not bound to the committed release');
});

test('an inconsistent before and after pair never becomes a grade', async () => {
  const fixture = await seed({
    before: { observed_at: '2026-11-25T00:05:00.000Z' },
  });

  await expect(stage(fixture)).rejects.toThrow('cannot be graded');
});

test('a missing baseline receipt leaves the check incomplete and stages nothing', async () => {
  const fixture = await seed({ before: null });
  const paths = mtestObservationEvidencePaths(snapshot);

  expect(await stage(fixture)).toStrictEqual({
    status: 'incomplete',
    paths: [paths.before, paths.after],
  });
  await expect(readFile(join(target, paths.before))).rejects.toThrow();
  await expect(readFile(join(target, paths.after))).rejects.toThrow();
});

test('a scenario without the requirement stages nothing', async () => {
  const fixture = await seed({ declaring: false });

  expect(await stage(fixture)).toBeNull();
  expect(host.readTrialReleaseReceipt).not.toHaveBeenCalled();
});

test('a task-authored file at the fixed path refuses the copy', async () => {
  const fixture = await seed({});
  const paths = mtestObservationEvidencePaths(snapshot);
  await mkdir(join(target, snapshot, 'controller-observation'), { recursive: true, mode: 0o700 });
  await writeFile(join(target, paths.before), 'task-authored');

  await expect(stage(fixture)).rejects.toThrow('occupied by different bytes');
});

test('an identical staged copy is reused on a retry', async () => {
  const fixture = await seed({});
  const first = await stage(fixture);
  const paths = mtestObservationEvidencePaths(snapshot);
  const body = await readFile(join(target, paths.before));

  expect(await stage(fixture)).toStrictEqual(first);
  expect(await readFile(join(target, paths.before))).toStrictEqual(body);
});

test('a verified baseline copy is reused when the controller facts are gone', async () => {
  const fixture = await seed({ release: false });
  const paths = mtestObservationEvidencePaths(snapshot);
  const encodedBefore = canonicalJson(toJsonValue(beforeReceipt()));
  const encodedAfter = canonicalJson(toJsonValue(afterReceipt()));
  await mkdir(join(target, snapshot, 'controller-observation'), { recursive: true, mode: 0o700 });
  await writeFile(join(target, paths.before), encodedBefore.bytes);
  await writeFile(join(target, paths.after), encodedAfter.bytes);

  expect(
    await stage({
      ...fixture,
      baseline: {
        files: [
          { path: paths.before, sha256: encodedBefore.hash, bytes: encodedBefore.bytes.length },
          { path: paths.after, sha256: encodedAfter.hash, bytes: encodedAfter.bytes.length },
        ],
      },
    }),
  ).toStrictEqual({
    status: 'sealed',
    files: [
      { path: paths.before, sha256: encodedBefore.hash, bytes: encodedBefore.bytes.length },
      { path: paths.after, sha256: encodedAfter.hash, bytes: encodedAfter.bytes.length },
    ],
  });
});

test('before upload a child copy that differs from the sealed receipt is refused', () => {
  const paths = mtestObservationEvidencePaths(snapshot);
  const expectation: ControllerObservationExpectation = {
    status: 'sealed',
    files: [
      { path: paths.before, sha256: '1'.repeat(64), bytes: 10 },
      { path: paths.after, sha256: '2'.repeat(64), bytes: 20 },
    ],
  };

  expect(() => {
    verifyControllerObservation(expectation, [
      { path: paths.before, sha256: '1'.repeat(64), bytes: 10 },
      { path: paths.after, sha256: '3'.repeat(64), bytes: 20 },
    ]);
  }).toThrow('differs from its sealed receipt');
  expect(() => {
    verifyControllerObservation(expectation, [
      { path: paths.before, sha256: '1'.repeat(64), bytes: 10 },
      { path: paths.after, sha256: '2'.repeat(64), bytes: 20 },
    ]);
  }).not.toThrow();
});

test('an unsealed observation citation is refused before upload', () => {
  const paths = mtestObservationEvidencePaths(snapshot);

  expect(() => {
    verifyControllerObservation({ status: 'incomplete', paths: [paths.before, paths.after] }, [
      { path: paths.before, sha256: '1'.repeat(64), bytes: 10 },
    ]);
  }).toThrow('cites an unsealed controller observation copy');
  expect(() => {
    verifyControllerObservation({ status: 'incomplete', paths: [paths.before, paths.after] }, [
      { path: 'evidence/other.json', sha256: '1'.repeat(64), bytes: 10 },
    ]);
  }).not.toThrow();
  expect(() => {
    verifyControllerObservation({ status: 'incomplete', paths: null }, [
      { path: 'a/controller-observation/after.json', sha256: '1'.repeat(64), bytes: 10 },
    ]);
  }).toThrow('cites an unsealed controller observation copy');
});
