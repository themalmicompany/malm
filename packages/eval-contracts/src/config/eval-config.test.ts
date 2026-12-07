import { expect, test } from 'vitest';
import { z } from 'zod';
import { isJsonObject, parseJson } from '@malm/contracts';
import { evalConfigSchema, mtestEvalConfigSchema } from './eval-config.schema.ts';
import {
  evaluationRequestConfigSchema,
  evaluationSetupConfigSchema,
  evaluationUpdateSchema,
  evaluationWriteSchema,
  hostedEvalConfigSchema,
} from '../platform/evaluation.schema.ts';

const config = {
  name: 'Example CLI help',
  evaluation_id: 'example-cli',
  company: {
    id: 'example',
    name: 'Example, Inc.',
    logo_url: 'https://example.com/logo.svg',
    product: { id: 'example-cli', name: 'Example CLI' },
  },
  source: { kind: 'local' as const, path: 'example-cli' },
  interface: { kind: 'cli' as const, command: 'example' },
  env: { EXAMPLE_API_KEY: { kind: 'env' as const, from_env: 'EXAMPLE_API_KEY' } },
  agents: [
    {
      kind: 'codex' as const,
      model: 'gpt-5.5',
      auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'help',
      prompt: 'Show the available commands.',
      requirements: [
        {
          id: 'help',
          kind: 'cli' as const,
          match: { any_of: [{ prefix: ['example', '--help'] }] },
          expect: { exit_code: 0 },
        },
      ],
    },
  ],
};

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

const mtestIssue = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const readConnection = {
  kind: 'connection' as const,
  name: 'mtest-linear-read',
  field: 'read_token',
  id: '70000000-0000-4000-8000-000000000001',
  revision: 1,
};
const observation = {
  kind: 'linear_mtest_update' as const,
  read_connection: readConnection,
  allocations: [{ agent_index: 0, repetition: 1, issue_id: mtestIssue }],
};
const withObservation = (overrides: Record<string, unknown> = {}) => ({
  ...config,
  scenarios: [{ ...config.scenarios[0], observation, ...overrides }],
});

test('the public configuration rejects the internal MTEST observation', () => {
  const observed = withObservation();
  const publicConfig = evalConfigSchema.safeParse(observed);
  expect.assert(!publicConfig.success);
  expect(publicConfig.error.issues).toContainEqual(
    expect.objectContaining({
      code: 'unrecognized_keys',
      keys: ['observation'],
      path: ['scenarios', 0],
    }),
  );
  const setup = evaluationSetupConfigSchema.safeParse(observed);
  expect.assert(!setup.success);
  expect(setup.error.issues).toContainEqual(
    expect.objectContaining({
      code: 'unrecognized_keys',
      keys: ['observation'],
      path: ['scenarios', 0],
    }),
  );
  const api = evaluationWriteSchema.safeParse({ config: observed });
  expect.assert(!api.success);
  expect(api.error.issues).toContainEqual(
    expect.objectContaining({
      code: 'unrecognized_keys',
      keys: ['observation'],
      path: ['config', 'scenarios', 0],
    }),
  );
  expect(evalConfigSchema.parse(config)).toStrictEqual(config);
});

