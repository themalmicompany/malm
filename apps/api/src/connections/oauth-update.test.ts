import { Readable } from 'node:stream';
import { ApiError, type Actor, type Organization, connectionAuthSchema } from '@malm/contracts';
import { openDatabase, type Transaction } from '../database/connection.ts';
import { DrizzleQueryError } from 'drizzle-orm';
import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import Fastify, { type FastifyRequest } from 'fastify';
import { expect, onTestFinished, test, vi } from 'vitest';
import { connectionCipher, readCredentialsPayload } from './encryption.ts';
import { connectionRoutes } from './routes.ts';

const provider = vi.hoisted(() => vi.fn());
vi.mock(import('@malm/http-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  createHttpClient: () => provider,
}));
vi.mock('@malm/http-client/public-destination', () => ({
  resolvePublicDestination: () => Promise.resolve({ address: '192.0.2.1', family: 4 }),
}));

const org: Organization = {
  id: '20000000-0000-4000-8000-000000000001',
  status: 'active',
};
const id = '20000000-0000-4000-8000-000000000002';
const issuer = 'https://oauth.example.com';
const cipher = connectionCipher({ active: 'fixture', keys: { fixture: '11'.repeat(32) } });

const fixture = (race?: 'state' | 'replacement' | 'database') => {
  const encrypted = cipher.encrypt(JSON.stringify({ values: {}, history: [] }), org.id, id, 1);
  const auth = connectionAuthSchema.parse({
    type: 'oauth2',
    flow: 'client_credentials',
    issuer,
    client_id: 'fixture-client',
    client_auth: 'none',
    scopes: [],
  });
  const phases: string[] = [];
  const repositoryError = new Error('synthetic database failure');
  let active = false;
  let stored: { encrypted_token: string; key_id: string; check_status: string } | undefined;
  let current = { status: 'active', encrypted_token: encrypted.encrypted_token };
  const pool = openDatabase('postgresql://unused@127.0.0.1:1/unused');
  const dialect = new PgDialect();
  const tx: Transaction = new NodePgTransaction(
    dialect,
    new NodePgSession(pool.$client, dialect, undefined),
    undefined,
  );
  const query = vi.fn((statement: { text: string }, params: unknown[]) => {
    expect(active).toBe(true);
    if (statement.text.startsWith('select')) {
      phases.push('read');
      expect(params).toStrictEqual([org.id, id]);
      return Promise.resolve({
        rows: [
          [
            id,
            org.id,
            'fixture',
            'trial',
            1,
            'oauth2',
            auth,
            [issuer],
            encrypted.encrypted_token,
            encrypted.key_id,
            'active',
            'not-checked',
            null,
            new Date(),
            new Date(),
          ],
        ],
      });
    }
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
    current = {
      status: race === 'replacement' ? 'retired' : 'active',
      encrypted_token: race === 'state' ? 'new-ciphertext' : encrypted.encrypted_token,
    };
    if (params[7] !== current.status || params[8] !== current.encrypted_token) {
      return Promise.resolve({ rows: [] });
    }
    stored = {
      encrypted_token: String(params[0]),
      key_id: String(params[1]),
      check_status: String(params[2]),
    };
    current = { status: params[7], encrypted_token: params[8] };
    return Promise.resolve({ rows: [[id]] });
  });
  Object.defineProperty(pool.$client, 'query', { value: query });
  const api = Fastify();
  const errors: Error[] = [];
  api.addHook('onError', async (_request, _reply, error) => {
    errors.push(error);
  });
  const tenant = async <T>(
    _request: FastifyRequest,
    work: (client: Transaction, organization: Organization, actor: Actor) => Promise<T>,
  ) => {
    expect(active).toBe(false);
    active = true;
    try {
      return await work(tx, org, { kind: 'api-key', id: 'fixture-key' });
    } finally {
      active = false;
    }
  };
  connectionRoutes(api, tenant, { cipher });
  provider.mockReset().mockImplementation((path: string) => {
    phases.push(path);
    // The provider call must never run with a tenant transaction open.
    expect(active).toBe(false);
    const body =
      path === '/token'
        ? { token_type: 'Bearer', access_token: 'fixture-token', expires_in: 3600 }
        : { issuer, token_endpoint: issuer + '/token' };
    return Promise.resolve({
      status: 200,
      headers: {},
      body: Readable.from([Buffer.from(JSON.stringify(body))]),
    });
  });
  onTestFinished(async () => {
    await api.close();
    await pool.$client.end();
  });
  return {
    respond: () =>
      api.inject({
        method: 'POST',
        url: `/v1/orgs/${org.id}/connections/${id}/oauth/authorize`,
        payload: { expected_revision: 1 },
      }),
    stored: () => stored,
    current: () => current,
    rowToken: encrypted.encrypted_token,
    phases,
    errors,
    query,
    repositoryError,
  };
};

