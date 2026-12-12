import { afterEach, expect, test } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { apiErrorResponse } from '@malm/contracts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import { readLocalJson } from './local.ts';
import { nestedUnionSchema } from './nested-union.fixture.schema.ts';
import { customLiteralUnionSchema } from './custom-literal-union.fixture.schema.ts';
import {
  newScratchEvalPath,
  rejectedConfig,
  removeScratch,
  schemaError,
  scratchEvalPath,
  validConfig,
} from './config-errors.fixture.ts';

afterEach(removeScratch);

const configWithoutEnv = (): Record<string, unknown> => {
  const config: Record<string, unknown> = { ...validConfig() };
  delete config['env'];
  return config;
};

const withEnv = (env: unknown): Record<string, unknown> => ({ ...validConfig(), env });

const withCodingAgent = (codingAgent: string): Record<string, unknown> => ({
  ...validConfig(),
  agents: [
    {
      kind: codingAgent,
      model: 'gpt-5',
      auth: { kind: 'api-key', key_env: 'OPENAI_API_KEY' },
    },
  ],
});

const withAgent = (agent: Record<string, unknown>): Record<string, unknown> => ({
  ...validConfig(),
  agents: [agent],
});

const fieldExpectationConfig = (matches: object): Record<string, unknown> => ({
  ...validConfig(),
  scenarios: [
    {
      id: 'scenario',
      prompt: 'Do the task.',
      requirements: [
        {
          id: 'cli',
          kind: 'cli',
          match: { any_of: [{ prefix: ['fixture-cli'] }] },
          expect: { output: [{ kind: 'same-as', path: ['name'], ...matches }] },
        },
      ],
    },
  ],
});

const withObservationKind = (
  kind: string,
  pins?: { id: string; revision: number },
): Record<string, unknown> => ({
  ...validConfig(),
  scenarios: [
    {
      id: 'scenario',
      prompt: 'Do the task.',
      requirements: [
        { id: 'output-file', kind: 'file', path: 'out.txt', expect: { exists: true } },
      ],
      observation: {
        kind,
        read_secret: {
          secret: 'linear-read',
          ...pins,
        },
        allocations: [
          {
            agent_index: 0,
            repetition: 1,
            issue_id: '20000000-0000-4000-8000-000000000002',
          },
        ],
      },
    },
  ],
});