test('the internal MTEST configuration keeps the frozen observation block', () => {
  const configured = withObservation();
  expect(mtestEvalConfigSchema.parse(configured)).toStrictEqual(configured);

  const hostedConfig = {
    name: config.name,
    evaluation_id: config.evaluation_id,
    company: config.company,
    interface: {
      kind: 'mcp-http' as const,
      server_name: 'example',
      url: 'https://example.com/mcp',
    },
    env: config.env,
    agents: config.agents,
    settings: config.settings,
    scenarios: [{ ...config.scenarios[0], observation }],
  };
  expect(hostedEvalConfigSchema.parse(hostedConfig)).toStrictEqual(hostedConfig);

  const schema = parseJson(
    JSON.stringify(z.toJSONSchema(mtestEvalConfigSchema, { target: 'draft-2020-12', io: 'input' })),
  );
  expect.assert(isJsonObject(schema));
  const schemaProperties = schema['properties'];
  expect.assert(isJsonObject(schemaProperties));
  const scenarios = schemaProperties['scenarios'];
  expect.assert(isJsonObject(scenarios));
  const scenarioItems = scenarios['items'];
  expect.assert(isJsonObject(scenarioItems));
  const scenarioProperties = scenarioItems['properties'];
  expect.assert(isJsonObject(scenarioProperties));
  expect(scenarioProperties['observation']).toStrictEqual({
    type: 'object',
    properties: {
      kind: { type: 'string', const: 'linear_mtest_update' },
      read_connection: {
        type: 'object',
        properties: {
          kind: { type: 'string', const: 'connection' },
          name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' },
          field: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,63}$' },
          id: {
            description: 'Connection ID pinned by setup. Set together with revision.',
            type: 'string',
            format: 'uuid',
            pattern:
              '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$',
          },
          revision: {
            description: 'Connection revision pinned by setup. Set together with id.',
            type: 'integer',
            exclusiveMinimum: 0,
            maximum: 9007199254740991,
          },
        },
        required: ['kind', 'name', 'field'],
        additionalProperties: false,
        description:
          'Pinned static Connection holding the read-only Linear API token. `malm eval setup` synchronizes it like an environment reference; credential files are not supported.',
      },
      allocations: {
        minItems: 1,
        type: 'array',
        items: {
          type: 'object',
          properties: {
            agent_index: {
              type: 'integer',
              minimum: 0,
              maximum: 9007199254740991,
            },
            repetition: {
              type: 'integer',
              exclusiveMinimum: 0,
              maximum: 9007199254740991,
            },
            issue_id: {
              type: 'string',
              format: 'uuid',
              pattern:
                '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$',
            },
          },
          required: ['agent_index', 'repetition', 'issue_id'],
          additionalProperties: false,
        },
      },
    },
    required: ['kind', 'read_connection', 'allocations'],
    additionalProperties: false,
  });
});

test('an observation requires a pinned static read_connection without a file', () => {
  const missing = mtestEvalConfigSchema.safeParse({
    ...config,
    scenarios: [
      {
        ...config.scenarios[0],
        observation: {
          kind: 'linear_mtest_update',
          allocations: [{ agent_index: 0, repetition: 1, issue_id: mtestIssue }],
        },
      },
    ],
  });
  expect.assert(!missing.success);
  expect(missing.error.issues.map((issue) => issue.path)).toContainEqual([
    'scenarios',
    0,
    'observation',
    'read_connection',
  ]);

  const halfPinned = mtestEvalConfigSchema.safeParse(
    withObservation({
      observation: {
        ...observation,
        read_connection: {
          kind: 'connection',
          name: readConnection.name,
          field: readConnection.field,
          id: readConnection.id,
        },
      },
    }),
  );
  expect(halfPinned.success).toBe(false);
});

test('an observation must cover every agent and repetition exactly once', () => {
  expect(
    evalConfigSchema.safeParse({
      ...config,
      settings: { repetitions: 2, concurrency: 1 },
      scenarios: [{ ...config.scenarios[0], observation }],
    }).success,
  ).toBe(false);

  expect(
    mtestEvalConfigSchema.safeParse(
      withObservation({
        observation: {
          kind: 'linear_mtest_update',
          read_connection: readConnection,
          allocations: [],
        },
      }),
    ).success,
  ).toBe(false);

  expect(
    mtestEvalConfigSchema.safeParse(
      withObservation({
        observation: {
          kind: 'linear_mtest_update',
          read_connection: readConnection,
          allocations: [
            { agent_index: 1, repetition: 1, issue_id: mtestIssue },
            { agent_index: 0, repetition: 1, issue_id: mtestIssue },
          ],
        },
      }),
    ).success,
  ).toBe(false);
});

