import { expect, test } from 'vitest';
import { compare, schemaFields } from '../../.github/scripts/eval-fields/check.ts';
import { schemaNodeSchema } from '../../.github/scripts/eval-fields/check.schema.ts';

const schema = {
  type: 'object',
  properties: {
    $schema: { type: 'string' },
    name: { type: 'string' },
    source: { oneOf: [{ properties: { package: {} } }, { properties: { url: {} } }] },
    env: { type: 'object', additionalProperties: { type: 'object', properties: { kind: {} } } },
    scenarios: { type: 'array', items: { type: 'object', properties: { id: {} } } },
  },
};

test('schemaFields flattens properties, map values and array items', () => {
  expect(schemaFields(schemaNodeSchema.parse(schema))).toStrictEqual([
    '$schema',
    'name',
    'source',
    'source.package',
    'source.url',
    'env',
    'env.*.kind',
    'scenarios',
    'scenarios[].id',
  ]);
});

const documented = schemaFields(schemaNodeSchema.parse(schema));
const scenario = {
  $schema: 'x',
  name: 'a',
  source: { package: 'p' },
  env: { TOKEN: { kind: 'env' } },
  scenarios: [{ id: 'x' }],
};

test('every field covered or listed passes', () => {
  expect(compare(documented, [scenario], ['source.url'])).toStrictEqual({
    newlyUncovered: [],
    staleListed: [],
    unknownListed: [],
  });
});

test('a new uncovered field fails', () => {
  expect(compare([...documented, 'settings.network'], [scenario], ['source.url'])).toStrictEqual({
    newlyUncovered: ['settings.network'],
    staleListed: [],
    unknownListed: [],
  });
});

test('a listed field that a scenario now covers fails', () => {
  expect(compare(documented, [scenario], ['source.url', '$schema', 'env.*.kind'])).toStrictEqual({
    newlyUncovered: [],
    staleListed: ['$schema', 'env.*.kind'],
    unknownListed: [],
  });
});

test('a listed field the docs no longer document fails', () => {
  expect(compare(documented, [scenario], ['source.url', 'gone.field'])).toStrictEqual({
    newlyUncovered: [],
    staleListed: [],
    unknownListed: ['gone.field'],
  });
});