const cases = [
  {
    name: 'an unknown key',
    config: { ...validConfig(), typo: true },
    fields: [
      {
        path: [],
        code: 'unrecognized_keys',
        message: 'Unrecognized key: "typo"',
        keys: ['typo'],
      },
    ],
  },
  {
    name: 'a missing environment binding',
    config: configWithoutEnv(),
    fields: [
      {
        path: ['agents', '0', 'auth'],
        code: 'custom',
        message: 'Declare this variable under env as an environment reference.',
      },
    ],
  },
  {
    name: 'a misspelled environment reference key',
    config: withEnv({ OPENAI_API_KEY: { evn: 'X' } }),
    fields: [
      {
        path: ['env', 'OPENAI_API_KEY', 'secret'],
        code: 'invalid_type',
        message: 'Invalid input: expected string, received undefined',
      },
      {
        path: ['env', 'OPENAI_API_KEY'],
        code: 'unrecognized_keys',
        message: 'Unrecognized key: "evn"',
        keys: ['evn'],
      },
    ],
  },
  {
    name: 'an unsupported agent',
    config: withCodingAgent('codx'),
    fields: [
      {
        path: ['agents', '0', 'kind'],
        code: 'invalid_union',
        message: 'Choose kind "claude", "codex" or "opencode".',
      },
    ],
  },
  {
    name: 'an agent without a model',
    config: withAgent({
      kind: 'codex',
      auth: { kind: 'api-key', key_env: 'OPENAI_API_KEY' },
    }),
    fields: [
      {
        path: ['agents', '0', 'model'],
        code: 'invalid_type',
        message: 'Invalid input: expected string, received undefined',
      },
    ],
  },
  {
    name: 'the removed model_credential_env shorthand',
    config: withAgent({
      kind: 'codex',
      model: 'gpt-5',
      model_credential_env: 'OPENAI_API_KEY',
    }),
    fields: [
      {
        path: ['agents', '0', 'auth'],
        code: 'invalid_type',
        message: 'Invalid input: expected object, received undefined',
      },
      {
        path: ['agents', '0'],
        code: 'unrecognized_keys',
        message: 'Unrecognized key: "model_credential_env"',
        keys: ['model_credential_env'],
      },
    ],
  },
  {
    name: 'an unsupported authentication method',
    config: withAgent({
      kind: 'codex',
      model: 'gpt-5',
      auth: { kind: 'oauth', key_env: 'OPENAI_API_KEY' },
    }),
    fields: [
      {
        path: ['agents', '0', 'auth', 'kind'],
        code: 'invalid_value',
        message:
          'Model execution requires API-key authentication. Use auth: { kind: "api-key", key_env: "PROVIDER_API_KEY" } and explicitly approve paid API usage.',
      },
    ],
  },
  {
    name: 'a secret name that is not a string',
    config: withEnv({
      OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' },
      LINEAR: { secret: 123 },
    }),
    fields: [
      {
        path: ['env', 'LINEAR', 'secret'],
        code: 'invalid_type',
        message: 'Invalid input: expected string, received number',
      },
    ],
  },
  {
    name: 'an empty secret name',
    config: withEnv({
      OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' },
      LINEAR: { secret: '' },
    }),
    fields: [
      {
        path: ['env', 'LINEAR', 'secret'],
        code: 'invalid_format',
        message: 'Invalid string: must match pattern /^[a-z][a-z0-9-]{0,63}$/u',
      },
    ],
  },
  {
    name: 'the removed kind, name and field secret shape',
    config: withEnv({
      OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' },
      LINEAR: { field: 'value', kind: 'secret', name: 'linear' },
    }),
    fields: [
      {
        path: ['env', 'LINEAR', 'secret'],
        code: 'invalid_type',
        message: 'Invalid input: expected string, received undefined',
      },
      {
        path: ['env', 'LINEAR'],
        code: 'unrecognized_keys',
        message: 'Unrecognized keys: "field", "kind", "name"',
        keys: ['field', 'kind', 'name'],
      },
    ],
  },
  {
    name: 'a misspelled secret reference key',
    config: withEnv({
      OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' },
      LINEAR: { secret: 'linear', conection: 'x' },
    }),
    fields: [
      {
        path: ['env', 'LINEAR'],
        code: 'unrecognized_keys',
        message: 'Unrecognized key: "conection"',
        keys: ['conection'],
      },
    ],
  },
  {
    name: 'an unsupported field match source',
    config: fieldExpectationConfig({ requirement_id: 'other', from: 'argz', from_path: [] }),
    fields: [
      {
        path: ['scenarios', '0', 'requirements', '0', 'expect', 'output', '0', 'from'],
        code: 'invalid_value',
        message: 'Invalid option: expected one of "arguments"|"output"',
      },
    ],
  },
  {
    name: 'an internal observation block',
    config: withObservationKind('unsupported'),
    fields: [
      {
        path: ['scenarios', '0'],
        code: 'unrecognized_keys',
        message: 'Unrecognized key: "observation"',
        keys: ['observation'],
      },
    ],
  },
  {
    name: 'a plain-string environment value',
    config: withEnv({ OPENAI_API_KEY: 'OPENAI_API_KEY' }),
    fields: [
      {
        path: ['env', 'OPENAI_API_KEY'],
        code: 'invalid_type',
        message: 'Invalid input: expected object, received string',
      },
    ],
  },
];

test.each(cases)('$name is actionable locally and through the API', async ({ config, fields }) => {
  const local = await rejectedConfig(config);
  expect(local.details).toStrictEqual({
    path: scratchEvalPath(),
    fields,
  });
  expect(
    apiErrorResponse(schemaError(config), 400, 'INVALID_REQUEST', 'request-1', false).error.details,
  ).toStrictEqual({ fields });
});

test('a credential-looking environment name never appears in schema diagnostics', async () => {
  const token = 'ghp_SECRETTOKEN1234567890';
  const config: Record<string, unknown> = {
    ...validConfig(),
    agents: [{ kind: 'codex', model: 'gpt-5', auth: { kind: 'api-key', key_env: token } }],
  };
  delete config['env'];
  const fields = [
    {
      path: ['agents', '0', 'auth'],
      code: 'custom',
      message: 'Declare this variable under env as an environment reference.',
    },
  ];
  const local = await rejectedConfig(config);
  expect(local.details).toStrictEqual({ path: scratchEvalPath(), fields });
  expect(JSON.stringify(local)).not.toContain(token);
  const response = apiErrorResponse(
    schemaError(config),
    400,
    'INVALID_REQUEST',
    'request-1',
    false,
  );
  expect(response.error.details).toStrictEqual({ fields });
  expect(JSON.stringify(response)).not.toContain(token);
});

