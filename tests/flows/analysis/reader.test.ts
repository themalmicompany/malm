import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { evaluationReleaseManifestSchema } from '../../../packages/eval-contracts/src/platform/runtime/release.schema.ts';
import {
  analysisReaderInstalled,
  analysisReaderUnsupportedMessage,
  readyAnalysisBlocked,
} from '../../../apps/api/src/evals/analysis/controller.ts';
import { analysisFixture } from './analysis.fixture.ts';

const manifest = (analysis_sources?: ('finalized' | 'ready')[]) =>
  evaluationReleaseManifestSchema.parse({
    node: '22.23.5',
    ...(analysis_sources ? { analysis_sources } : {}),
    files: {},
  });

test('a verified manifest names the analysis readers it installed and historical manifests stay finalized-only', () => {
  const historical = manifest();
  expect(historical).toStrictEqual({ node: '22.23.5', files: {} });
  expect(analysisReaderInstalled(historical, 'finalized')).toBe(true);
  expect(analysisReaderInstalled(historical, 'ready')).toBe(false);
  expect(analysisReaderInstalled(manifest(['finalized', 'ready']), 'ready')).toBe(true);
  expect(analysisReaderInstalled(manifest(['finalized']), 'ready')).toBe(false);
  expect(analysisReaderUnsupportedMessage).toBe(
    'ANALYSIS_READER_UNSUPPORTED: install the release with ready-source readers and retry.',
  );
});

test('parent cancellation blocks a ready job only before its model launch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-reader-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    expect(readyAnalysisBlocked(fixture.readySource, false, true)).toBe(true);
    expect(readyAnalysisBlocked(fixture.readySource, true, true)).toBe(false);
    expect(readyAnalysisBlocked(fixture.readySource, false, false)).toBe(false);
    expect(readyAnalysisBlocked(fixture.source, false, true)).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
