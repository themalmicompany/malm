import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import { preparedEvalCandidateSchema, preparationImageExportSchema } from '@malm/eval-contracts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';

const host = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: host.execFile,
  spawn: host.spawn,
}));

const {
  finishPreparationPod,
  podPreparationObservation,
  preparationPodContainersUnavailable,
  preparationPodRunner,
} = await import('./pod-mode.ts');
const { executePreparationDocker } = await import('./docker/runner.ts');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

test('the coordinator selects pod mode explicitly and refuses unknown values', () => {
  expect(preparationPodRunner({})).toBe('host');
  expect(preparationPodRunner({ MALM_PREPARATION_CONTAINER_RUNNER: 'host' })).toBe('host');
  expect(preparationPodRunner({ MALM_PREPARATION_CONTAINER_RUNNER: 'pod' })).toBe('pod');
  expect(() => preparationPodRunner({ MALM_PREPARATION_CONTAINER_RUNNER: 'docker' })).toThrow(
    'PREPARATION_POD_RUNNER_INVALID',
  );
});

test('a pod-mode Docker step refuses with its stable code and no socket', async () => {
  vi.stubEnv('MALM_PREPARATION_CONTAINER_RUNNER', 'pod');
  const error = preparationPodContainersUnavailable();
  expect(error).toMatchObject({ code: 'PREPARATION_POD_CONTAINERS_UNAVAILABLE' });
  expect(error.message).toContain('B2');
  expect(error.message).toContain('Docker socket');

  await expect(executePreparationDocker(['run', '--rm', 'image'])).rejects.toMatchObject({
    code: 'PREPARATION_POD_CONTAINERS_UNAVAILABLE',
  });
  expect(host.execFile).not.toHaveBeenCalled();
  expect(host.spawn).not.toHaveBeenCalled();
});

test('a pod-mode preparation finishes with a controller-readable fact as non-root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-preparation-pod-'));
  try {
    const preparation = {
      directory: join(root, 'supervisor', 'preparations', '1-request'),
      resources: {
        concurrency: 1,
        cpu_millis: 1000,
        memory_mib: 1792,
        disk_mib: 8192,
        pids: 256,
        timeout_seconds: 1800,
        model_calls: 0,
        model_tokens: 0,
      },
      owner: {
        org_id: randomUUID(),
        evaluation_id: randomUUID(),
        execution_id: randomUUID(),
        request_id: randomUUID(),
        owner_epoch: 1,
        config_sha256: 'a'.repeat(64),
        input_sha256: 'b'.repeat(64),
      },
    };
    const finished = await finishPreparationPod(preparation, {
      refusal_code: 'PREPARATION_POD_CONTAINERS_UNAVAILABLE',
      message: 'Pod mode cannot run containers yet.',
    });
    expect(finished).toStrictEqual({
      schema_version: 1,
      preparation_sha256: canonicalJson(toJsonValue(preparation)).hash,
      exit_code: null,
      refusal_code: 'PREPARATION_POD_CONTAINERS_UNAVAILABLE',
      message: 'Pod mode cannot run containers yet.',
    });
    const raw = await readFile(
      join(root, 'supervisor', 'preparations', '1-request.resources', 'finished.json'),
      'utf8',
    );
    expect(parseJson(raw)).toStrictEqual(finished);
    expect(raw).not.toContain('drained_sha256');
    expect(raw).not.toContain('stopped_sha256');
    expect(raw).not.toContain('deleted_by_uid');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const preparedImage = (root: string) => {
  const preparation = {
    directory: join(root, 'supervisor', 'preparations', '1-request'),
    resources: {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 1792,
      disk_mib: 8192,
      pids: 256,
      timeout_seconds: 1800,
      model_calls: 0,
      model_tokens: 0,
    },
    owner: {
      org_id: randomUUID(),
      evaluation_id: randomUUID(),
      execution_id: randomUUID(),
      request_id: randomUUID(),
      owner_epoch: 1,
      config_sha256: 'a'.repeat(64),
      input_sha256: 'b'.repeat(64),
    },
  };
  const candidate = preparedEvalCandidateSchema.parse({
    kind: 'mcp-http',
    name: 'inventory',
    url: 'https://example.invalid/mcp',
    identity: { name: 'inventory' },
    inspection: { kind: 'mcp', tools: [] },
    runtime: {
      kind: 'docker',
      image: 'saved-image',
      image_id: `sha256:${'a'.repeat(64)}`,
      platform: 'linux/arm64',
      agent_installations: ['codex'],
      working_directory: '/workspace',
    },
  });
  const exported = preparationImageExportSchema.parse({
    protocol: 'preparation_image_export_v1',
    owner: preparation.owner,
    candidate_sha256: canonicalJson(toJsonValue(candidate)).hash,
    archive: join(preparation.directory, '.oci-exports', 'image.tar'),
    archive_sha256: 'd'.repeat(64),
    archive_bytes: 1024,
    digest: `sha256:${'e'.repeat(64)}`,
    image_id: `sha256:${'f'.repeat(64)}`,
    platform: 'linux/arm64',
  });
  const report = {
    schema_version: 1 as const,
    preparation_sha256: canonicalJson(toJsonValue(preparation)).hash,
    exit_code: 0,
  };
  return { preparation, candidate, exported, report };
};

test('a pod-mode prepared image reports the tagged pod receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-preparation-pod-'));
  try {
    const { preparation, candidate, exported, report } = preparedImage(root);
    expect(podPreparationObservation(preparation, report, candidate, exported)).toStrictEqual({
      outcome: 'prepared',
      preparation: {
        candidate,
        image_export: exported,
        stopped: { ...report, kind: 'pod' },
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a pod report with a refusal is failed even when an export exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-preparation-pod-'));
  try {
    const { preparation, candidate, exported, report } = preparedImage(root);
    const refused = {
      ...report,
      exit_code: null,
      refusal_code: 'PREPARATION_POD_CONTAINERS_UNAVAILABLE',
    };
    expect(podPreparationObservation(preparation, refused, candidate, exported)).toStrictEqual({
      outcome: 'failed',
      pod: refused,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a late failure message is failed even when an export exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-preparation-pod-'));
  try {
    const { preparation, candidate, exported, report } = preparedImage(root);
    const failed = { ...report, exit_code: null, message: 'A late step failed.' };
    expect(podPreparationObservation(preparation, failed, candidate, exported)).toStrictEqual({
      outcome: 'failed',
      pod: failed,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a non-zero pod exit is failed even when an export exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-preparation-pod-'));
  try {
    const { preparation, candidate, exported, report } = preparedImage(root);
    const failed = { ...report, exit_code: 1 };
    expect(podPreparationObservation(preparation, failed, candidate, exported)).toStrictEqual({
      outcome: 'failed',
      pod: failed,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a pod receipt whose preparation hash differs is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-preparation-pod-'));
  try {
    const { preparation, candidate, exported, report } = preparedImage(root);
    expect(() =>
      podPreparationObservation(
        preparation,
        { ...report, preparation_sha256: '0'.repeat(64) },
        candidate,
        exported,
      ),
    ).toThrow('Preparation receipt differs from its request.');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
