import { expect, test } from 'vitest';
import { z } from 'zod';
import { evalConfigSchema } from './eval-config.schema.ts';
import {
  evaluationRequestConfigSchema,
  evaluationSetupConfigSchema,
  evaluationUpdateSchema,
  evaluationWriteSchema,
  hostedEvalConfigSchema,
} from '../platform/evaluation.schema.ts';

import { config } from './eval-config.fixture.ts';

test('exported schema distinguishes product identity from evaluation identity', () => {
  const schema = z.toJSONSchema(evalConfigSchema, { target: 'draft-2020-12' });
  const properties = schema.properties;
  expect.assert(properties);
  expect({
    evaluation: properties['evaluation_id'],
    company: properties['company'],
  }).toStrictEqual({
    evaluation: {
      type: 'string',
      minLength: 1,
      description:
        'Assigned by Malm at setup and recorded in .malm/eval.lock.json beside eval.json. Leave it out of eval.json.',
    },
    company: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          description:
            'Stable company identity across its products and evaluations. Example: acme.',
        },
        name: {
          type: 'string',
          minLength: 1,
          description: 'Official company name, not an evaluation title. Example: Acme, Inc.',
        },
        logo_url: {
          type: 'string',
          format: 'uri',
          description:
            'Optional public company logo URL. Never include credentials or private URLs.',
        },
        product: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              minLength: 1,
              description:
                'Stable identity of the real product across evaluations and interfaces. Reuse an existing product ID; do not substitute an evaluation ID or append a version/interface suffix. Example: acme.',
            },
            name: {
              type: 'string',
              minLength: 1,
              description:
                'Official product name only, not the evaluation title, interface or version. Example: Acme Search, not Acme seven research workflows or Acme CLI.',
            },
          },
          required: ['id', 'name'],
          additionalProperties: false,
        },
      },
      required: ['id', 'name', 'product'],
      additionalProperties: false,
      description: 'The product and company being evaluated. Shown in result artifacts.',
    },
  });
});

test('requires complete product identity for an evaluation', () => {
  expect(evalConfigSchema.parse(config)).toStrictEqual(config);

  const result = evalConfigSchema.safeParse({
    ...config,
    company: {
      ...config.company,
      product: { name: config.company.product.name },
    },
  });

  expect.assert(!result.success);
  expect(result.error.issues.map((issue) => issue.path)).toStrictEqual([
    ['company', 'product', 'id'],
  ]);
});

test('requires a company ID independently of the product ID', () => {
  const result = evalConfigSchema.safeParse({
    ...config,
    company: {
      name: config.company.name,
      logo_url: config.company.logo_url,
      product: config.company.product,
    },
  });

  expect.assert(!result.success);
  expect(result.error.issues.map((issue) => issue.path)).toStrictEqual([['company', 'id']]);
});

test('rejects the former subject wrapper', () => {
  const { company, ...rest } = config;
  expect(
    evalConfigSchema.safeParse({
      ...rest,
      subject: { company, product: company.product },
    }).success,
  ).toStrictEqual(false);
});

test('settings default to one repetition and one concurrent trial', () => {
  const withoutSettings: Record<string, unknown> = { ...config };
  delete withoutSettings['settings'];
  expect(evalConfigSchema.parse(withoutSettings)).toStrictEqual({
    ...config,
    settings: { repetitions: 1, concurrency: 1 },
  });
});