test('an observation refuses duplicate pairs, out-of-matrix trials and shared issues', () => {
  const twoAgents = {
    ...config,
    agents: [...config.agents, { ...config.agents[0], model: 'gpt-5.6' }],
  };
  expect(
    mtestEvalConfigSchema.safeParse({
      ...twoAgents,
      scenarios: [
        {
          ...config.scenarios[0],
          observation: {
            kind: 'linear_mtest_update',
            read_connection: readConnection,
            allocations: [
              { agent_index: 0, repetition: 1, issue_id: mtestIssue },
              { agent_index: 1, repetition: 1, issue_id: mtestIssue },
            ],
          },
        },
      ],
    }).success,
  ).toBe(false);

  expect(
    mtestEvalConfigSchema.safeParse(
      withObservation({
        observation: {
          kind: 'linear_mtest_update',
          read_connection: readConnection,
          allocations: [
            { agent_index: 0, repetition: 1, issue_id: mtestIssue },
            { agent_index: 0, repetition: 2, issue_id: mtestIssue },
          ],
        },
      }),
    ).success,
  ).toBe(false);

  const duplicatePair = mtestEvalConfigSchema.safeParse(
    withObservation({
      observation: {
        kind: 'linear_mtest_update',
        read_connection: readConnection,
        allocations: [
          { agent_index: 0, repetition: 1, issue_id: mtestIssue },
          {
            agent_index: 0,
            repetition: 1,
            issue_id: '08b9022e-c2a9-4777-9673-02fd3179ca58',
          },
        ],
      },
    }),
  );
  expect.assert(!duplicatePair.success);
  expect(duplicatePair.error.issues.map((issue) => issue.path)).toContainEqual([
    'scenarios',
    0,
    'observation',
    'allocations',
    1,
    'repetition',
  ]);
});

const observationRequirement = { id: 'protected-fields', kind: 'linear-observation' as const };

test('a linear observation requirement grades one frozen scenario block', () => {
  const scenario = config.scenarios[0];
  expect.assert(scenario);
  const requirements = [...scenario.requirements, observationRequirement];
  const configured = withObservation({ requirements });
  expect(mtestEvalConfigSchema.parse(configured)).toStrictEqual(configured);

  const blockOnly = mtestEvalConfigSchema.parse(withObservation());
  expect(blockOnly.scenarios[0]?.requirements).toStrictEqual(scenario.requirements);

  const withoutBlock = mtestEvalConfigSchema.safeParse({
    ...config,
    scenarios: [{ ...scenario, requirements }],
  });
  expect(withoutBlock.success).toStrictEqual(false);

  const twice = mtestEvalConfigSchema.safeParse(
    withObservation({
      requirements: [observationRequirement, { ...observationRequirement, id: 'duplicate' }],
    }),
  );
  expect(twice.success).toStrictEqual(false);

  const schema = parseJson(
    JSON.stringify(z.toJSONSchema(mtestEvalConfigSchema, { target: 'draft-2020-12', io: 'input' })),
  );
  expect.assert(isJsonObject(schema));
  const schemaProperties = schema['properties'];
  expect.assert(isJsonObject(schemaProperties));
  const scenarios = schemaProperties['scenarios'];
  expect.assert(isJsonObject(scenarios));
  const scenarioItems = scenarios['items'];
  expect.assert(isJsonObject(scenarioItems));
  const scenarioProperties = scenarioItems['properties'];
  expect.assert(isJsonObject(scenarioProperties));
  const requirementItems = (() => {
    const requirements = scenarioProperties['requirements'];
    expect.assert(isJsonObject(requirements));
    const items = requirements['items'];
    expect.assert(isJsonObject(items));
    return items;
  })();
  const variants = requirementItems['anyOf'];
  expect.assert(Array.isArray(variants));
  expect(variants[1]).toStrictEqual({
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1 },
      description: { type: 'string', minLength: 1 },
      kind: { type: 'string', const: 'linear-observation' },
    },
    required: ['id', 'kind'],
    additionalProperties: false,
    description: 'Grades a trial from the controller sealed before/after reads.',
  });
});

test('the stored configuration accepts the linear observation requirement with its block', () => {
  const scenario = config.scenarios[0];
  expect.assert(scenario);
  const hostedConfig = {
    name: config.name,
    evaluation_id: config.evaluation_id,
    company: config.company,
    interface: {
      kind: 'mcp-http' as const,
      server_name: 'example',
      url: 'https://example.com/mcp',
    },
    env: config.env,
    agents: config.agents,
    settings: config.settings,
    scenarios: [{ ...scenario, observation }],
  };
  expect(hostedEvalConfigSchema.parse(hostedConfig)).toStrictEqual(hostedConfig);

  const declared = {
    ...hostedConfig,
    scenarios: [
      {
        ...scenario,
        observation,
        requirements: [...scenario.requirements, observationRequirement],
      },
    ],
  };
  expect(hostedEvalConfigSchema.parse(declared)).toStrictEqual(declared);

  const withoutBlock = {
    ...hostedConfig,
    scenarios: [{ ...scenario, requirements: [...scenario.requirements, observationRequirement] }],
  };
  expect(hostedEvalConfigSchema.safeParse(withoutBlock).success).toStrictEqual(false);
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
