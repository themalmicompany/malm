import { afterAll, beforeAll, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { openDatabase, type Transaction } from '../../apps/api/src/database/connection.ts';
import { connections } from '../../apps/api/src/evals/database/tables/connections.ts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { connectionCipher } from '../../apps/api/src/connections/encryption.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
export const orgA = uuid(),
  orgB = uuid(),
  id = uuid();
export const destinations = ['https://api.example.com'];
export const auth = { type: 'static' as const, fields: ['api_key'] };
const keyring = { active: 'test', keys: { test: 'ab'.repeat(32) } };
export const cipher = connectionCipher(keyring);
export const token = 'synthetic-project-token-never-public';
const apiLogs: string[] = [];
let db: ReturnType<typeof openDatabase> | undefined;
let runtime: ReturnType<typeof openDatabase> | undefined;
let controller: ReturnType<typeof openDatabase> | undefined;
let servers: Awaited<ReturnType<typeof buildServers>> | undefined;
let origin: string;
type ConnectionSuite = {
  db: ReturnType<typeof openDatabase>;
  runtime: ReturnType<typeof openDatabase>;
  controller: ReturnType<typeof openDatabase> | undefined;
  servers: Awaited<ReturnType<typeof buildServers>>;
  origin: string;
  url: string;
};
export const fixture = (): ConnectionSuite => {
  if (!db || !runtime || !servers) {
    throw new Error('Connection fixture did not start.');
  }
  return { db, runtime, controller, servers, origin, url };
};
/** The production shape: provider HTTP runs between two tenant transactions. */
export const tenantFor =
  (scope: ReturnType<typeof openDatabase>, principal: Parameters<typeof inOrganization>[1]) =>
  <T>(work: (tx: Transaction, org: { id: string }) => Promise<T>) =>
    inOrganization(scope, principal, work, true);
export const headers = { authorization: 'Bearer malm_synthetic-a' };

const startConnectionSuite = async () => {
  suiteDatabase = await createSuiteDatabase('connections');
  url = suiteDatabase.url;
  db = openDatabase(url);
  await db.execute(
    sql`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
  );
  const password = decodeURIComponent(new URL(url).password);
  await migrate(url);
  for (const name of ['malm_api', 'malm_operator', 'malm_controller']) {
    const role = await db.execute<{ statement: string }>(
      sql`SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', ${name}::text, ${password}::text) AS statement`,
    );
    const statement = role.rows[0];
    expect.assert(statement);
    await db.execute(sql.raw(statement.statement));
  }
  const runtimeUrl = new URL(url);
  runtimeUrl.username = 'malm_api';
  runtime = openDatabase(runtimeUrl.href);
  runtimeUrl.username = 'malm_controller';
  controller = openDatabase(runtimeUrl.href);
  await enrollOrganization(db, orgA, 'Test A');
  await enrollOrganization(db, orgB, 'Test B');
  servers = await buildServers({
    ...unusedBuiltIn,
    pool: runtime,
    verifyBuiltInApiKey: (key) =>
      Promise.resolve({
        actor: { kind: 'api-key', id: key.replace(/^malm_/u, '') },
        org_id: key.endsWith('synthetic-a') ? orgA : orgB,
      }),
    builtInCli: {
      verify: (token) =>
        Promise.resolve({
          actor: { kind: 'user', id: token.replace(/^mcli_at_/u, '') },
          org_id: orgA,
          oauth_role: 'org:member',
        }),
      userIdentity: () => Promise.resolve({ email: 'member@example.test' }),
      requireAdmin: () => Promise.resolve(),
    },
    connections: connectionCipher({ active: 'test', keys: { test: 'ab'.repeat(32) } }),
    connectionRedirectUri: 'https://api.example.com/v1/connections/oauth/callback',
    logger: { stream: { write: (line: string) => apiLogs.push(line) } },
  });
  origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
};

const dropOrganizations = async (owner: ReturnType<typeof openDatabase>) => {
  await owner.delete(connections).where(sql`org_id IN (${orgA},${orgB})`);
  await owner.execute(sql`DELETE FROM malm.organizations WHERE id IN (${orgA},${orgB})`);
  await owner.$client.end();
};

const stopConnectionSuite = async () => {
  await servers?.publicApi.close();
  await servers?.privateApi.close();
  await servers?.telemetry.shutdown();
  if (db) {
    await dropOrganizations(db);
  }
  await runtime?.$client.end();
  await controller?.$client.end();
  await suiteDatabase?.drop();
};

/** Starts the shared API, runtime and controller pools for a Connection suite on real PostgreSQL. */
export const useConnectionSuite = () => {
  beforeAll(async () => {
    if (dbUrl) {
      await startConnectionSuite();
    }
  });
  afterAll(async () => {
    if (dbUrl) {
      await stopConnectionSuite();
    }
  });
};
