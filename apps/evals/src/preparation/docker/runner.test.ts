import { afterEach, expect, test, vi } from 'vitest';
import type { preparationContextSchema } from './context.schema.ts';
import type * as Context from './context.ts';
import type * as Journal from './containers/journal.ts';
import type { z } from 'zod';
import { executePreparationDocker } from './runner.ts';
import { preparationPodRunnerEnvironment } from '../pod-mode.ts';

const id = '11111111-1111-4111-8111-111111111111';
const image = `sha256:${'c'.repeat(64)}`;

const mocks = vi.hoisted(() => ({
  current: vi.fn(),
  run: vi.fn(() => Promise.resolve({ stdout: Buffer.from('host'), stderr: Buffer.alloc(0) })),
  pod: vi.fn(() => Promise.resolve({ stdout: Buffer.from('pod'), stderr: Buffer.alloc(0) })),
  build: vi.fn(() => Promise.resolve({ stdout: Buffer.from('build'), stderr: Buffer.alloc(0) })),
}));

vi.mock('./context.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Context>()),
  currentPreparationDocker: mocks.current,
}));
vi.mock('./containers/journal.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Journal>()),
  unfenced: vi.fn(() => Promise.resolve()),
}));
vi.mock('./containers/run.ts', () => ({ runOwnedPreparationContainer: mocks.run }));
vi.mock('./build/builder.ts', () => ({ runOwnedPreparationBuild: mocks.build }));
vi.mock('./pods/run.ts', () => ({ runOwnedPreparationPod: mocks.pod }));

const context = (runner: 'host' | 'pod') =>
  ({
    preparation: {
      directory: `/var/lib/malm/work/${id}`,
      owner: {
        org_id: id,
        evaluation_id: id,
        execution_id: id,
        request_id: id,
        owner_epoch: 1,
        config_sha256: 'a'.repeat(64),
        input_sha256: 'b'.repeat(64),
      },
      resources: {
        concurrency: 1,
        cpu_millis: 1000,
        memory_mib: 3072,
        disk_mib: 8192,
        pids: 160,
        timeout_seconds: 1200,
        model_calls: 0,
        model_tokens: 0,
      },
    },
    runner,
    signal: new AbortController().signal,
    state: 'open',
    pending: new Set<Promise<void>>(),
    queue: Promise.resolve(),
  }) satisfies z.infer<typeof preparationContextSchema>;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

test('the existing host container path is used by default', async () => {
  mocks.current.mockReturnValue(context('host'));
  const result = await executePreparationDocker(['run', '--rm', image, 'true']);
  expect(mocks.run).toHaveBeenCalledOnce();
  expect(mocks.pod).not.toHaveBeenCalled();
  expect(result.stdout).toBe('host');
});

test('pod mode routes run to the pod backend and refuses build', async () => {
  vi.stubEnv(preparationPodRunnerEnvironment, 'pod');
  mocks.current.mockReturnValue(context('pod'));
  const result = await executePreparationDocker(['run', '--rm', image, 'true']);
  expect(mocks.pod).toHaveBeenCalledOnce();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(result.stdout).toBe('pod');
  await expect(
    executePreparationDocker(['build', '--tag', 'malm/test', '.']),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_CONTAINERS_UNAVAILABLE' });
  expect(mocks.build).not.toHaveBeenCalled();
});

test('pod mode refuses image queries without claiming an image exists', async () => {
  vi.stubEnv(preparationPodRunnerEnvironment, 'pod');
  mocks.current.mockReturnValue(context('pod'));
  await expect(
    executePreparationDocker(['image', 'inspect', '--format', '{{.Id}}', image]),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_IMAGE_UNVERIFIED' });
  expect(mocks.pod).not.toHaveBeenCalled();
});
