import { beforeEach, expect, test, vi, type Mock } from 'vitest';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../../../database/connection.ts';
import { controllerConfig } from '../../executions/controller/config.fixture.ts';
import { analysisRuntimeUnavailableMessage } from '../selection.ts';
import { resolveAnalysisRuntime } from './runtime.ts';

const host = vi.hoisted(
  (): {
    pinnedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
    finishAnalysis: Mock<(...args: unknown[]) => Promise<void>>;
    observed: {
      reviewer: { placement_requested?: boolean; release_proof?: object | null } | null;
      cancel_requested_at: Date | null;
    };
  } => ({
    pinnedControllerRuntime: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    finishAnalysis: vi.fn<(...args: unknown[]) => Promise<void>>(),
    observed: { reviewer: null, cancel_requested_at: null },
  }),
);

vi.mock('../../executions/controller/release.ts', () => ({
  pinnedControllerRuntime: host.pinnedControllerRuntime,
}));
vi.mock('../controller.ts', () => ({
  analysisControllerScope: () => ({ scope: 'analysis' }),
  withAnalysisController: (_pool: unknown, _scope: unknown, work: (...a: unknown[]) => unknown) =>
    work(null, host.observed),
  finishAnalysis: host.finishAnalysis,
}));

const analysisEntries = {
  'dist/controller-analysis.js': 1,
  'dist/controller-analysis-prepare.js': 1,
};
const sha = 'a'.repeat(64);
const scope = {
  org_id: randomUUID(),
  evaluation_id: randomUUID(),
  execution_id: randomUUID(),
  request_id: randomUUID(),
  controller_id: randomUUID(),
  action_revision: 1,
};
const pool = openDatabase('postgresql://malm_controller:fixture-db-password@127.0.0.1/malm');
const run = () =>
  resolveAnalysisRuntime({ config: controllerConfig(), pool, scope, artifactSha256: sha });

beforeEach(() => {
  vi.resetAllMocks();
  host.observed = { reviewer: null, cancel_requested_at: null };
});

test('returns the runtime that executions would pin', async () => {
  const pinned = { runtime: controllerConfig(), manifest: { files: analysisEntries } };
  host.pinnedControllerRuntime.mockResolvedValue(pinned);
  await expect(run()).resolves.toBe(pinned.runtime);
  expect(host.pinnedControllerRuntime).toHaveBeenCalledWith(expect.anything(), sha);
  expect(host.finishAnalysis).not.toHaveBeenCalled();
});

test('a runtime that cannot be resolved ends the analysis as an error instead of retrying', async () => {
  host.pinnedControllerRuntime.mockRejectedValue(new Error('ENOENT'));
  await expect(run()).rejects.toThrow('ENOENT');
  expect(host.finishAnalysis).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
    status: 'error',
    released: true,
    message: analysisRuntimeUnavailableMessage,
  });
});

test('cancel during a failing runtime resolution settles as cancelled', async () => {
  host.observed.cancel_requested_at = new Date();
  host.pinnedControllerRuntime.mockRejectedValue(new Error('ENOENT'));
  await expect(run()).rejects.toThrow('ENOENT');
  expect(host.finishAnalysis).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
    status: 'cancelled',
    released: true,
    message: 'Analysis cancelled before model launch.',
  });
});

test('a runtime without the analysis entries ends the analysis', async () => {
  host.pinnedControllerRuntime.mockResolvedValue({
    runtime: controllerConfig(),
    manifest: { files: {} },
  });
  await expect(run()).rejects.toThrow('original sealed');
  expect(host.finishAnalysis).toHaveBeenCalledTimes(1);
});

test('a held reviewer is not released without its runtime', async () => {
  host.observed.reviewer = { placement_requested: true, release_proof: null };
  host.pinnedControllerRuntime.mockRejectedValue(new Error('ENOENT'));
  await expect(run()).rejects.toThrow('ENOENT');
  expect(host.finishAnalysis).not.toHaveBeenCalled();
});

test('a reviewer already released does not block settling', async () => {
  host.observed.reviewer = { placement_requested: true, release_proof: {} };
  host.pinnedControllerRuntime.mockRejectedValue(new Error('ENOENT'));
  await expect(run()).rejects.toThrow('ENOENT');
  expect(host.finishAnalysis).toHaveBeenCalledTimes(1);
});
