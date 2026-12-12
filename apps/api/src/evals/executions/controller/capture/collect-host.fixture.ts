/** Shared helpers for the controller capture collection tests. Import before collect.ts. */
import { host } from './collect-mocks.fixture.ts';
import { lstat, mkdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { afterAll, beforeEach, expect, vi } from 'vitest';
import { openDatabase } from '../../../../database/connection.ts';
import { errorCode } from '@malm/os-compat';
import { runtimeHost } from '../runtime-host.fixture.ts';
import { saveControllerFact } from '../state.ts';
import { collectControllerCapture } from './collect.ts';
import { attemptPath, config, modelSecret, outcomeFor, scope, work } from './collect.fixture.ts';

export const pool = Object.assign(
  openDatabase('postgresql://malm_controller:fixture-db-password@127.0.0.1:1/malm'),
  { execute: () => Promise.resolve({ rows: [] }) },
);

export const saveFact = async (path: string, value: object) => {
  // The attempt root is created 0:2000 0750 by the controller, so children can
  // traverse to a directory handed to them.
  await mkdir(dirname(path), { recursive: true, mode: 0o750 });
  await saveControllerFact(path, value);
};
export const collectedAbsent = async () => {
  const error: unknown = await lstat(attemptPath('capture-collected.json')).catch(
    (reason: unknown) => reason,
  );
  expect(errorCode(error)).toStrictEqual('ENOENT');
};
export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
export const refusal = async (promise: Promise<unknown>, message: string) => {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(messageOf(error)).toStrictEqual(message);
};

export const hydrate = () => {
  host.readWork.mockResolvedValue(work);
  host.readOutcome.mockResolvedValue(outcomeFor('completed'));
  host.readSecrets.mockResolvedValue({ grant: modelSecret, durable: [] });
  host.runChild.mockRejectedValue(new Error('Unexpected capture child.'));
  host.download.mockRejectedValue(new Error('Unexpected compute download.'));
};
/** Register the shared host reset and pool teardown in the calling test file. */
export const useCollectHarness = () => {
  beforeEach(() => {
    vi.resetAllMocks();
    const state = runtimeHost();
    state.reset();
    state.onCreate = (path) => {
      host.writes.push(basename(path.replace(/\.json\..*\.pending$/u, '.json')));
    };
    host.writes = [];
    hydrate();
  });

  afterAll(async () => {
    await pool.$client.end();
  });
};

export const run = (
  signal: AbortSignal = new AbortController().signal,
): ReturnType<typeof collectControllerCapture> => {
  host.writes = [];
  return collectControllerCapture(config, { pool, scope }, signal);
};
