import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { applyOrganizationAction } from './apply.ts';
import { lifecycleConfigSchema } from './lifecycle.schema.ts';
import { inOrganization } from '../../database/client.ts';
import { migrate } from '../../database/migrate.ts';
import { openDatabase, type Transaction } from '../../database/connection.ts';

const dbUrl = process.env['MALM_TEST_DATABASE_URL'];
const fixtureUrl = 'postgresql://fixture.invalid/malm';
const suffix = uuid().slice(0, 8);
const databaseName = `malm_lifecycle_${suffix}`;

type Enrollment = {
  id: string;
  status: 'active' | 'suspended';
};

let db: ReturnType<typeof openDatabase> | undefined;
const enrolled: string[] = [];

const fixture = () => {
  if (!db) {
    throw new Error('Lifecycle fixture did not start.');
  }
  return db;
};

/** One organization is its Better Auth row and its product row with the same id. */
const enroll = async (enrollment: Enrollment) => {
  await fixture().execute(
    sql`INSERT INTO auth.organization(id,name,slug,created_at)
      VALUES(${enrollment.id},${`Found233b ${suffix}`},${`found233b-${suffix}-${enrollment.id}`},now())`,
  );
  await fixture().execute(
    sql`INSERT INTO malm.organizations(id,status) VALUES(${enrollment.id},${enrollment.status})`,
  );
  enrolled.push(enrollment.id);
  return enrollment;
};

const read = async (id: string) => {
  const result = await fixture().execute(
    sql`SELECT id,status FROM malm.organizations WHERE id=${id}::uuid`,
  );
  return result.rows[0];
};

beforeAll(async () => {
  if (!dbUrl) {
    return;
  }
  const server = openDatabase(dbUrl);
  try {
    await server.execute(sql`CREATE DATABASE ${sql.identifier(databaseName)}`);
  } finally {
    await server.$client.end();
  }
  const target = new URL(dbUrl);
  target.pathname = `/${databaseName}`;
  const url = target.toString();
  const bootstrap = openDatabase(url);
  try {
    await bootstrap.execute(
      sql`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
    );
  } finally {
    await bootstrap.$client.end();
  }
  await migrate(url);
  db = openDatabase(url);
});

afterAll(async () => {
  try {
    for (const id of enrolled) {
      await db?.execute(sql`DELETE FROM auth.organization WHERE id=${id}::uuid`);
    }
  } finally {
    await db?.$client.end();
    if (dbUrl) {
      const server = openDatabase(dbUrl);
      try {
        await server.execute(
          sql`DROP DATABASE IF EXISTS ${sql.identifier(databaseName)} WITH (FORCE)`,
        );
      } finally {
        await server.$client.end();
      }
    }
  }
});

test('suspend and resume parse with an organization id', () => {
  const orgId = '00000000-0000-4000-8000-000000000001';
  for (const action of ['suspend', 'resume'] as const) {
    const config = lifecycleConfigSchema.parse({
      POLICY_DATABASE_URL: fixtureUrl,
      ORG_ID: orgId,
      ORGANIZATION_ACTION: action,
    });
    expect(config.ORG_ID).toBe(orgId);
    expect(config.ORGANIZATION_ACTION).toBe(action);
  }
});

test.each(['watch', 'reconcile'] as const)(
  'rejects an invalid organization action %s before database access',
  (action) => {
    const result = spawnSync(
      process.execPath,
      ['--experimental-strip-types', fileURLToPath(new URL('./main.ts', import.meta.url))],
      {
        encoding: 'utf8',
        env: {
          POLICY_DATABASE_URL: fixtureUrl,
          ORGANIZATION_ACTION: action,
        },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ORGANIZATION_ACTION');
  },
);

test('a missing ORG_ID is refused before database access', () => {
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', fileURLToPath(new URL('./main.ts', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        POLICY_DATABASE_URL: fixtureUrl,
        ORGANIZATION_ACTION: 'suspend',
      },
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('ORG_ID');
});

test.each([
  { action: 'suspend', status: 'suspended' },
  { action: 'resume', status: 'active' },
] as const)('operator $action persists the status by organization id', async (input) => {
  const orgId = '00000000-0000-4000-8000-000000000001';
  const projected = { id: orgId, status: input.status };
  const dialect = new PgDialect();
  const query = vi
    .fn<(statement: { text: string }, params: unknown[]) => Promise<{ rows: unknown[] }>>()
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [projected] });
  const pool = openDatabase(fixtureUrl);
  onTestFinished(() => pool.$client.end());
  Object.assign(pool.$client, { query });
  const client: Transaction = new NodePgTransaction(
    dialect,
    new NodePgSession(pool.$client, dialect, undefined),
    undefined,
  );
  vi.spyOn(pool, 'transaction').mockImplementation(async (work) => work(client));

  expect(await applyOrganizationAction(pool, orgId, input.action)).toStrictEqual(projected);
  const statements = query.mock.calls.map(([statement, params]) => ({
    query: statement.text.replace(/\s+/gu, ' '),
    params,
  }));
  expect(statements).toStrictEqual([
    { query: "SET LOCAL lock_timeout='1s'", params: [] },
    { query: "SELECT set_config('malm.org_id', $1, true)", params: [orgId] },
    {
      query:
        'UPDATE malm.organizations SET status=$1, updated_at=now() WHERE id=$2::uuid RETURNING id,status',
      params: [input.status, orgId],
    },
  ]);
});

test.skipIf(!dbUrl)('suspend records the status and the API refuses admission', async () => {
  const row = await enroll({ id: uuid(), status: 'active' });
  const result = await applyOrganizationAction(fixture(), row.id, 'suspend');
  expect(result).toStrictEqual({ id: row.id, status: 'suspended' });
  expect(await read(row.id)).toStrictEqual({ id: row.id, status: 'suspended' });
  await expect(
    inOrganization(
      fixture(),
      { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: row.id },
      (_tx, organization) => Promise.resolve(organization.id),
    ),
  ).rejects.toMatchObject({ code: 'ORG_SUSPENDED' });
});

test.skipIf(!dbUrl)('resume restores the organization and admission', async () => {
  const row = await enroll({ id: uuid(), status: 'suspended' });
  const result = await applyOrganizationAction(fixture(), row.id, 'resume');
  expect(result).toStrictEqual({ id: row.id, status: 'active' });
  expect(await read(row.id)).toStrictEqual({ id: row.id, status: 'active' });
  const admitted = await inOrganization(
    fixture(),
    { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: row.id },
    (_tx, organization) => Promise.resolve(organization.id),
  );
  expect(admitted).toBe(row.id);
});

test.skipIf(!dbUrl)('an unknown organization is refused without changes', async () => {
  await expect(applyOrganizationAction(fixture(), uuid(), 'suspend')).rejects.toThrow(
    'Organization is not enrolled.',
  );
});
