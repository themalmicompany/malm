import { expect, test } from 'vitest';
import { isJsonObject, parseJson } from '@malm/contracts';
import {
  evalConfigSchema,
  evaluationSetupConfigSchema,
  hostedEvalConfigSchema,
} from '@malm/eval-contracts';
import { config } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import {
  evaluationStarter,
  evaluationStarterJson,
} from '../../../apps/cli/src/api-client/evals/setup/starter.ts';

test('a retained stored configuration still parses unchanged', () => {
  expect(evalConfigSchema.parse(config)).toStrictEqual(config);
  expect(hostedEvalConfigSchema.parse(config)).toStrictEqual(config);
});

test('the generated starter declares the canonical authoring schema', () => {
  const generated = parseJson(evaluationStarterJson);
  expect.assert(isJsonObject(generated));
  expect(Object.keys(generated)[0]).toBe('$schema');
  expect(generated).toStrictEqual(evaluationStarter);
  expect(generated).toMatchObject({
    $schema: 'https://docs.malmhq.com/schemas/eval/v1.json',
  });
  expect(generated).not.toHaveProperty('schema_version');
});

test('setup strips schema markers and accepts a local editor schema reference', () => {
  const stored = evaluationSetupConfigSchema.parse(parseJson(evaluationStarterJson));
  expect(stored).not.toHaveProperty('$schema');
  expect(
    evaluationSetupConfigSchema.parse({
      ...evaluationStarter,
      $schema: './.agents/skills/malm-eval-setup/references/eval-config.schema.json',
    }),
  ).toStrictEqual(stored);
});
