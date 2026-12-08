// Every eval.json field the docs schema documents must appear in a canary or malm-on-malm
// scenario, or sit in uncovered.json. That list may only shrink.
// Usage: node --experimental-strip-types .github/scripts/eval-fields/check.ts
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from '@malm/contracts';
import { scenarioSchema, schemaNodeSchema, uncoveredSchema } from './check.schema.ts';
import type { Scenario, SchemaNode } from './check.schema.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const schemaPath = 'docs/site/schemas/eval/v1.json';
const uncoveredPath = '.github/scripts/eval-fields/uncovered.json';
const scenarioRoots = ['tests/acceptance/canary/evals', 'tests/acceptance/malm-on-malm'] as const;

// Field paths use `[]` for array items and `*` for map keys.
export const schemaFields = (schema: SchemaNode, path = ''): string[] => {
  const named = Object.entries(schema.properties ?? {}).flatMap(([key, child]) => {
    const childPath = path === '' ? key : `${path}.${key}`;
    return [childPath, ...schemaFields(child, childPath)];
  });
  const nested = [
    ...(typeof schema.additionalProperties === 'object'
      ? schemaFields(schema.additionalProperties, `${path}.*`)
      : []),
    ...(schema.items === undefined ? [] : schemaFields(schema.items, `${path}[]`)),
    ...[...(schema.oneOf ?? []), ...(schema.anyOf ?? [])].flatMap((branch) =>
      schemaFields(branch, path),
    ),
  ];
  return [...new Set([...named, ...nested])];
};

export const instancePaths = (value: Scenario, path = ''): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap((item) => instancePaths(item, `${path}[]`));
  }
  if (typeof value !== 'object' || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([key, child]) => {
    const childPath = path === '' ? key : `${path}.${key}`;
    return [childPath, ...instancePaths(child, childPath)];
  });
};

const matches = (field: string, used: ReadonlySet<string>): boolean => {
  const pattern = new RegExp(
    `^${field.replaceAll(/[$.[\]]/gu, String.raw`\$&`).replaceAll(String.raw`\.*`, String.raw`\.[^.[]+`)}$`,
    'u',
  );
  return [...used].some((path) => pattern.test(path));
};

export const compare = (
  documented: readonly string[],
  scenarios: readonly Scenario[],
  uncovered: readonly string[],
): { newlyUncovered: string[]; staleListed: string[]; unknownListed: string[] } => {
  const used = new Set(scenarios.flatMap((scenario) => instancePaths(scenario)));
  const listed = new Set(uncovered);
  return {
    newlyUncovered: documented.filter((field) => !matches(field, used) && !listed.has(field)),
    staleListed: uncovered.filter((field) => matches(field, used)),
    unknownListed: uncovered.filter((field) => !documented.includes(field)),
  };
};

export const main = (): number => {
  const read = (path: string): unknown => parseJson(readFileSync(join(repoRoot, path), 'utf8'));
  const readScenario = (path: string): Scenario => scenarioSchema.parse(read(path));
  const scenarioFiles = execFileSync('git', ['ls-files', '--', ...scenarioRoots], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((path) => path.endsWith('/eval.json'));
  if (scenarioFiles.length === 0) {
    console.error('Eval fields: no scenario eval.json found. Run from the repository root.');
    return 1;
  }
  const result = compare(
    schemaFields(schemaNodeSchema.parse(read(schemaPath))),
    scenarioFiles.map(readScenario),
    uncoveredSchema.parse(read(uncoveredPath)),
  );
  const problems: Array<[string, string[]]> = [
    [
      'Documented eval.json field(s) no scenario uses; add a scenario field, never grow the list',
      result.newlyUncovered,
    ],
    [`Field(s) now covered; remove them from ${uncoveredPath}`, result.staleListed],
    [
      `Field(s) in ${uncoveredPath} that the docs schema no longer documents; remove them`,
      result.unknownListed,
    ],
  ];
  const failed = problems.filter(([, fields]) => fields.length > 0);
  for (const [message, fields] of failed) {
    console.error(`${message}:\n${fields.join('\n')}`);
  }
  if (failed.length === 0) {
    console.log('Eval fields: every documented field is covered or listed as uncovered.');
  }
  return failed.length === 0 ? 0 : 1;
};

if (import.meta.main) {
  process.exitCode = main();
}
