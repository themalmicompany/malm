import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { analystResponseSchema } from '@malm/eval-contracts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { buildAnalysisFacts } from '../../../results/analysis/input/facts.ts';
import { finalizeAnalysis } from '../../../results/analysis/input/validate.ts';
import { submitToolProbeSchema } from './opencode-retry.schema.ts';

const execute = promisify(execFile);
const longTitle = 'x'.repeat(81);
const finding = {
  id: 'f1',
  title: 'Tool choice',
  observation: 'The agent chose crawl.',
  significance: 'The task asked for one page.',
  support: 'interaction',
  attribution: 'interface',
  trial_ids: [],
  evidence_ids: ['e1'],
  fact_ids: [],
  limitations: [],
} satisfies z.infer<typeof analystResponseSchema>['findings'][number];
const response = {
  findings: [finding, { ...finding, id: 'f2', title: 'Second finding' }, { ...finding, id: 'f3' }],
  recommendations: [],
};
const tooBig = {
  ...response,
  findings: [
    finding,
    { ...finding, id: 'f2', title: 'Second finding' },
    { ...finding, id: 'f3', title: longTitle },
  ],
};
const missing = {
  ...response,
  findings: [
    {
      id: 'f1',
      observation: 'The agent chose crawl.',
      significance: 'x',
      support: 'interaction',
      attribution: 'interface',
      trial_ids: [],
      evidence_ids: ['e1'],
      fact_ids: [],
      limitations: [],
    },
    { ...finding, id: 'f2', title: 'Second finding' },
    { ...finding, id: 'f3' },
  ],
};

/** Extract the exact generated tool text so the test cannot drift from the backend. */
const submitToolSource = async () => {
  const python = await readFile(
    evaluationRuntimeFile('execution/review/backends/opencode_backend.py'),
    'utf8',
  );
  const opening = "SUBMIT_REVIEW_TOOL = r'''";
  const start = python.indexOf(opening);
  if (start < 0) {
    throw new Error('The submission tool template was not found.');
  }
  const body = start + opening.length;
  const end = python.indexOf("'''", body);
  if (end < 0) {
    throw new Error('The submission tool template was not closed.');
  }
  return python.slice(body, end);
};

test('the generated submission tool rejects invalid args before recording a result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-submit-tool-'));
  try {
    await mkdir(join(root, 'node_modules'), { recursive: true });
    const zod = dirname(createRequire(import.meta.url).resolve('zod/package.json'));
    await symlink(
      zod,
      join(root, 'node_modules/zod'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const request = join(root, 'request.json');
    await writeFile(
      request,
      JSON.stringify({
        schema: z.toJSONSchema(analystResponseSchema, { target: 'draft-7' }),
      }),
    );
    const tool = (await submitToolSource())
      .replace('"/opt/malm/reviewer-tools/node_modules/zod/index.js"', '"zod"')
      .replace('"/request/request.json"', JSON.stringify(request));
    const module = join(root, 'submit_review.mjs');
    await writeFile(module, tool);
    const cases = join(root, 'cases.json');
    await writeFile(cases, JSON.stringify({ valid: response, tooBig, missing }));
    const probe = join(root, 'probe.mjs');
    await writeFile(
      probe,
      `import { readFileSync } from "node:fs";
import tool from ${JSON.stringify(pathToFileURL(module).href)};
const cases = JSON.parse(readFileSync(${JSON.stringify(cases)}, "utf8"));
const out = {};
out.valid = await tool.execute(cases.valid);
for (const name of ["tooBig", "missing"]) {
  try {
    out[name] = { resolved: await tool.execute(cases[name]) };
  } catch (error) {
    out[name] = { error: error.message };
  }
}
process.stdout.write(JSON.stringify(out));
`,
    );
    const result = submitToolProbeSchema.parse(
      JSON.parse((await execute(process.execPath, [probe], { cwd: root })).stdout),
    );
    expect(result.valid).toBe('Final result recorded. Stop after this submission.');
    expect(result.tooBig.error).toContain(
      'findings.2.title: Too big: expected string to have <=80 characters',
    );
    expect(result.tooBig.error.endsWith('Fix these fields and call submit_review again.')).toBe(
      true,
    );
    expect(result.tooBig.error.includes(longTitle)).toBe(false);
    expect(result.missing.error).toContain(
      'findings.0.title: Invalid input: expected string, received undefined',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a valid submission finalizes while an over-long title still fails the last line of defence', () => {
  const evidence = {
    id: 'e1',
    trial_id: 't1',
    grade_id: null,
    kind: 'trace' as const,
    support: 'interaction' as const,
    locator: 'step/1',
    source_sha256: 'a'.repeat(64),
    excerpt: 'The agent chose crawl.',
    truncated: false,
  };
  const fact = buildAnalysisFacts([
    { trial_id: 't1', execution_id: 'eval-test', scenario_id: 'lookup', result: 'failed' as const },
  ])[0];
  expect.assert(fact);
  const catalog = { trial_ids: ['t1'], facts: [fact], evidence: [evidence], observations: [] };
  const finalized = finalizeAnalysis(response, catalog);
  expect(finalized.output.findings[0]).toStrictEqual({
    ...finding,
    trial_ids: ['t1'],
    fact_ids: [],
  });
  expect(() => finalizeAnalysis(tooBig, catalog)).toThrow(/too_big|Too big/u);
});
