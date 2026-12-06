import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { is } from 'drizzle-orm';
import { PgCustomColumn, PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, test } from 'vitest';

import * as next from '../../apps/api/src/evals/database/tables/index.ts';
import { api } from '../../apps/api/src/evals/database/tables/roles.ts';

const nextDirectory = fileURLToPath(
  new URL('../../apps/api/src/evals/database/tables/', import.meta.url),
);
const importedSchemaFiles = [
  fileURLToPath(
    new URL('../../apps/api/src/evals/executions/controller/ownership.schema.ts', import.meta.url),
  ),
  fileURLToPath(
    new URL('../../apps/api/src/evals/model-gateway/prices.schema.ts', import.meta.url),
  ),
  fileURLToPath(
    new URL('../../apps/api/src/evals/model-gateway/gateway.schema.ts', import.meta.url),
  ),
  fileURLToPath(
    new URL(
      '../../packages/eval-contracts/src/config/eval-requirements.schema.ts',
      import.meta.url,
    ),
  ),
  fileURLToPath(
    new URL('../../packages/eval-contracts/src/platform/checkpoint.schema.ts', import.meta.url),
  ),
  fileURLToPath(
    new URL(
      '../../packages/eval-contracts/src/platform/controller/runtime.schema.ts',
      import.meta.url,
    ),
  ),
];

// Read the module as unknown values first: a table with `.enableRLS()` has an
// `Omit<PgTableWithColumns<...>>` type that does not satisfy `PgTable<TableConfig>`.
const exported: unknown[] = Object.values(next);
const tables = exported.flatMap((value) => (is(value, PgTable) ? [getTableConfig(value)] : []));
const malmTables = tables.filter((table) => table.schema === 'malm');

/** A column is JSON-typed only through `typedJson`; a bare `jsonb()` column is not. */
const jsonColumns = tables.flatMap((table) =>
  table.columns
    .filter((column) => column.getSQLType() === 'jsonb')
    .map((column) => ({ table, column })),
);

describe('typed JSON columns', () => {
  test('every jsonb column is declared with typedJson', () => {
    expect(jsonColumns.length).toBeGreaterThan(0);
    const untyped = jsonColumns
      .filter(({ column }) => !is(column, PgCustomColumn))
      .map(({ table, column }) => `${table.name}.${column.name}`);
    expect(untyped).toStrictEqual([]);
  });

  test('names the table and column when a stored JSON value fails validation', () => {
    const destinations = jsonColumns.find(
      ({ table, column }) => table.name === 'connections' && column.name === 'destinations',
    )?.column;
    expect(destinations).toBeDefined();
    expect(() => destinations?.mapFromDriverValue(null)).toThrow(
      'Invalid JSON value in connections.destinations',
    );
  });

  test('scans table and reused schemas for untyped JSON', async () => {
    const files = (await readdir(nextDirectory)).filter((file) => file.endsWith('.ts'));
    expect(files).toContain('index.ts');
    const offenders: string[] = [];
    for (const file of [
      ...files.map((name) => join(nextDirectory, name)),
      ...importedSchemaFiles,
    ]) {
      const source = await readFile(file, 'utf8');
      const patterns: Array<[string, RegExp]> = [
        ['JsonValue', /\bJsonValue\b/u],
        ['jsonb()', /\bjsonb\s*\(/u],
        ['z.json()', /\bz(?:od)?\.json\s*\(/u],
        ['z.unknown()', /\bz(?:od)?\.unknown\s*\(/u],
      ];
      for (const [label, pattern] of patterns) {
        if (pattern.test(source)) {
          offenders.push(`${file.slice(file.search(/\/(apps|packages)\//u))} uses ${label}`);
        }
      }
    }
    expect(offenders).toStrictEqual([
      '/apps/api/src/evals/executions/controller/ownership.schema.ts uses z.json()',
      '/apps/api/src/evals/model-gateway/prices.schema.ts uses z.json()',
      '/apps/api/src/evals/model-gateway/prices.schema.ts uses z.unknown()',
      '/apps/api/src/evals/model-gateway/gateway.schema.ts uses z.json()',
      '/packages/eval-contracts/src/config/eval-requirements.schema.ts uses z.json()',
      '/packages/eval-contracts/src/platform/checkpoint.schema.ts uses z.json()',
      '/packages/eval-contracts/src/platform/controller/runtime.schema.ts uses z.json()',
    ]);
  });
});

describe('row level security', () => {
  test('every malm table enables RLS and every tenant table has the API policy', () => {
    expect(malmTables.length).toBeGreaterThan(0);
    // The price catalog is global reference data: it holds no tenant rows.
    const globalTables = new Set(['model_prices', 'model_price_syncs']);
    // The API has no grant on these tables, so it must not carry a policy for them.
    const noApiAccess = new Set(['report_timings', 'model_grants']);
    const missingRls = malmTables
      .filter((table) => !globalTables.has(table.name))
      .filter((table) => !table.enableRLS)
      .map((table) => table.name);
    expect(missingRls).toStrictEqual([]);

    const missingTenantPolicy = malmTables
      .filter((table) => table.columns.some((column) => column.name === 'org_id'))
      .filter((table) => !noApiAccess.has(table.name))
      .filter(
        (table) =>
          !table.policies.some((policy) => policy.name.endsWith('_tenant') && policy.to === api),
      )
      .map((table) => table.name);
    expect(missingTenantPolicy).toStrictEqual([]);
  });
});
