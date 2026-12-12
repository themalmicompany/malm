import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { controllerSavedReviewerSchema, kubernetesReviewerResources } from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import type * as controlModule from '../control.ts';
import type { ReviewerAllocation, ReviewerOwner } from './owner.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../sandbox/kubernetes.ts';

const control = vi.hoisted(
  (): { kubernetesControl: Mock<(...args: unknown[]) => Promise<unknown>> } => ({
    kubernetesControl: vi.fn(),
  }),
);
vi.mock('../control.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof controlModule>()),
  kubernetesControl: control.kubernetesControl,
}));
const state = vi.hoisted(() => ({
  optionalControllerFact: vi.fn(() => Promise.resolve(null)),
  saveControllerFact: vi.fn(() => Promise.resolve()),
}));
vi.mock('../state.ts', () => state);

const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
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
/** The controller's installed release, newer than the action's pinned runtime. */
const installed = {
  ...config,
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/installed-evals',
};

const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  evaluation_id: '50000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  action_revision: 1,
};
const trial = 'scenario-0-coding-agent-0-repeat-5';
const context = randomUUID();
const image = 'fixture@sha256:' + 'f'.repeat(64);
const operationIntent = randomUUID();
const reviewerFor = (overrides: { launch_requested?: boolean; identity?: unknown } = {}) =>
  controllerSavedReviewerSchema.parse({
    protocol: 'controller_saved_reviewer_v1',
    operation: {
      protocol: 'controller_kubernetes_v1',
      operation: 'place',
      directory: '/var/lib/malm-controller/reviewers/fixture/control',
      context_id: context,
      scope: {
        org_id: scope.org_id,
        execution_id: scope.execution_id,
        request_id: scope.request_id,
        controller_id: scope.controller_id,
        controller_epoch: scope.action_revision,
        trial_id: trial,
        attempt: 1,
      },
      intent_id: operationIntent,
      environment: {
        kubeconfig: '/private/kubeconfig',
        namespace: 'malm-rehearsal',
        purpose: 'reviewer',
        controller_managed: true,
        image,
        disk_mib: 1024,
        resources: kubernetesReviewerResources,
        allow_fixture: true,
      },
    },
    intent: kubernetesIntentRecord({
      protocol: 'kubernetes_attempt_v1',
      intent_id: randomUUID(),
      pod_name: 'trial-' + context.replaceAll('-', ''),
      namespace: 'malm-rehearsal',
      image,
      artifact_sha256: 'f'.repeat(64),
      pod_spec_sha256: 'e'.repeat(64),
      created_at: new Date().toISOString(),
    }),
    identity: overrides.identity ?? null,
    placement_requested: true,
    launch_requested: overrides.launch_requested ?? false,
    stop_proof: null,
    release_proof: null,
  });
const pod = {
  namespace: 'malm-rehearsal',
  name: 'trial-' + context.replaceAll('-', ''),
  uid: 'pod',
  disk_uid: 'disk',
  volume_uid: 'volume',
  volume_name: 'pvc',
  node_name: 'malm-k3s-a',
  node_uid: 'node',
};
const identity = kubernetesSandboxRecord(pod, operationIntent);
const ownerFor = () => ({
  pin: vi.fn<ReviewerOwner['pin']>(),
  requestPlacement: vi.fn<ReviewerOwner['requestPlacement']>(),
  recordSandbox: vi.fn<ReviewerOwner['recordSandbox']>(),
  stop: vi.fn<ReviewerOwner['stop']>(),
  release: vi.fn<ReviewerOwner['release']>(),
  uncertain: vi.fn<ReviewerOwner['uncertain']>(),
  read: vi.fn<ReviewerOwner['read']>(),
});
const allocation: ReviewerAllocation = {
  trial_id: trial,
  attempt: 1,
  context_id: context,
  state: 'queued',
  reviewer: null,
};

const now = Date.parse('2026-01-01T00:00:00.000Z');
const placementWindow = 180_000;
const settledStart = now - placementWindow;
/** Import a fresh process whose start time is the fake clock, so age is controllable. */
const load = async (startedAt = now) => {
  vi.setSystemTime(startedAt);
  vi.resetModules();
  return import('./runtime.ts');
};
type Runtime = Awaited<ReturnType<typeof load>>;
const recover = (
  runtime: Runtime,
  reviewer: ReturnType<typeof reviewerFor>,
  owner: ReturnType<typeof ownerFor>,
) => runtime.recoverUnstartedReviewer({ config, owner, scope }, { trial, reviewer }, installed);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  control.kubernetesControl.mockReset();
});

