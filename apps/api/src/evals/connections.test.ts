import { expect, test } from 'vitest';
import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { mtestEvalConfigSchema } from '@malm/eval-contracts';
import { openDatabase, type Transaction } from '../database/connection.ts';
import { readExecutionConnections, validateConnectionPins } from './connections.ts';

const id = '20000000-0000-4000-8000-000000000003';
const orgId = '20000000-0000-4000-8000-000000000001';
const config = mtestEvalConfigSchema.parse({
  name: 'Fixture evaluation',
  evaluation_id: 'fixture-evaluation',
  company: {
    id: 'malm',
    name: 'Malm',
    logo_url: 'https://example.invalid/logo.svg',
    product: { id: 'mtest', name: 'MTEST' },
  },
  source: { kind: 'npm', package: 'docs', version: '1.0.0' },
  interface: { kind: 'plugin', commands: ['example'] },
  env: {
    MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' },
    EXAMPLE_TOKEN: { kind: 'connection', name: 'example', field: 'value', id, revision: 1 },
  },
  agents: [{ kind: 'codex', model: 'gpt-5.5', auth: { kind: 'api-key', key_env: 'MODEL_KEY' } }],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'one',
      prompt: 'Do the task.',
      requirements: [
        {
          id: 'help',
          kind: 'cli',
          match: { any_of: [{ prefix: ['example', '--help'] }] },
          expect: { exit_code: 0 },
        },
      ],
    },
  ],
});

/** A transaction whose every query returns the pinned connection row with this use. */
const withRow = async (use: string, work: (tx: Transaction) => Promise<unknown>) => {
  const database = openDatabase('postgresql://fixture@127.0.0.1:1/malm');
  const dialect = new PgDialect();
  const tx: Transaction = new NodePgTransaction(
    dialect,
    new NodePgSession(database.$client, dialect, undefined),
    undefined,
  );
  // Columns in table order: id, org_id, name, use, revision, kind, auth, destinations,
  // encrypted_token, key_id, status, check_status, checked_at, created_at, updated_at.
  Object.defineProperty(database.$client, 'query', {
    value: () =>
      Promise.resolve({
        rows: [
          [
            id,
            orgId,
            'example',
            use,
            1,
            'static',
            { type: 'static', fields: ['value'] },
            ['https://api.example.com'],
            'ciphertext',
            'fixture',
            'active',
            'not-checked',
            null,
            new Date(),
            new Date(),
          ],
        ],
      }),
  });
  try {
    return await work(tx);
  } finally {
    await database.$client.end();
  }
};

test.each(['model', 'sandbox'])('eval setup refuses a pinned %s connection', async (use) => {
  await expect(withRow(use, (tx) => validateConnectionPins(tx, orgId, config))).rejects.toThrow(
    expect.objectContaining({
      status: 409,
      code: 'CONNECTION_USE_NOT_ALLOWED',
      message: `Connection example has use ${use}. eval.json may reference only trial connections.`,
      hint: 'Add a trial connection with malm connections add --use trial, reference it in eval.json, then rerun eval setup.',
    }),
  );
});

test('eval setup accepts a pinned trial connection', async () => {
  await expect(
    withRow('trial', (tx) => validateConnectionPins(tx, orgId, config)),
  ).resolves.toBeUndefined();
});

test.each(['model', 'sandbox'])(
  'trial delivery refuses a pinned reference that resolves to a %s connection',
  async (use) => {
    for (const purpose of ['runtime', 'redaction'] as const) {
      await expect(
        withRow(use, (tx) => readExecutionConnections(tx, { orgId, config, purpose })),
      ).rejects.toThrow(expect.objectContaining({ code: 'CONNECTION_USE_NOT_ALLOWED' }));
    }
  },
);

test('trial delivery reads a pinned trial connection', async () => {
  const rows = await withRow('trial', (tx) => readExecutionConnections(tx, { orgId, config }));
  expect(rows).toMatchObject([{ id, name: 'example', use: 'trial' }]);
});
