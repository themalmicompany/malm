import { readFile } from 'node:fs/promises';
import { isJsonObject, parseJson } from '@malm/contracts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import { expect, test } from 'vitest';
import { agentPluginFormats } from '../../packages/eval-contracts/src/config/eval-plugin.schema.ts';

const guide = await readFile('docs/site/guides/set-up-an-eval.mdx', 'utf8');
const blocks = (info: string) =>
  [...guide.matchAll(new RegExp('```json ' + info + '\\n([\\s\\S]*?)```', 'gu'))].map((match) =>
    parseJson(match[1] ?? ''),
  );

test('every full eval.json example in the guide is a valid configuration', () => {
  const examples = blocks('eval\\.json');
  expect(examples).toHaveLength(4);
  for (const example of examples) {
    expect(() => evaluationSetupConfigSchema.parse(example)).not.toThrow();
  }
});

test('each agents example is valid inside a full configuration and Codex, OpenCode and the comparison are covered', () => {
  const [base] = blocks('eval\\.json');
  expect.assert(isJsonObject(base));
  const examples = blocks('agents');
  const kinds = examples.map((example) => {
    expect.assert(isJsonObject(example));
    const config = evaluationSetupConfigSchema.parse({ ...base, ...example });
    return config.agents.map((agent) => agent.kind);
  });
  expect(kinds).toStrictEqual([
    ['claude'],
    ['codex'],
    ['opencode'],
    ['claude', 'codex', 'opencode'],
  ]);
});

test('the plugin formats table matches the formats each agent loads', () => {
  expect(agentPluginFormats).toStrictEqual({
    claude: ['claude'],
    codex: ['codex', 'agent-plugins'],
    opencode: ['opencode'],
  });
  expect(guide).toContain('| `codex` or `agent-plugins` | Codex');
});
