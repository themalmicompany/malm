import { expect, test } from 'vitest';
import { readFile } from 'node:fs/promises';
import { isJsonObject, parseJson, zodIssueDetails } from '@malm/contracts';
import {
  authoringConnectionPinError,
  evaluationAuthoringJsonSchema,
  evalConfigSchema,
  mtestEvalConfigSchema,
  evaluationResultsArtifactSchema,
  evaluationSetupConfigSchema,
  hostedEvalConfigSchema,
} from '@malm/eval-contracts';
import { evaluationStarter } from '../../../apps/cli/src/api-client/evals/setup/starter.ts';

const assignedEvaluationId = '20000000-0000-4000-8000-000000000001';

test('authoring output becomes a valid stored configuration once Malm assigns its id', async () => {
  const fixture: unknown = JSON.parse(await readFile('tests/support/context7-smoke.json', 'utf8'));
  for (const input of [evaluationStarter, fixture]) {
    const authored = evaluationSetupConfigSchema.parse(input);
    const stored = { ...authored, evaluation_id: assignedEvaluationId };
    expect(evalConfigSchema.parse(stored)).toStrictEqual(stored);
    expect(hostedEvalConfigSchema.parse(stored)).toStrictEqual(stored);
  }
});

test('a company without a logo is valid authoring, storage and results', async () => {
  const config = parseJson(await readFile('tests/support/context7-smoke.json', 'utf8'));
  expect.assert(isJsonObject(config));
  const company = config['company'];
  expect.assert(isJsonObject(company));
  delete company['logo_url'];

  const authored = evaluationSetupConfigSchema.parse(config);
  const stored = { ...authored, evaluation_id: assignedEvaluationId };
  expect(evalConfigSchema.parse(stored)).toStrictEqual(stored);
  expect(hostedEvalConfigSchema.parse(stored)).toStrictEqual(stored);
  expect(evaluationStarter.company).not.toHaveProperty('logo_url');

  const artifact = parseJson(
    await readFile('fixtures/results-interruptions/retained-api-key-results.json', 'utf8'),
  );
  expect.assert(isJsonObject(artifact));
  const execution = artifact['execution'];
  expect.assert(isJsonObject(execution));
  execution['company'] = company;
  expect(evaluationResultsArtifactSchema.parse(artifact)).toStrictEqual(artifact);
});

test('an authored eval.json with preparation.files is rejected as an unknown key', () => {
  const scenario = evaluationStarter.scenarios[0];
  const result = evaluationSetupConfigSchema.safeParse({
    ...evaluationStarter,
    scenarios: [{ ...scenario, preparation: { files: 'inputs' } }],
  });
  expect.assert(!result.success);
  expect(result.error.issues).toContainEqual(
    expect.objectContaining({
      code: 'unrecognized_keys',
      message: 'Unrecognized key: "files"',
      path: ['scenarios', 0, 'preparation'],
      keys: ['files'],
    }),
  );
});

test('an authored eval.json carrying server-owned fields is rejected with a pointer to the lock file', () => {
  const withId = evaluationSetupConfigSchema.safeParse({
    ...evaluationStarter,
    evaluation_id: assignedEvaluationId,
  });
  expect.assert(!withId.success);
  expect(withId.error.issues).toContainEqual(
    expect.objectContaining({
      path: ['evaluation_id'],
      message: 'Remove evaluation_id from eval.json; Malm keeps it in .malm/eval.lock.json.',
    }),
  );

  const withPins = evaluationSetupConfigSchema.safeParse({
    ...evaluationStarter,
    env: {
      ...evaluationStarter.env,
      EXAMPLE_KEY: {
        kind: 'connection',
        name: 'example-conn',
        field: 'api_key',
        id: '20000000-0000-4000-8000-000000000003',
        version: 1,
      },
    },
  });
  expect.assert(!withPins.success);
  expect(zodIssueDetails(withPins.error.issues)).toStrictEqual({
    fields: [
      {
        path: ['env', 'EXAMPLE_KEY', 'id'],
        code: 'invalid_type',
        message: authoringConnectionPinError,
      },
      {
        path: ['env', 'EXAMPLE_KEY', 'version'],
        code: 'invalid_type',
        message: authoringConnectionPinError,
      },
    ],
  });
});

test('the published authoring schema omits internal, vendor and placeholder surfaces', () => {
  const schema = evaluationAuthoringJsonSchema();
  const properties = schema['properties'];
  expect.assert(isJsonObject(properties));
  const company = properties['company'];
  expect.assert(isJsonObject(company));
  const required = company['required'];
  expect.assert(Array.isArray(required));
  const exported = JSON.stringify(schema);
  for (const removed of [
    'local-project',
    'local-directory',
    'npm-archive',
    'git-repository',
    'model_credential_env',
  ]) {
    expect(exported, removed).not.toContain(removed);
  }
  for (const hidden of ['linear_mtest_update', 'linear-observation', 'Tavily', 'tavily', 'MTEST']) {
    expect(exported, hidden).not.toContain(hidden);
  }
  expect(required).not.toContain('logo_url');
  for (const refused of ['go', 'cargo']) {
    expect(exported, refused).not.toContain(`"const": "${refused}"`);
  }
  for (const supported of ['npm', 'pypi', 'local', 'download']) {
    expect(exported, supported).toContain(supported);
  }
});

test('internal MTEST observation configurations parse at storage and reject at the public surface', async () => {
  const config = parseJson(await readFile('tests/support/context7-smoke.json', 'utf8'));
  expect.assert(isJsonObject(config));
  const scenarios = config['scenarios'];
  expect.assert(Array.isArray(scenarios));
  const scenario = scenarios[0];
  expect.assert(isJsonObject(scenario));
  const requirements = scenario['requirements'];
  expect.assert(Array.isArray(requirements));
  const observed = {
    ...config,
    evaluation_id: 'internal-fixture',
    scenarios: [
      {
        ...scenario,
        requirements: [...requirements, { id: 'protected-fields', kind: 'linear-observation' }],
        observation: {
          kind: 'linear_mtest_update',
          read_connection: { kind: 'connection', name: 'linear-read', field: 'api_token' },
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
  };

  const publicConfig = evaluationSetupConfigSchema.safeParse(observed);
  expect.assert(!publicConfig.success);
  expect(publicConfig.error.issues).toContainEqual(
    expect.objectContaining({
      code: 'unrecognized_keys',
      keys: ['observation'],
      path: ['scenarios', 0],
    }),
  );
  expect(evalConfigSchema.safeParse(observed).success).toStrictEqual(false);
  expect(mtestEvalConfigSchema.parse(observed)).toStrictEqual(observed);
  expect(hostedEvalConfigSchema.parse(observed)).toStrictEqual(observed);
});