test('call sequences reference distinct call requirements without changing existing configs', () => {
  const requirements = [
    {
      id: 'init',
      kind: 'cli',
      match: { any_of: [{ prefix: ['example', 'init'] }] },
      expect: { exit_code: 0 },
    },
    { id: 'execute', kind: 'mcp', match: { tool: 'execute' }, expect: { success: true } },
    { id: 'file', kind: 'file', path: 'output.json', expect: { exists: true } },
    { id: 'budget', kind: 'call-limit', max_calls: 5 },
    { id: 'expected-error', kind: 'mcp', match: { tool: 'error' }, expect: { success: false } },
    {
      id: 'nonzero',
      kind: 'cli',
      match: { any_of: [{ prefix: ['example', 'bad'] }] },
      expect: { exit_code: 1 },
    },
  ];
  const sequence = { id: 'onboarding', kind: 'sequence', steps: ['init', 'execute'] };
  const configured = {
    ...config,
    scenarios: [{ ...config.scenarios[0], requirements: [...requirements, sequence] }],
  };
  expect(evalConfigSchema.parse(configured)).toStrictEqual(configured);
  expect(evalConfigSchema.parse(config)).toStrictEqual(config);
  for (const steps of [
    ['init'],
    ['init', 'missing'],
    ['init', 'file'],
    ['init', 'budget'],
    ['init', 'onboarding'],
    ['init', 'init'],
    ['init', 'expected-error'],
    ['init', 'nonzero'],
  ]) {
    expect(
      evalConfigSchema.safeParse({
        ...configured,
        scenarios: [
          { ...configured.scenarios[0], requirements: [...requirements, { ...sequence, steps }] },
        ],
      }).success,
      JSON.stringify(steps),
    ).toStrictEqual(false);
  }
});

test('MCP checks accept one tool or a nonempty list of alternatives', () => {
  for (const tool of ['get-logs', ['list-deployments', 'get-logs']]) {
    const configured = {
      ...config,
      scenarios: [
        {
          ...config.scenarios[0],
          requirements: [
            { id: 'deployment', kind: 'mcp', match: { tool }, expect: { success: true } },
          ],
        },
      ],
    };
    expect(evalConfigSchema.parse(configured)).toStrictEqual(configured);
  }
  for (const tool of [[], [''], ['get-logs', 123]]) {
    expect(
      evalConfigSchema.safeParse({
        ...config,
        scenarios: [
          {
            ...config.scenarios[0],
            requirements: [
              { id: 'deployment', kind: 'mcp', match: { tool }, expect: { success: true } },
            ],
          },
        ],
      }).success,
    ).toStrictEqual(false);
  }
});

test('value matchers use a kind discriminator and a path', () => {
  const configured = {
    ...config,
    scenarios: [
      {
        ...config.scenarios[0],
        requirements: [
          {
            id: 'first-page',
            kind: 'mcp' as const,
            match: {
              tool: 'list',
              arguments: [{ kind: 'equals' as const, path: ['next_token'], value: 'page-one' }],
            },
            expect: { success: true },
          },
          {
            id: 'next-page',
            kind: 'mcp' as const,
            match: {
              tool: 'list',
              arguments: [
                {
                  kind: 'same-as' as const,
                  path: ['next_token'],
                  requirement_id: 'first-page',
                  from: 'output' as const,
                  from_path: ['next_token'],
                },
              ],
            },
            expect: {
              success: true,
              output: [{ kind: 'equals' as const, path: ['status'], value: 'paid' }],
            },
          },
        ],
      },
    ],
  };
  expect(evalConfigSchema.parse(configured)).toStrictEqual(configured);
});