test('a never-placed reviewer is released once its absence is proven', async () => {
  const runtime = await load(settledStart);
  vi.setSystemTime(now);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent' });
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent', workspace_absent: true });
  const owner = ownerFor();
  const reviewer = reviewerFor();
  await recover(runtime, reviewer, owner);
  // Observing keeps the action's pinned `config`; only the read-only absence probe uses `installed`.
  expect(control.kubernetesControl.mock.calls).toStrictEqual([
    [config, { ...reviewer.operation, operation: 'observe' }],
    [installed, { ...reviewer.operation, operation: 'confirm-absent', identity: undefined }],
  ]);
  expect(owner.release.mock.calls).toStrictEqual([
    [
      scope,
      trial,
      {
        proof: kubernetesProofRecord({
          placement: 'absent',
          identity: null,
          workspace_absent: true,
          observed_at: new Date(now).toISOString(),
        }),
        absent: true,
      },
    ],
  ]);
  expect(owner.recordSandbox.mock.calls).toStrictEqual([]);
  expect(log.mock.calls).toStrictEqual([
    [
      JSON.stringify({
        event: 'controller_reviewer_not_placed',
        code: 'CONTROLLER_REVIEWER_NOT_PLACED',
        execution_id: scope.execution_id,
        trial_id: trial,
        controller_id: scope.controller_id,
      }),
    ],
  ]);
});

test('a reviewer with no recorded identity settles with a null-identity proof', async () => {
  // B's production shape: requested, never launched, no stop or release proof, identity null.
  const runtime = await load(settledStart);
  vi.setSystemTime(now);
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent' });
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent', workspace_absent: true });
  const owner = ownerFor();
  const reviewer = reviewerFor({ identity: null });
  expect(reviewer).toMatchObject({
    identity: null,
    placement_requested: true,
    launch_requested: false,
    stop_proof: null,
    release_proof: null,
  });
  await recover(runtime, reviewer, owner);
  expect(control.kubernetesControl.mock.calls).toStrictEqual([
    [config, { ...reviewer.operation, operation: 'observe' }],
    [installed, { ...reviewer.operation, operation: 'confirm-absent', identity: undefined }],
  ]);
  expect(owner.release.mock.calls).toStrictEqual([
    [
      scope,
      trial,
      {
        proof: kubernetesProofRecord({
          placement: 'absent',
          identity: null,
          workspace_absent: true,
          observed_at: new Date(now).toISOString(),
        }),
        absent: true,
      },
    ],
  ]);
});

test('a failed absence confirmation keeps the refusal and releases nothing', async () => {
  const runtime = await load(settledStart);
  vi.setSystemTime(now);
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent' });
  control.kubernetesControl.mockRejectedValueOnce(new Error('Reviewer resources remain.'));
  const owner = ownerFor();
  await expect(recover(runtime, reviewerFor(), owner)).rejects.toThrow(
    /Reviewer resources remain./u,
  );
  expect(owner.release.mock.calls).toStrictEqual([]);
});

test('an unexpected absence confirmation keeps the refusal', async () => {
  const runtime = await load(settledStart);
  vi.setSystemTime(now);
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent' });
  control.kubernetesControl.mockResolvedValueOnce({ state: 'pending', workspace_absent: true });
  const owner = ownerFor();
  await expect(recover(runtime, reviewerFor(), owner)).rejects.toThrow();
  expect(owner.release.mock.calls).toStrictEqual([]);
});

test('a failed placement keeps the refusal while its window is open', async () => {
  const runtime = await load(now);
  control.kubernetesControl
    .mockRejectedValueOnce(new Error('place child timed out'))
    .mockRejectedValueOnce(new Error('observe child timed out'));
  const owner = ownerFor();
  await expect(
    runtime.placeControllerReviewer(
      { config, owner, scope },
      { trial: allocation, reviewer: reviewerFor() },
      new AbortController().signal,
    ),
  ).rejects.toThrow(/observe child timed out/u);
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent' });
  await expect(recover(runtime, reviewerFor(), owner)).rejects.toThrow(
    /Uncertain reviewer creation/u,
  );
  expect(control.kubernetesControl.mock.calls.at(-1)?.[1]).toMatchObject({
    operation: 'observe',
  });
  expect(owner.release.mock.calls).toStrictEqual([]);
});

test('absence settles after the placement window closes', async () => {
  const runtime = await load(now);
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent' });
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent', workspace_absent: true });
  const owner = ownerFor();
  vi.setSystemTime(now + placementWindow);
  await recover(runtime, reviewerFor(), owner);
  expect(owner.release.mock.calls).toStrictEqual([
    [
      scope,
      trial,
      {
        proof: kubernetesProofRecord({
          placement: 'absent',
          identity: null,
          workspace_absent: true,
          observed_at: new Date(now + placementWindow).toISOString(),
        }),
        absent: true,
      },
    ],
  ]);
});

