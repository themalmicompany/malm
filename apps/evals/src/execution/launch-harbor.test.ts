import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { launchHarbor } from './harbor/launch-harbor.ts';

vi.mock('../runtime-file.ts', () => ({
  evaluationRuntimeFile: () => process.env['MALM_TEST_RUNTIME_FILE'] ?? '',
}));

let root: string;
let previousHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'malm-launch-harbor-'));
  previousHome = process.env['MALM_HOME'];
  process.env['MALM_HOME'] = join(root, 'malm-home');
});

afterEach(async () => {
  delete process.env['MALM_TEST_RUNTIME_FILE'];
  if (previousHome === undefined) {
    delete process.env['MALM_HOME'];
  } else {
    process.env['MALM_HOME'] = previousHome;
  }
  await rm(root, { recursive: true, force: true });
});

test('a failed runtime job keeps its exit code and a redacted stderr tail', async () => {
  const python = join(root, 'malm-home', 'runtime', 'harbor-0.22.0', '.venv', 'bin', 'python');
  await mkdir(join(python, '..'), { recursive: true });
  await writeFile(
    python,
    '#!/bin/sh\nprintf \'KeyError: %s\\n\' "$MALM_FAKE_FAILURE" >&2\nexit 7\n',
    { mode: 0o755 },
  );
  await chmod(python, 0o755);
  process.env['MALM_TEST_RUNTIME_FILE'] = python;
  const workspace = join(root, 'workspace');
  const directory = join(workspace, 'execution');
  await mkdir(directory, { recursive: true });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  await expect(
    launchHarbor({
      directory,
      workspaceDirectory: workspace,
      environment: { MALM_FAKE_FAILURE: 'trial-secret-sentinel' },
      redactValues: ['trial-secret-sentinel'],
      handleRequest: () => Promise.resolve({}),
      cancelRequests: () => undefined,
    }),
  ).rejects.toThrow(
    'The runtime exited unsuccessfully (runtime job exited 7: KeyError: [redacted]).',
  );

  expect(stderr.mock.calls).toStrictEqual([['runtime job exited 7: KeyError: [redacted]\n']]);
});

test('a completed runtime job carries no failure detail', async () => {
  const python = join(root, 'malm-home', 'runtime', 'harbor-0.22.0', '.venv', 'bin', 'python');
  await mkdir(join(python, '..'), { recursive: true });
  await writeFile(python, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await chmod(python, 0o755);
  process.env['MALM_TEST_RUNTIME_FILE'] = python;
  const workspace = join(root, 'workspace');
  const directory = join(workspace, 'execution');
  await mkdir(directory, { recursive: true });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  await expect(
    launchHarbor({
      directory,
      workspaceDirectory: workspace,
      environment: {},
      handleRequest: () => Promise.resolve({}),
      cancelRequests: () => undefined,
    }),
  ).resolves.toBe('completed');

  expect(stderr.mock.calls).toStrictEqual([]);
});

test('known LiteLLM noise is dropped and the runtime sees the local cost map', async () => {
  const python = join(root, 'malm-home', 'runtime', 'harbor-0.22.0', '.venv', 'bin', 'python');
  await mkdir(join(python, '..'), { recursive: true });
  await writeFile(
    python,
    '#!/bin/sh\necho "LiteLLM:WARNING: get_model_cost_map.py:448 - LiteLLM: Failed to fetch remote model cost map: dns error" >&2\necho "cost map=$LITELLM_LOCAL_MODEL_COST_MAP" >&2\nexit 3\n',
    { mode: 0o755 },
  );
  await chmod(python, 0o755);
  process.env['MALM_TEST_RUNTIME_FILE'] = python;
  const workspace = join(root, 'workspace');
  const directory = join(workspace, 'execution');
  await mkdir(directory, { recursive: true });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  await expect(
    launchHarbor({
      directory,
      workspaceDirectory: workspace,
      environment: {},
      handleRequest: () => Promise.resolve({}),
      cancelRequests: () => undefined,
    }),
  ).rejects.toThrow('(runtime job exited 3: cost map=True).');

  expect(stderr.mock.calls).toStrictEqual([['runtime job exited 3: cost map=True\n']]);
});

test('a killed runtime job names the signal instead of "unknown"', async () => {
  const python = join(root, 'malm-home', 'runtime', 'harbor-0.22.0', '.venv', 'bin', 'python');
  await mkdir(join(python, '..'), { recursive: true });
  await writeFile(python, '#!/bin/sh\nkill -9 $$\n', { mode: 0o755 });
  await chmod(python, 0o755);
  process.env['MALM_TEST_RUNTIME_FILE'] = python;
  const workspace = join(root, 'workspace');
  const directory = join(workspace, 'execution');
  await mkdir(directory, { recursive: true });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  await expect(
    launchHarbor({
      directory,
      workspaceDirectory: workspace,
      environment: {},
      handleRequest: () => Promise.resolve({}),
      cancelRequests: () => undefined,
    }),
  ).rejects.toThrow('(runtime job exited SIGKILL).');
});