test('reads, calls the provider and saves in separate transactions', async () => {
  const { respond, phases, stored } = fixture();
  const result = await respond();
  expect(result.statusCode).toBe(200);
  expect(result.json()).toStrictEqual({ status: 'authorized' });
  // The read transaction closed before discovery/token HTTP; the write opened after.
  expect(phases).toStrictEqual([
    'read',
    '/.well-known/oauth-authorization-server',
    '/token',
    'write',
  ]);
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

test.each(['state', 'replacement'] as const)(
  'a concurrent %s change rejects the stale write and keeps newer data',
  async (race) => {
    const { respond, stored, errors, current, rowToken } = fixture(race);
    const result = await respond();
    expect(result.statusCode).toBe(409);
    expect(errors[0]).toMatchObject({ status: 409, code: 'CONNECTION_CHANGED' });
    expect(stored()).toBeUndefined();
    expect(current()).toStrictEqual(
      race === 'state'
        ? { status: 'active', encrypted_token: 'new-ciphertext' }
        : { status: 'retired', encrypted_token: rowToken },
    );
  },
);

test('a database failure is not reported as an authorization failure', async () => {
  const { respond, errors, repositoryError } = fixture('database');
  const result = await respond();
  // Only provider/transport failures map to 409 CONNECTION_AUTHORIZATION_FAILED;
  // an unexpected failure reaches the API error handler as a service failure.
  expect(result.statusCode).toBe(500);
  expect(result.json()).not.toMatchObject({ error: { code: 'CONNECTION_AUTHORIZATION_FAILED' } });
  expect(errors).toHaveLength(1);
  const [error] = errors;
  expect.assert(error instanceof DrizzleQueryError);
  expect(error.cause).toBe(repositoryError);
  expect(error).not.toBeInstanceOf(ApiError);
});

test.each(['protocol', 'network', 'invalid metadata'] as const)(
  'maps a provider %s failure to a safe authorization error',
  async (failure) => {
    const { respond, errors, query } = fixture();
    if (failure === 'network') {
      provider.mockRejectedValueOnce(new Error('synthetic transport failure'));
    } else if (failure === 'invalid metadata') {
      // Discovery requires an https token endpoint; this one fails schema validation.
      provider.mockResolvedValueOnce({
        status: 200,
        headers: {},
        body: Readable.from([
          Buffer.from(JSON.stringify({ issuer, token_endpoint: 'http://oauth.example.com/token' })),
        ]),
      });
    } else {
      provider.mockResolvedValueOnce({
        status: 502,
        headers: {},
        body: Readable.from([Buffer.from('{}')]),
      });
    }
    const result = await respond();
    expect(result.statusCode).toBe(409);
    expect(errors[0]).toBeInstanceOf(ApiError);
    expect(errors[0]).toMatchObject({ status: 409, code: 'CONNECTION_AUTHORIZATION_FAILED' });
    // The read transaction ran; no write transaction opened for a failed provider call.
    expect(query).toHaveBeenCalledTimes(1);
  },
);
