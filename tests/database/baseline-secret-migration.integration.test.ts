import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, test } from 'vitest';
import { type Database } from '../../apps/api/src/database/connection.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { id, useBaselineDatabase } from './baseline.fixture.ts';

describe.skipIf(!dbUrl)('migration 0012 on the seeded baseline', () => {
  const database = useBaselineDatabase();
  let admin: Database;
  beforeAll(() => {
    expect.assert(database.admin);
    admin = database.admin;
  });

  test('migration 0012 removes secrets and rewrites stored secret references', async () => {
    const reference = { id: id(901), revision: 2 };
    const config = {
      name: 'Old secret shape',
      env: {
        MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' },
        TOKEN: { kind: 'secret', name: 'example-api', field: 'value', ...reference },
        LEGACY: { kind: 'connection', name: 'legacy-api', field: 'token' },
      },
      scenarios: [
        { id: 'plain' },
        {
          id: 'observed',
          observation: {
            kind: 'linear_mtest_update',
            read_secret: { kind: 'secret', name: 'linear-read', field: 'read_token' },
          },
        },
      ],
    };
    const migration = await readFile(
      new URL('../../apps/api/migrations-next/0012_one_value_per_secret.sql', import.meta.url),
      'utf8',
    );
    const client = await admin.$client.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE malm.evaluations SET config=$1::jsonb WHERE id=$2::uuid', [
        JSON.stringify(config),
        id(102),
      ]);
      await client.query(migration);
      const evaluation = await client.query(
        'SELECT config FROM malm.evaluations WHERE id=$1::uuid',
        [id(102)],
      );
      const remaining = await client.query('SELECT count(*)::int AS count FROM malm.secrets');
      const untouched = await client.query(
        'SELECT config FROM malm.evaluations WHERE id=$1::uuid',
        [id(202)],
      );
      expect({
        rewritten: evaluation.rows,
        secrets: remaining.rows,
        untouched: untouched.rows,
      }).toStrictEqual({
        rewritten: [
          {
            config: {
              name: 'Old secret shape',
              env: {
                MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' },
                TOKEN: { secret: 'example-api' },
                LEGACY: { secret: 'legacy-api' },
              },
              scenarios: [
                { id: 'plain' },
                {
                  id: 'observed',
                  observation: {
                    kind: 'linear_mtest_update',
                    read_secret: { secret: 'linear-read' },
                  },
                },
              ],
            },
          },
        ],
        secrets: [{ count: 0 }],
        untouched: [{ config: { name: 'Baseline evaluation' } }],
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
