import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test, vi } from 'vitest';
import { isJsonObject, parseJson } from '@malm/contracts';
import { createJudgeFixture } from '../../../review/review.fixture.ts';
import { readResults } from '../../read-results.ts';
import { toEvaluationResultsArtifact } from '../../artifacts/evaluation/evaluation-results.ts';
import { prepareTraceArtifacts } from '../../artifacts/evaluation/prepare-trace-artifacts.ts';
import { prepareBundleAnalysis } from '../bundles/prepare.ts';

const generatedAt = '2026-10-30T00:00:00.000Z';
const canary = 'CANARY_SECRET';

test('late recovery and long saved schema responses remain searchable with secrets redacted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-analysis-coverage-'));
  vi.stubEnv('MALM_HOME', join(root, 'home'));
  try {
    const fixture = await createJudgeFixture(join(root, 'home'));
    const trajectory = join(
      fixture.directory,
      'evidence/harbor/invoice-case-0/steps/task/agent/trajectory.json',
    );
    await writeFile(
      trajectory,
      JSON.stringify({
        schema_version: 'ATIF-v1.5',
        session_id: 'invoice-case-0',
        steps: [
          ...Array.from({ length: 205 }, (_, index) => ({
            step_id: index,
            source: 'agent',
            message: `Retained step ${String(index)}`,
          })),
          {
            step_id: 205,
            source: 'agent',
            tool_calls: [
              { tool_call_id: 'schema-response', function_name: 'schema.read', arguments: {} },
            ],
            observation: {
              results: [
                {
                  source_call_id: 'schema-response',
                  content: `${'schema '.repeat(4000)}late-recovery-marker ${canary}`,
                },
              ],
            },
          },
        ],
      }),
    );
    const results = await readResults(fixture.config.evaluation_id, {
      execution_id: fixture.runId,
    });
    const traces = await prepareTraceArtifacts(results, generatedAt, [canary], undefined, true);
    const artifact = toEvaluationResultsArtifact(
      results,
      generatedAt,
      new Map(traces.map((trace) => [trace.trace.trial_id, trace.path])),
    );
    const bundle = join(root, 'bundle');
    await mkdir(join(bundle, 'traces'), { recursive: true });
    await writeFile(join(bundle, 'results.json'), JSON.stringify(artifact));
    for (const trace of traces) {
      await writeFile(join(bundle, trace.path), JSON.stringify(trace.trace));
    }
    const prepared = await prepareBundleAnalysis([bundle], [canary]);
    const observation = prepared.packet.observations.find((item) =>
      item.trace?.steps.some((step) => step.step_id === 205),
    );
    expect.assert(observation?.trace);
    expect({
      length: observation.trace.steps.length,
      truncated: observation.trace.truncated,
    }).toStrictEqual({ length: 206, truncated: false });
    const archive = prepared.files.map((file) => file.text).join('\n');
    expect.assert(archive.includes('late-recovery-marker'));
    expect(archive.includes(canary)).toStrictEqual(false);
    const excerpt = prepared.packet.evidence.filter((item) =>
      item.excerpt.includes('late-recovery-marker'),
    );
    expect.assert(excerpt.length > 0);
    expect(
      excerpt.some(
        (item) => item.locator.includes('/chars/') && item.excerpt.length <= 3800 && item.truncated,
      ),
    ).toStrictEqual(true);
    const reference = prepared.packet.source.trials[0]?.trace;
    expect.assert(reference?.status === 'available');
    expect.assert(archive.includes(reference.path));
    const entryPoint = parseJson(prepared.text);
    expect.assert(isJsonObject(entryPoint));
    const catalogs = entryPoint['evidence_catalogs'];
    expect.assert(Array.isArray(catalogs));
    expect({ inlineEvidence: 'evidence' in entryPoint, catalogs: catalogs.length }).toStrictEqual({
      inlineEvidence: false,
      catalogs: 6,
    });
    expect(await readFile(trajectory, 'utf8').then((text) => text.includes(canary))).toStrictEqual(
      true,
    );
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
