import { readFile } from 'node:fs/promises';
import { isJsonObject, parseJson } from '@malm/contracts';
import {
  evalConfigSchema,
  evaluationSetupConfigSchema,
  hostedEvalConfigSchema,
} from '@malm/eval-contracts';
import { expect, test } from 'vitest';

const fixturePath = 'fixtures/docs-agent/discovery/eval.json';
const assignedEvaluationId = '20000000-0000-4000-8000-000000000001';
const readFixture = async () => parseJson(await readFile(fixturePath, 'utf8'));

test('the public docs discovery eval is a valid current configuration', async () => {
  const raw = await readFixture();
  expect.assert(isJsonObject(raw));
  expect(raw).not.toHaveProperty('schema_version');

  const authored = evaluationSetupConfigSchema.parse(raw);
  const stored = { ...authored, evaluation_id: assignedEvaluationId };
  expect(evalConfigSchema.parse(stored)).toStrictEqual(stored);
  expect(hostedEvalConfigSchema.parse(stored)).toStrictEqual(stored);
});

test('the public docs discovery eval stays on public docs and out of live execution', async () => {
  const raw = await readFixture();
  expect.assert(isJsonObject(raw));
  const config = evaluationSetupConfigSchema.parse(raw);

  expect(config.interface).toStrictEqual({
    kind: 'mcp-http',
    server_name: 'malm-docs',
    url: 'https://docs.malmhq.com/mcp',
  });
  expect(config.agents.map((agent) => agent.kind)).toStrictEqual(['claude', 'codex']);
  expect(config.scenarios).toHaveLength(1);

  const scenario = config.scenarios[0];
  expect.assert(scenario !== undefined);
  expect(scenario.prompt).toContain('https://docs.malmhq.com');
  expect(scenario.prompt).toContain('Do not install packages or run the documented commands');
  expect(scenario.prompt).toContain(
    'Call only the read-only tools `search_malm` and `query_docs_filesystem_malm`',
  );
  expect(scenario.prompt).toContain('do not call `submit_feedback` or any other MCP tool');
  expect(scenario.prompt).toContain('do not perform any write action');

  const serialized = JSON.stringify(config);
  for (const forbidden of [
    'github.com',
    'npmjs.com',
    'git clone',
    'themalmicompany',
    'api.malmhq.com',
  ]) {
    expect(serialized, forbidden).not.toContain(forbidden);
  }

  expect(scenario.requirements).toStrictEqual([
    {
      id: 'searched-docs',
      kind: 'mcp',
      match: { tool: 'search_malm' },
      expect: { success: true },
    },
    {
      id: 'read-docs-page',
      kind: 'mcp',
      match: { tool: 'query_docs_filesystem_malm' },
      expect: { success: true },
    },
    {
      id: 'report-exists',
      kind: 'file',
      path: 'docs-agent-report.md',
      expect: { exists: true, nonempty: true },
    },
    {
      id: 'docs-call-budget',
      kind: 'call-limit',
      max_calls: 12,
    },
  ]);

  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    const preparation = await readFile(`fixtures/docs-agent/discovery/preparation/${file}`, 'utf8');
    const normalized = preparation.replaceAll(/\s+/gu, ' ');
    expect(normalized, file).toContain(
      'Use only the read-only `search_malm` and `query_docs_filesystem_malm` tools.',
    );
    expect(normalized, file).toContain('Do not call `submit_feedback` or any other tool');
    expect(normalized, file).toContain('do not perform any write action');
  }

  for (const value of Object.values(config.env ?? {})) {
    expect('from_env' in value).toBe(true);
  }
});
