import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createJudgeFixture } from '../review/review.fixture.ts';
import { readResults } from './read-results.ts';
import { prepareTraceArtifacts } from './artifacts/evaluation/prepare-trace-artifacts.ts';

test('prepareTraceArtifacts refuses traces when redaction metadata is malformed and no safe list is supplied', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-retained-traces-'));
  vi.stubEnv('MALM_HOME', join(root, 'home'));
  try {
    const fixture = await createJudgeFixture(join(root, 'home'));
    const results = await readResults(fixture.config.evaluation_id, {
      execution_id: fixture.runId,
    });
    expect(await prepareTraceArtifacts(results, '2026-10-30T00:00:00Z')).not.toHaveLength(0);
    await writeFile(join(fixture.directory, 'execution.json'), JSON.stringify({ broken: true }));
    const traces = await prepareTraceArtifacts(results, '2026-10-30T00:00:00Z');
    expect(traces).toStrictEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
