import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { isJsonObject, parseJson } from '@malm/contracts';
import { evaluationSetupConfigSchema, hostedEvalConfigSchema } from '@malm/eval-contracts';
import { expect, test } from 'vitest';
import { docsPrompts } from './malm-on-malm/docs-prompts.ts';

const root = 'tests/acceptance/canary/evals';
const names = (await readdir(root)).sort();
const load = async (name: string) => {
  const raw = parseJson(await readFile(`${root}/${name}/eval.json`, 'utf8'));
  expect.assert(isJsonObject(raw));
  return evaluationSetupConfigSchema.parse(raw);
};
const configs = await Promise.all(names.map(async (name) => ({ name, config: await load(name) })));

test.each(configs)('$name is a valid hosted configuration with one trial', ({ name, config }) => {
  expect(
    hostedEvalConfigSchema.parse({ ...config, evaluation_id: crypto.randomUUID() }),
  ).toBeDefined();
  expect(config.agents).toHaveLength(1);
  expect(config.agents[0]?.kind, name).toBe(name.split('-')[0]);
  expect(config.scenarios).toHaveLength(1);
  expect(config.settings).toStrictEqual({ concurrency: 1, repetitions: 1 });
  if (config.source?.kind === 'local') {
    expect(existsSync(`${root}/${name}/${config.source.path}`)).toBe(true);
  }
  for (const value of Object.values(config.env ?? {})) {
    expect('from_env' in value).toBe(true);
  }
  expect(JSON.stringify(config)).not.toMatch(/\/private\/|\/Users\/|@[a-z-]+\.(test|com)\b/u);
});

test('every agent covers every interface kind and every source kind appears', () => {
  const covered = new Set(
    configs.map(({ config }) => `${config.agents[0]?.kind ?? ''}:${config.interface.kind}`),
  );
  for (const agent of ['claude', 'codex', 'opencode']) {
    for (const kind of ['cli', 'mcp-http', 'mcp-stdio', 'plugin']) {
      expect(covered, `${agent} ${kind}`).toContain(`${agent}:${kind}`);
    }
  }
  const sources = new Set(configs.map(({ config }) => config.source?.kind));
  for (const kind of ['npm', 'pypi', 'local', 'download', 'git-repository', 'marketplace']) {
    expect(sources).toContain(kind);
  }
  const formats = configs.flatMap(({ config }) =>
    config.interface.kind === 'plugin' ? [config.interface.format] : [],
  );
  expect([...new Set(formats)].sort()).toStrictEqual([
    'agent-plugins',
    'claude',
    'codex',
    'opencode',
  ]);
});

test('the two must-fail evals breach a call limit and a sequence', async () => {
  const limit = (await load('claude-fail-call-limit')).scenarios[0]?.requirements;
  expect(limit?.find((entry) => entry.kind === 'call-limit')).toStrictEqual({
    id: 'one-call-only',
    kind: 'call-limit',
    max_calls: 1,
  });
  const order = (await load('claude-fail-sequence')).scenarios[0]?.requirements;
  expect(order?.find((entry) => entry.kind === 'sequence')).toStrictEqual({
    id: 'reversed',
    kind: 'sequence',
    steps: ['second', 'first'],
  });
  expect((await load('claude-fail-call-limit')).scenarios[0]?.prompt).toContain(
    'then `semver 1.2.4`',
  );
  // The prompt asks for the opposite order, so the sequence must fail.
  expect((await load('claude-fail-sequence')).scenarios[0]?.prompt).toContain(
    '`semver 1.2.3` first, then `semver 2.0.0`',
  );
});

test('the malm-on-malm eval runs Claude Code on the published CLI', async () => {
  const raw = parseJson(await readFile('tests/acceptance/malm-on-malm/eval.json', 'utf8'));
  expect.assert(isJsonObject(raw));
  const config = evaluationSetupConfigSchema.parse(raw);
  expect(
    hostedEvalConfigSchema.parse({ ...config, evaluation_id: crypto.randomUUID() }),
  ).toBeDefined();
  // The eval pins the CLI version this repository ships; release-please bumps both together.
  const cli = parseJson(await readFile('apps/cli/package.json', 'utf8'));
  expect.assert(isJsonObject(cli));
  const cliVersion = cli['version'];
  expect({
    source: config.source,
    agents: config.agents.map((agent) => agent.kind),
    scenarios: config.scenarios.map((scenario) => scenario.id),
  }).toStrictEqual({
    source: { kind: 'npm', package: '@malmhq/malm', version: cliVersion },
    agents: ['claude'],
    scenarios: [
      'author-vitest-eval',
      'answer-from-docs',
      'help-before-acting',
      'onboarding-snippet',
      'no-server-recovery',
      'set-up-ai-providers',
      'readiness-check',
      'fix-broken-config',
      'skills-agent-experience',
      'cli-agent-experience',
      'mcp-agent-experience',
      'docs-agent-experience',
      'whole-product-eval',
      'secrets-for-mcp-api-key',
      'troubleshoot-origin-required',
    ],
  });
  // The docs own the setup prompt; the eval must paste it word for word.
  const expected = await docsPrompts();
  expect(
    Object.fromEntries(
      config.scenarios
        .filter((scenario) => scenario.id in expected)
        .map((scenario) => [scenario.id, scenario.prompt]),
    ),
    'A docs prompt changed: run pnpm acceptance:sync-prompts',
  ).toStrictEqual(expected);
});
