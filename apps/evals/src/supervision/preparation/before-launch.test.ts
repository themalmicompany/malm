import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { PreparationOptions } from '../../preparation/prepare.schema.ts';
import { closePreparationSlice } from '../../preparation/docker/resources.ts';
import { taskUnitAbsent } from '../process/scope.ts';
import { closeBeforePreparationLaunch } from './before-launch.ts';

vi.mock('../../preparation/docker/resources.ts', () => ({ closePreparationSlice: vi.fn() }));
vi.mock(import('../process/scope.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  taskUnitAbsent: vi.fn(),
}));

let root: string;
let options: PreparationOptions;
let inner: string;
const id = '9401332d-fdd7-4fac-ac12-dea5790c67ee';
const stopped = {
  schema_version: 1,
  active_sha256: 'a'.repeat(64),
  unit: 'malmprep9401332dfdd74facac12dea5790c67eee1.slice',
  boot_id: '9401332d-fdd7-4fac-ac12-dea5790c67ee',
  active_enter_usec: '1',
  cgroup_inode: '2',
  empty_before_stop: true,
  observed_at: '2026-11-19T00:00:00.000Z',
  unit_stopped: true,
} as const;

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(await realpath(tmpdir()), 'malm-preparation-'));
  options = {
    directory: join(root, 'work'),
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
      disk_mib: 16384,
      pids: 256,
      timeout_seconds: 120,
      model_calls: 16,
      model_tokens: 524288,
    },
  };
  inner = join(root, 'work.resources', 'launch', 'launch');
  await mkdir(inner, { recursive: true, mode: 0o700 });
  vi.mocked(taskUnitAbsent).mockResolvedValue(undefined);
  vi.mocked(closePreparationSlice).mockResolvedValue({ value: stopped, sha256: 'b'.repeat(64) });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test('closes the empty slice left by the missing preparation executable', async () => {
  expect(await closeBeforePreparationLaunch(options)).toStrictEqual(stopped);
  expect(taskUnitAbsent).toHaveBeenCalledOnce();
  expect(closePreparationSlice).toHaveBeenCalledExactlyOnceWith(options);
});

test('holds the slice when the original inner launch left evidence', async () => {
  await writeFile(join(inner, 'intent.json'), '{}');
  await expect(closeBeforePreparationLaunch(options)).rejects.toThrow('inner launch has evidence');
  expect(closePreparationSlice).not.toHaveBeenCalled();
});

test('holds the slice when systemd cannot prove the child unit is absent', async () => {
  vi.mocked(taskUnitAbsent).mockRejectedValue(new Error('Preparation child exists'));
  await expect(closeBeforePreparationLaunch(options)).rejects.toThrow('Preparation child exists');
  expect(closePreparationSlice).not.toHaveBeenCalled();
});
