import { expect, test } from 'vitest';
import { compare, schemaFields } from '../../.github/scripts/eval-fields/check.ts';
import { schemaNodeSchema } from '../../.github/scripts/eval-fields/check.schema.ts';

const schema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    env: { type: 'object', additionalProperties: { type: 'object', properties: { kind: {} } } },
    scenarios: { type: 'array', items: { type: 'object', properties: { id: {} } } },
  },
};

test('schemaFields flattens properties, map values and array items', () => {
  expect(schemaFields(schemaNodeSchema.parse(schema))).toStrictEqual([
    'name',
    'env',
    'env.*.kind',
    'scenarios',
    'scenarios[].id',
  ]);
});

const documented = schemaFields(schemaNodeSchema.parse(schema));
const scenario = { name: 'a', env: { TOKEN: { kind: 'env' } }, scenarios: [{ id: 'x' }] };

test('every field covered or listed passes', () => {
  expect(compare(documented, [scenario], [])).toStrictEqual({
    newlyUncovered: [],
    staleListed: [],
    unknownListed: [],
  });
});

test('a new uncovered field fails', () => {
  const result = compare([...documented, 'settings.network'], [scenario], []);
  expect(result.newlyUncovered).toStrictEqual(['settings.network']);
});

test('a listed field that a scenario now covers fails', () => {
  const result = compare(documented, [scenario], ['scenarios[].id']);
  expect(result.staleListed).toStrictEqual(['scenarios[].id']);
});

test('a listed field the docs no longer document fails', () => {
  const result = compare(documented, [scenario], ['gone.field']);
  expect(result.unknownListed).toStrictEqual(['gone.field']);
});
