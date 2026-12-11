import { Readable } from 'node:stream';
import { ApiError, connectionAuthSchema } from '@malm/contracts';
import { openDatabase, type Transaction } from '../database/connection.ts';
import { DrizzleQueryError } from 'drizzle-orm';
import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, test, vi } from 'vitest';
import type { connections } from '../evals/database/tables/connections.ts';
import { connectionCipher, readCredentialsPayload } from './encryption.ts';
import { connectionOAuth } from './oauth.ts';

const provider = vi.hoisted(() => vi.fn());
vi.mock(import('@malm/http-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  createHttpClient: () => provider,
}));
vi.mock('@malm/http-client/public-destination', () => ({
  resolvePublicDestination: () => Promise.resolve({ address: '192.0.2.1', family: 4 }),
}));

const org = { id: '20000000-0000-4000-8000-000000000001' };
const id = '20000000-0000-4000-8000-000000000002';
const issuer = 'https://oauth.example.com';
const redirectUri = 'https://api.example.com/v1/connections/oauth/callback';
const cipher = connectionCipher({ active: 'fixture', keys: { fixture: '11'.repeat(32) } });

const fixture = (options?: { race?: 'state' | 'replacement' | 'database'; tenantOrg?: string }) => {
  const payload = {
    values: {},
    history: [],
    authorization: {
      issuer,
      client_id: 'fixture-client',
      client_auth: 'none' as const,
      scopes: [],
      metadata: { issuer, token_endpoint: `${issuer}/token` },
    },
    oauth: {
      session: {
        state: 'fixture-state',
        verifier: 'fixture-verifier',
        expires_at: Date.now() + 60000,
      },
    },
  };
  const encrypted = cipher.encrypt(JSON.stringify(payload), org.id, id, 1);
  const row: typeof connections.$inferSelect = {
    id,
    org_id: org.id,
    name: 'fixture',
    use: 'trial',
    revision: 1,
    kind: 'oauth2',
    auth: connectionAuthSchema.parse({
      type: 'oauth2',
      flow: 'authorization_code',
      issuer,
      client_id: 'fixture-client',
      client_auth: 'none',
      scopes: [],
    }),
    destinations: [issuer],
    encrypted_token: encrypted.encrypted_token,
    key_id: encrypted.key_id,
    status: 'active',
    check_status: 'not-checked',
    checked_at: null,
    created_at: new Date(),
    updated_at: new Date(),
  };
  const query = new URLSearchParams({ code: 'fixture-code', state: 'fixture-state' });

  const phases: string[] = [];
  const repositoryError = new Error('synthetic database failure');
  let active = false;
  let stored: { encrypted_token: string; key_id: string; check_status: string } | undefined;
  const pool = openDatabase('postgresql://unused@127.0.0.1:1/unused');
  const dialect = new PgDialect();
  const tx: Transaction = new NodePgTransaction(
    dialect,
    new NodePgSession(pool.$client, dialect, undefined),
    undefined,
  );
  const race = options?.race;
  const write = vi.fn((statement: { text: string }, params: unknown[]) => {
    expect(active).toBe(true);
    phases.push('write');
    expect(statement.text).toContain(
      '"malm"."connections"."org_id" = $5 and "malm"."connections"."id" = $6 and ' +
        '"malm"."connections"."revision" = $7 and "malm"."connections"."status" = $8 and ' +
        '"malm"."connections"."encrypted_token" = $9',
    );
    expect(params.slice(4)).toStrictEqual([org.id, id, 1, 'active', encrypted.encrypted_token]);
    if (race === 'database') {
      return Promise.reject(repositoryError);
    }
    // A competing write changes the ciphertext; replacement retires the row.
    const currentStatus = race === 'replacement' ? 'retired' : 'active';
    const currentToken = race === 'state' ? 'new-ciphertext' : encrypted.encrypted_token;
    if (params[7] !== currentStatus || params[8] !== currentToken) {
      return Promise.resolve({ rows: [] });
    }
    stored = {
      encrypted_token: String(params[0]),
      key_id: String(params[1]),
      check_status: String(params[2]),
    };
    return Promise.resolve({ rows: [[id]] });
  });
  Object.defineProperty(pool.$client, 'query', { value: write });
  const tenant = async <T>(
    work: (client: Transaction, organization: { id: string }) => Promise<T>,
  ) => {
    expect(active).toBe(false);
    active = true;
    try {
      return await work(tx, { id: options?.tenantOrg ?? org.id });
    } finally {
      active = false;
    }
  };
  provider.mockReset().mockImplementation((path: string) => {
    phases.push(path);
    // The token exchange must never run with a tenant transaction open.
    expect(active).toBe(false);
    return Promise.resolve({
      status: 200,
      headers: {},
      body: Readable.from([
        Buffer.from(
          JSON.stringify({ token_type: 'Bearer', access_token: 'fixture-token', expires_in: 3600 }),
        ),
      ]),
    });
  });
  return {
    complete: () => connectionOAuth(cipher, redirectUri).complete(tenant, row, query),
    stored: () => stored,
    phases,
    repositoryError,
  };
};

test('exchanges the code outside a transaction and saves in a guarded write', async () => {
  const { complete, phases, stored } = fixture();
  const result = await complete();
  expect(result).toStrictEqual({ status: 'authorized' });
  expect(phases).toStrictEqual(['/token', 'write']);
  const grant = stored();
  expect.assert(grant);
  expect(grant.check_status).toBe('authorized');
  expect(
    readCredentialsPayload(cipher, { ...grant, org_id: org.id, id, revision: 1 }),
  ).toMatchObject({
    history: ['fixture-token'],
    oauth: { access_token: 'fixture-token' },
  });
});

test('a tenant transaction that resolves to another organization refuses the write', async () => {
  const { complete, phases, stored } = fixture({
    tenantOrg: '20000000-0000-4000-8000-000000000099',
  });
  const error = await complete().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ status: 409, code: 'CONNECTION_CHANGED' });
  expect(phases).toStrictEqual(['/token']);
  expect(stored()).toBeUndefined();
});

test.each(['state', 'replacement'] as const)(
  'a concurrent %s change rejects the stale write and keeps newer data',
  async (race) => {
    const { complete, stored } = fixture({ race });
    const error = await complete().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: 'CONNECTION_CHANGED' });
    expect(stored()).toBeUndefined();
  },
);

test('a database failure is not reported as an authorization failure', async () => {
  const { complete, repositoryError } = fixture({ race: 'database' });
  const error = await complete().catch((caught: unknown) => caught);
  expect.assert(error instanceof DrizzleQueryError);
  expect(error.cause).toBe(repositoryError);
  expect(error).not.toBeInstanceOf(ApiError);
});

test('maps an oauth4webapi or transport failure to a safe authorization error', async () => {
  const { complete } = fixture();
  provider.mockRejectedValueOnce(new Error('synthetic transport failure'));
  const error = await complete().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ status: 409, code: 'CONNECTION_AUTHORIZATION_FAILED' });
});
