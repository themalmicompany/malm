import { expect, test } from 'vitest';
import { z } from 'zod';
import { isJsonObject, parseJson } from '@malm/contracts';
import { evalConfigSchema, mtestEvalConfigSchema } from './eval-config.schema.ts';
import {
  evaluationSetupConfigSchema,
  evaluationWriteSchema,
  hostedEvalConfigSchema,
} from '../platform/evaluation.schema.ts';
import { config } from './eval-config.fixture.ts';

const mtestIssue = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const readSecret = {
  kind: 'secret' as const,
  name: 'mtest-linear-read',
  field: 'read_token',
  id: '70000000-0000-4000-8000-000000000001',
  revision: 1,
};
const observation = {
  kind: 'linear_mtest_update' as const,
  read_secret: readSecret,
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
      read_secret: {
        type: 'object',
        properties: {
          kind: { type: 'string', const: 'secret' },
          name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' },
          field: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,63}$' },
          id: {
            description: 'Secret ID pinned by setup. Set together with revision.',
            type: 'string',
            format: 'uuid',
            pattern:
              '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$',
          },
          revision: {
            description: 'Secret revision pinned by setup. Set together with id.',
            type: 'integer',
            exclusiveMinimum: 0,
            maximum: 9007199254740991,
          },
        },
        required: ['kind', 'name', 'field'],
        additionalProperties: false,
        description:
          'Pinned static Secret holding the read-only Linear API token. `malm eval setup` synchronizes it like an environment reference; credential files are not supported.',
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
    required: ['kind', 'read_secret', 'allocations'],
    additionalProperties: false,
  });
});

test('an observation requires a pinned static read_secret without a file', () => {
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
    'read_secret',
  ]);

  const halfPinned = mtestEvalConfigSchema.safeParse(
    withObservation({
      observation: {
        ...observation,
        read_secret: {
          kind: 'secret',
          name: readSecret.name,
          field: readSecret.field,
          id: readSecret.id,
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
          read_secret: readSecret,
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
          read_secret: readSecret,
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
            read_secret: readSecret,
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
          read_secret: readSecret,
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
        read_secret: readSecret,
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
