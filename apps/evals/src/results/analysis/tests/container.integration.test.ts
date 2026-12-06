import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { parseJson } from '@malm/contracts';
import { savedAnalysisSchema } from '@malm/eval-contracts';
import { createJudgeFixture } from '../../../review/review.fixture.ts';
import { readResults } from '../../read-results.ts';
import { toEvaluationResultsArtifact } from '../../artifacts/evaluation/evaluation-results.ts';
import { prepareTraceArtifacts } from '../../artifacts/evaluation/prepare-trace-artifacts.ts';
import { prepareBundleAnalysis } from '../bundles/prepare.ts';
import { analyzeBundleEvidence } from '../bundles/analyze.ts';

const execute = promisify(execFile);
const base = process.env['MALM_ANALYSIS_TEST_BASE_IMAGE'];

test.skipIf(!base)(
  'real reviewer containers accept the analyst schema and preserve read-only evidence',
  async () => {
    expect.assert(base);
    const root = await mkdtemp(join(tmpdir(), 'malm-analysis-container-'));
    const image = `malm-analysis-fixture:${randomUUID()}`;
    vi.stubEnv('MALM_HOME', join(root, 'home'));
    try {
      await mkdir(join(root, 'fake/rewardkit'), { recursive: true });
      await writeFile(join(root, 'fake/rewardkit/__init__.py'), '');
      await writeFile(
        join(root, 'fake/rewardkit/models.py'),
        [
          'class AgentJudge:',
          '    timeout = None',
          '',
          '    def __init__(self, **kwargs):',
          '        self.__dict__.update(kwargs)',
          '',
        ].join('\n'),
      );
      await copyFile(
        new URL('./analyst-fixture.py', import.meta.url),
        join(root, 'fake/rewardkit/agents.py'),
      );
      await copyFile(
        new URL('../../../execution/review/review-adapter.py', import.meta.url),
        join(root, 'adapter.py'),
      );
      await copyFile(
        new URL('../../../execution/review/runtime/model-proxy.py', import.meta.url),
        join(root, 'proxy.py'),
      );
      await writeFile(
        join(root, 'Dockerfile'),
        `FROM ${base}
COPY fake /fixture
COPY adapter.py /opt/malm/review-adapter.py
COPY proxy.py /opt/malm/model-proxy.py
ENV PYTHONPATH=/fixture
ENTRYPOINT []
`,
      );
      await execute('docker', ['build', '--network=none', '-t', image, root], { timeout: 120000 });
      const fixture = await createJudgeFixture(join(root, 'home'));
      const results = await readResults(fixture.config.evaluation_id, {
        execution_id: fixture.runId,
      });
      const traces = await prepareTraceArtifacts(
        results,
        '2026-10-30T00:00:00.000Z',
        undefined,
        undefined,
        true,
      );
      const artifact = toEvaluationResultsArtifact(
        results,
        '2026-10-30T00:00:00.000Z',
        new Map(traces.map((trace) => [trace.trace.trial_id, trace.path])),
      );
      const bundle = join(root, 'bundle');
      await mkdir(join(bundle, 'traces'), { recursive: true });
      await writeFile(join(bundle, 'results.json'), JSON.stringify(artifact));
      for (const trace of traces) {
        await writeFile(join(bundle, trace.path), JSON.stringify(trace.trace));
      }
      const prepared = await prepareBundleAnalysis([bundle]);
      const output = join(root, 'output');
      const outcome = await analyzeBundleEvidence(
        prepared,
        {
          kind: 'claude',
          model: 'fixture-model',
          auth: { kind: 'api-key', key_env: 'TEST_KEY' },
        },
        'synthetic-container-key',
        output,
        {
          prepareRuntime: () =>
            Promise.resolve({
              image_id: image,
              client_version: 'fixture',
              rewardkit_version: '0.2.3',
            }),
        },
      );
      const saved = savedAnalysisSchema.parse(
        parseJson(await readFile(join(output, 'analysis.json'), 'utf8')),
      );
      expect({
        status: outcome.status,
        usage: saved.usage,
        recommendations: saved.output?.recommendations,
      }).toStrictEqual({
        status: 'completed',
        usage: { fixture: true, model_requests: 0 },
        recommendations: [],
      });
    } finally {
      vi.unstubAllEnvs();
      await execute('docker', ['image', 'rm', image]);
      await rm(root, { recursive: true, force: true });
    }
  },
  180000,
);