test('a fresh process refuses absence before its placement window closes', async () => {
  const runtime = await load(now);
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent' });
  const owner = ownerFor();
  const reviewer = reviewerFor();
  vi.setSystemTime(now + placementWindow - 1);
  await expect(recover(runtime, reviewer, owner)).rejects.toThrow(/Uncertain reviewer creation/u);
  expect(control.kubernetesControl.mock.calls).toStrictEqual([
    [config, { ...reviewer.operation, operation: 'observe' }],
  ]);
  expect(owner.release.mock.calls).toStrictEqual([]);
});

test('a scheduled reviewer is never settled by absence', async () => {
  const runtime = await load(settledStart);
  vi.setSystemTime(now);
  control.kubernetesControl.mockResolvedValueOnce({ state: 'absent' });
  const owner = ownerFor();
  const reviewer = reviewerFor({ identity });
  await expect(recover(runtime, reviewer, owner)).rejects.toThrow(/Uncertain reviewer creation/u);
  expect(control.kubernetesControl.mock.calls).toStrictEqual([
    [config, { ...reviewer.operation, operation: 'observe' }],
  ]);
  expect(owner.release.mock.calls).toStrictEqual([]);
});

test('an observed reviewer is discarded and released by its recorded identity', async () => {
  const runtime = await load(settledStart);
  vi.setSystemTime(now);
  control.kubernetesControl.mockResolvedValueOnce({
    state: 'pending',
    identity: pod,
    phase: 'Pending',
    image_ids: [],
  });
  control.kubernetesControl.mockResolvedValueOnce({ workspace_absent: true });
  const owner = ownerFor();
  await recover(runtime, reviewerFor(), owner);
  expect(owner.recordSandbox.mock.calls).toStrictEqual([[scope, trial, identity]]);
  expect(owner.release.mock.calls).toStrictEqual([
    [
      scope,
      trial,
      {
        proof: kubernetesProofRecord({
          identity: pod,
          workspace_absent: true,
          observed_at: new Date(now).toISOString(),
        }),
        acknowledgementSha256: null,
      },
    ],
  ]);
});

test('a launched reviewer still stops as uncertain instead of settling', async () => {
  const runtime = await load(settledStart);
  vi.setSystemTime(now);
  control.kubernetesControl.mockResolvedValueOnce({
    identity: pod,
    node_runtime_absent: true,
    observed_at: new Date().toISOString(),
  });
  const owner = ownerFor();
  await expect(
    recover(runtime, reviewerFor({ launch_requested: true, identity }), owner),
  ).rejects.toMatchObject({ status: 409, code: 'REVIEW_RECOVERY_REQUIRED' });
  expect(owner.release.mock.calls).toStrictEqual([]);
  expect(owner.uncertain.mock.calls).toHaveLength(1);
});

test('the reviewer path forms the same registry reference the preparation worker uses', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-reviewer-registry-'));
  try {
    const artifact = join(directory, 'dist/eval-runtime/preparation/runtime');
    await mkdir(artifact, { recursive: true });
    const imageId = `sha256:${'9'.repeat(64)}`;
    await writeFile(
      join(artifact, 'runtime-images.json'),
      JSON.stringify({
        schema_version: 1,
        platform: 'linux/amd64',
        recipe_sha256: '8'.repeat(64),
        images: [
          {
            kind: 'judge',
            installations: ['opencode@1.19.4'],
            reference: `malm-judge:${'9'.repeat(64)}`,
            image_id: imageId,
            unpacked_bytes: 1024,
            image_bytes: 1024,
            archive: {
              key: `runtime-images/objects/${'7'.repeat(64)}.tar.gz`,
              sha256: '7'.repeat(64),
              bytes: 1024,
            },
          },
        ],
      }),
    );
    const registryConfig = executionControllerConfigSchema.parse({
      ...config,
      CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
      CONTROLLER_RUNTIME_DIRECTORY: directory,
      CONTROLLER_REGISTRY_ENDPOINT: 'https://registry.example:5000',
      CONTROLLER_REGISTRY_CA_FILE: '/private/ca.pem',
      CONTROLLER_REGISTRY_CERT_FILE: '/private/cert.pem',
      CONTROLLER_REGISTRY_KEY_FILE: '/private/key.pem',
    });
    control.kubernetesControl.mockResolvedValueOnce({
      pod: {},
      disk_mib: 1024,
      egress: [],
      allow_fixture: false,
      model_gateway: undefined,
    });
    const { planControllerReviewer } = await import('./plan.ts');
    const owner = ownerFor();
    await planControllerReviewer({ config: registryConfig, owner, scope }, allocation, {
      directory: join(directory, 'reviewer'),
      network: { model_gateway: undefined, model_ca: undefined },
      agent: 'opencode',
    });
    const reference = `registry.example:5000/malm/runtime/${'9'.repeat(64)}@${imageId}`;
    expect(control.kubernetesControl.mock.calls[0]?.[1]).toMatchObject({
      environment: { image: reference },
    });
    expect(owner.pin.mock.calls[0]?.[2]).toMatchObject({
      operation: { environment: { image: reference } },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
