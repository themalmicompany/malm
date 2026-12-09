import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionCheckpointSchema,
  controllerResultPageSchema,
} from '@malm/eval-contracts';
import { expect, test, vi } from 'vitest';
import type * as Client from '../../../apps/cli/src/api-client/client.ts';
import type * as Transfer from '../../../apps/cli/src/api-client/evals/results/transfer.ts';
import { downloadEvidence } from '../../../apps/cli/src/api-client/evals/results/results.ts';
import { analysisFixture } from './analysis.fixture.ts';

const boundary = vi.hoisted(() => ({ context: vi.fn(), request: vi.fn(), artifact: vi.fn() }));
vi.mock('../../../apps/cli/src/api-client/evals/results/context.ts', () => ({
  loadEvidence: boundary.context,
  unchanged: vi.fn(),
}));
vi.mock('../../../apps/cli/src/api-client/client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  requestApiJson: boundary.request,
}));
vi.mock('../../../apps/cli/src/api-client/evals/results/transfer.ts', async (original) => ({
  ...(await original<typeof Transfer>()),
  writeArtifact: boundary.artifact,
}));

test('downloads a run whose started trial lost its evidence (#207)', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'malm-lost-'));
  try {
    const fixture = await analysisFixture(directory);
    const [trial] = fixture.input.trials;
    expect.assert(trial);
    // The capture failed, so the trial is listed failed and started, with no checkpoint.
    const lost = {
      ...trial.entry,
      status: 'failed',
      task_may_have_started: true,
      checkpoint: null,
    };
    const page = controllerResultPageSchema.parse({
      ...JSON.parse(fixture.page.bytes.toString()),
      entries: [lost],
    });
    const pageBytes = canonicalJson(toJsonValue(page));
    const original = fixture.source.manifest;
    const manifest = controllerExecutionCheckpointSchema.parse({
      ...original,
      status: 'failed',
      progress: { ...original.progress, total: 1, completed: 0, failed: 1 },
      result_pages: {
        ...original.result_pages,
        sha256: pageBytes.hash,
        bytes: pageBytes.bytes.length,
      },
    });
    const hash = canonicalJson(toJsonValue(manifest)).hash;
    boundary.context.mockResolvedValue({
      account: {},
      execution: { org_id: fixture.org, config_snapshot: fixture.input.config },
      root: '/execution',
      manifest,
      hash,
    });
    boundary.request.mockImplementation((_origin, _key, path: string) =>
      Promise.resolve(
        path.includes('/report') ? { file: null } : { checkpoint_sha256: hash, page },
      ),
    );
    boundary.artifact.mockResolvedValue(undefined);
    const output = join(directory, 'download');

    await downloadEvidence(
      { profile: 'fixture', allowLoopbackHttp: false },
      { evaluation: fixture.evaluation, execution: fixture.execution, output },
    );

    // Only the run's own summary is fetched; the lost trial has no evidence to request.
    expect(boundary.artifact.mock.calls.map((call: unknown[]) => call[1])).toStrictEqual([
      '/execution/artifacts/0',
    ]);
    const receipt: unknown = JSON.parse(
      await readFile(join(output, '.malm-download.json'), 'utf8'),
    );
    expect(receipt).toMatchObject({ complete: true, checkpoint_sha256: hash });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