test('all agents accept API keys and reject subscription inputs without conversion', () => {
  for (const kind of ['claude', 'codex', 'opencode']) {
    const model = kind === 'opencode' ? 'deepseek/fixture' : 'fixture';
    for (const auth of [
      { kind: 'subscription', key_env: 'CLAUDE_CODE_OAUTH_TOKEN' },
      { kind: 'subscription', key_env: 'CODEX_AUTH_JSON_PATH' },
    ]) {
      const parsed = evalConfigSchema.safeParse({
        ...config,
        agents: [{ kind, model, auth }],
      });
      expect.assert(!parsed.success);
      expect.assert(JSON.stringify(parsed.error).includes('API-key authentication'));
    }
    const input = {
      ...config,
      agents: [{ kind, model, auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' } }],
    };
    expect(evalConfigSchema.parse(input)).toStrictEqual(input);
  }
});

const hostedSetupConfig = {
  name: 'Example CLI help',
  company: config.company,
  interface: {
    kind: 'mcp-http' as const,
    server_name: 'example',
    url: 'https://example.com/mcp',
  },
  env: config.env,
  agents: [
    {
      kind: 'codex' as const,
      model: 'gpt-5.5',
      auth: { kind: 'api-key' as const, key_env: 'EXAMPLE_API_KEY' },
    },
  ],
  settings: config.settings,
  scenarios: config.scenarios,
};

test('authoring-only markers never reach the stored definition', () => {
  const authored = {
    $schema: 'https://docs.malmhq.com/schemas/eval/v1.json',
    ...hostedSetupConfig,
  };
  const setup = { ...hostedSetupConfig };

  expect(evaluationSetupConfigSchema.parse(authored)).toStrictEqual(setup);
  expect(evaluationWriteSchema.parse({ config: authored })).toStrictEqual({
    name: hostedSetupConfig.name,
    config: setup,
  });
  expect(evaluationSetupConfigSchema.parse(hostedSetupConfig)).toStrictEqual(setup);
});

test('the authored schema rejects an assigned id while the request schema keeps it', () => {
  const evaluationId = '20000000-0000-4000-8000-000000000001';

  // The authored config has no id and parses; the stored schema still requires one.
  expect(evaluationSetupConfigSchema.safeParse(hostedSetupConfig).success).toBe(true);
  expect(hostedEvalConfigSchema.safeParse(hostedSetupConfig).success).toBe(false);

  // An authored file that still carries the server-assigned id is rejected.
  expect(
    evaluationSetupConfigSchema.safeParse({ ...hostedSetupConfig, evaluation_id: evaluationId })
      .success,
  ).toBe(false);

  // The request schema (create/update body) still carries the id, and the
  // server refuses an update whose id names another resource; the schema must not launder it.
  expect(
    evaluationRequestConfigSchema.parse({ ...hostedSetupConfig, evaluation_id: evaluationId })
      .evaluation_id,
  ).toBe(evaluationId);
  expect(
    evaluationUpdateSchema.parse({
      config: { ...hostedSetupConfig, evaluation_id: evaluationId },
      expected_revision: 1,
    }).config.evaluation_id,
  ).toBe(evaluationId);
});

test('the old eval.json keys are rejected as unrecognized', () => {
  const oldKey = (prefix: string, suffix: string) => `${prefix}_${suffix}`;
  const retiredAgentKey = oldKey('coding', 'agents');
  const reviewExpectations = oldKey('review', 'expectations');
  const cases = [
    {
      label: 'schema_version',
      input: { ...hostedSetupConfig, schema_version: 1 },
      path: [],
      keys: ['schema_version'],
    },
    {
      label: retiredAgentKey,
      input: { ...hostedSetupConfig, [retiredAgentKey]: hostedSetupConfig.agents },
      path: [],
      keys: [retiredAgentKey],
    },
    {
      label: reviewExpectations,
      input: {
        ...hostedSetupConfig,
        scenarios: [{ ...hostedSetupConfig.scenarios[0], [reviewExpectations]: [] }],
      },
      path: ['scenarios', 0],
      keys: [reviewExpectations],
    },
    {
      label: 'credential_env',
      input: {
        ...hostedSetupConfig,
        interface: {
          ...hostedSetupConfig.interface,
          auth: {
            header: 'Authorization',
            key_env: 'EXAMPLE_API_KEY',
            credential_env: 'OLD_KEY',
          },
        },
      },
      path: ['interface', 'auth'],
      keys: ['credential_env'],
    },
  ];
  for (const { label, input, path, keys } of cases) {
    const result = evaluationSetupConfigSchema.safeParse(input);
    expect.assert(!result.success);
    expect(result.error.issues, label).toContainEqual(
      expect.objectContaining({ code: 'unrecognized_keys', path, keys }),
    );
  }
});

test('a scenario requires at least one requirement or expectation', () => {
  const result = evalConfigSchema.safeParse({
    ...config,
    scenarios: [{ id: 'empty', prompt: 'Do nothing.' }],
  });
  expect.assert(!result.success);
  expect(result.error.issues.map((issue) => issue.path)).toContainEqual([
    'scenarios',
    0,
    'requirements',
  ]);
});

test('settings.network accepts public or sealed and rejects anything else', () => {
  for (const network of ['public', 'sealed']) {
    expect(
      evalConfigSchema.parse({ ...config, settings: { ...config.settings, network } }).settings,
    ).toStrictEqual({ repetitions: 1, concurrency: 1, network });
  }
  expect(
    evalConfigSchema.safeParse({ ...config, settings: { ...config.settings, network: 'open' } })
      .success,
  ).toBe(false);
});