test('a nested plain union expands to its closest branch', () => {
  const result = nestedUnionSchema.safeParse({ c: 3 });
  if (result.success) {
    throw new Error('Expected the invalid configuration to be rejected.');
  }
  expect(
    apiErrorResponse(result.error, 400, 'INVALID_REQUEST', 'request-1', false).error.details,
  ).toStrictEqual({
    fields: [{ path: ['c'], code: 'invalid_value', message: 'Invalid input: expected 1 | 2' }],
  });
});

test('a merged literal union keeps a shared custom message', () => {
  const result = customLiteralUnionSchema.safeParse(3);
  if (result.success) {
    throw new Error('Expected the invalid configuration to be rejected.');
  }
  expect(
    apiErrorResponse(result.error, 400, 'INVALID_REQUEST', 'request-1', false).error.details,
  ).toStrictEqual({
    fields: [{ path: [], code: 'invalid_value', message: 'Choose a supported number.' }],
  });
});

test('a large issue set is capped below the CLI response budget', () => {
  const env: Record<string, unknown> = {
    OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' },
  };
  for (let index = 0; index < 17; index += 1) {
    env[`K${String(index)}`] = 123;
  }
  const response = apiErrorResponse(
    schemaError(withEnv(env)),
    400,
    'INVALID_REQUEST',
    'request-1',
    false,
  );
  const fields = Array.from({ length: 16 }, (_unused, index) => ({
    path: ['env', `K${String(index)}`],
    code: 'invalid_type',
    message: 'Invalid input: expected object, received number',
  }));
  expect(response.error.details).toStrictEqual({ fields, truncated: true, omitted: 1 });
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(64 * 1024);
});

test('a very large issue set still fits the CLI response budget', () => {
  const env: Record<string, unknown> = {
    OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' },
  };
  for (let index = 0; index < 300; index += 1) {
    env[`K${String(index)}`] = 123;
  }
  const response = apiErrorResponse(
    schemaError(withEnv(env)),
    400,
    'INVALID_REQUEST',
    'request-1',
    false,
  );
  expect(response.error.details).toMatchObject({ truncated: true, omitted: 284 });
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(64 * 1024);
});

test('an unsupported schema_version names the supported version', async () => {
  const fields = [
    {
      path: [],
      code: 'unrecognized_keys',
      message: 'Unrecognized key: "schema_version"',
      keys: ['schema_version'],
    },
  ];
  const local = await rejectedConfig({ ...validConfig(), schema_version: 2 });
  expect(local.details).toStrictEqual({ path: scratchEvalPath(), fields });
});

test('the CLI reports server-owned eval.json fields with the lock-file guidance', async () => {
  const serverOwned = '20000000-0000-4000-8000-000000000001';
  const local = await rejectedConfig({
    ...validConfig(),
    evaluation_id: serverOwned,
    env: {
      OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' },
      LINEAR_TOKEN: {
        secret: 'linear-read',
        id: serverOwned,
        revision: 1,
      },
    },
  });
  expect(local.details?.['path']).toBe(scratchEvalPath());
  expect(local.details?.['fields']).toBeInstanceOf(Array);
  const rendered = JSON.stringify(local.details);
  for (const message of [
    'Remove evaluation_id from eval.json; Malm keeps it in .malm/eval.lock.json.',
    'Remove id and version from secret references in eval.json; Malm keeps them in .malm/eval.lock.json.',
  ]) {
    expect(rendered).toContain(message);
  }
});

test('invalid JSON names the line and column of the syntax error', async () => {
  const path = await newScratchEvalPath();
  await writeFile(path, '{\n  "name": "x",\n  "agents": [,]\n}\n');
  const failure = await readLocalJson(path, evaluationSetupConfigSchema).catch(
    (error: unknown) => error,
  );
  expect(failure).toMatchObject({
    code: 'LOCAL_JSON_INVALID',
    details: { path, line: 3, column: 14 },
  });
});
