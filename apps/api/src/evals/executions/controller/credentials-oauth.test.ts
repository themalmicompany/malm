import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ApiError, secretAuthSchema as connectionAuthSchema } from '@malm/contracts';
import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Database, Transaction } from '../../../database/connection.ts';
import {
  evaluationFor,
  host,
  pool,
  resetCredentialHost,
  resolve,
  scopeFor,
} from './credentials.fixture.ts';

vi.mock('node:dns/promises', async () => ({
  lookup: (await import('./credentials.fixture.ts')).host.lookup,
}));
vi.mock('../../../secrets/encryption.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  loadSecretCipher: (await import('./credentials.fixture.ts')).host.loadCipher,
}));
vi.mock(import('../../../secrets/oauth.ts'), async (importOriginal) => {
  const original = await importOriginal();
  const { host } = await import('./credentials.fixture.ts');
  return {
    ...original,
    secretOAuth: (cipher: Parameters<typeof original.secretOAuth>[0]) =>
      original.secretOAuth(cipher, undefined, host.provider),
  };
});
vi.mock('./state.ts', async () => {
  const { host } = await import('./credentials.fixture.ts');
  return { optionalControllerFact: host.optionalFact, saveControllerFact: host.saveFact };
});
vi.mock('./ownership.ts', async () => ({
  withControllerAttempt: (await import('./credentials.fixture.ts')).host.withAttempt,
}));
// The real eligibility rule decides; only the locked transaction is a double.
vi.mock('./actions/ownership.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  withControllerAction: (await import('./credentials.fixture.ts')).host.withAction,
}));
vi.mock('./credential-gates.ts', async () => ({
  scopeControllerConnections: (await import('./credentials.fixture.ts')).host.scopeConnections,
}));
vi.mock('../../secrets.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionSecrets: (await import('./credentials.fixture.ts')).host.readConnections,
}));

beforeEach(resetCredentialHost);

import { controllerTargetCredentials } from './credentials.ts';
import {
  secretCipher as connectionCipher,
  readCredentialsPayload,
} from '../../../secrets/encryption.ts';

describe('an OAuth Connection supplies the HTTP MCP bearer token', () => {
  const id = '70000000-0000-4000-8000-000000000003';
  const scope = scopeFor(id);
  const issuer = 'https://oauth.example.com';
  const evaluation = evaluationFor(
    { LINEAR_KEY: { kind: 'secret', name: 'linear', field: 'access_token', id, revision: 1 } },
    {
      kind: 'mcp-http',
      server_name: 'linear',
      url: 'https://mcp.linear.app/mcp',
      auth: { header: 'Authorization', key_env: 'LINEAR_KEY', prefix: 'Bearer ' },
    },
  );
  const cipher = connectionCipher({ active: 'a', keys: { a: '11'.repeat(32) } });
  const rowWith = (expiresInMs: number) => ({
    org_id: scope.org_id,
    id,
    revision: 1,
    name: 'linear',
    status: 'active',
    auth: connectionAuthSchema.parse({
      type: 'oauth2',
      flow: 'authorization_code',
      issuer,
      client_id: 'fixture-client',
      client_auth: 'none',
      scopes: [],
      resource: 'https://mcp.linear.app/mcp',
    }),
    destinations: ['https://mcp.linear.app'],
    ...cipher.encrypt(
      JSON.stringify({
        values: {},
        history: [],
        authorization: {
          issuer,
          client_id: 'fixture-client',
          client_auth: 'none',
          scopes: [],
          metadata: { issuer, token_endpoint: `${issuer}/token` },
        },
        oauth: {
          access_token: 'old-access',
          refresh_token: 'refresh-1',
          expires_at: Date.now() + expiresInMs,
        },
      }),
      { org_id: scope.org_id, id, revision: 1 },
    ),
  });
  /** A real transaction whose statements are answered here: the update records what the refresh stores. */
  const storing = () => {
    const stored: { encrypted_token: string; key_id: string }[] = [];
    const database = pool();
    const dialect = new PgDialect();
    const tx: Transaction = new NodePgTransaction(
      dialect,
      new NodePgSession(database.$client, dialect, undefined),
      undefined,
    );
    Object.defineProperty(database.$client, 'query', {
      value: (_statement: unknown, params: unknown[]) => {
        stored.push({ encrypted_token: String(params[0]), key_id: String(params[1]) });
        return Promise.resolve({ rows: [[id]] });
      },
    });
    vi.spyOn(database, 'transaction').mockImplementation((work) => work(tx));
    return { stored, database };
  };
  const run = async (rows: ReturnType<typeof rowWith>[], database: Database) => {
    host.loadCipher.mockResolvedValue(cipher);
    host.readConnections.mockResolvedValue(rows);
    resolve({ 'mcp.linear.app': ['203.0.113.11'] });
    try {
      return await controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        {
          pool: database,
          scope: scope,
          evaluation: evaluation,
          directory: '/unused',
          signal: new AbortController().signal,
        },
      );
    } finally {
      await database.$client.end();
    }
  };

  test('a token that outlives the trial is delivered without a refresh', async () => {
    const { stored, database } = storing();
    const result = await run([rowWith(3_600_000)], database);
    expect(result).toMatchObject({
      environment: { LINEAR_KEY: 'old-access' },
      candidate_env: ['LINEAR_KEY'],
      secrets: ['old-access'],
    });
    expect(host.provider).not.toHaveBeenCalled();
    expect(stored).toStrictEqual([]);
  });

  test('an expiring token is refreshed first, the new one is delivered and both are redacted', async () => {
    host.provider.mockResolvedValue(
      Response.json({
        access_token: 'new-access',
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: 'refresh-2',
      }),
    );
    const { stored, database } = storing();
    const result = await run([rowWith(60_000)], database);
    expect(result).toMatchObject({
      environment: { LINEAR_KEY: 'new-access' },
      candidate_env: ['LINEAR_KEY'],
    });
    expect(result.secrets.toSorted()).toStrictEqual(['new-access', 'old-access']);
    expect(stored).toHaveLength(1);
    const payload = readCredentialsPayload(cipher, { ...rowWith(0), ...stored[0] });
    expect(payload.oauth).toMatchObject({ access_token: 'new-access', refresh_token: 'refresh-2' });
  });

  test('a failed refresh refuses before the trial with the reconnect code', async () => {
    host.provider.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const { stored, database } = storing();
    const error = await run([rowWith(60_000)], database).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(
      error instanceof ApiError && [error.code, error.message.includes('malm secrets')],
    ).toStrictEqual(['SECRET_RECONNECT_REQUIRED', true]);
    expect(stored).toStrictEqual([]);
    expect(host.saveFact).not.toHaveBeenCalled();
  });

  test('a grant a concurrent trial already rotated is used instead of failing', async () => {
    host.provider.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const rotated = {
      ...rowWith(3_600_000),
      ...cipher.encrypt(
        JSON.stringify({
          values: {},
          history: ['old-access'],
          oauth: { access_token: 'rotated-access', expires_at: Date.now() + 3_600_000 },
        }),
        { org_id: scope.org_id, id, revision: 1 },
      ),
    };
    const { database } = storing();
    host.readConnections.mockResolvedValueOnce([rowWith(60_000)]).mockResolvedValueOnce([rotated]);
    host.loadCipher.mockResolvedValue(cipher);
    resolve({ 'mcp.linear.app': ['203.0.113.11'] });
    const result = await controllerTargetCredentials(
      { CONTROLLER_REHEARSAL: '0' },
      {
        pool: database,
        scope: scope,
        evaluation: evaluation,
        directory: '/unused',
        signal: new AbortController().signal,
      },
    );
    await database.$client.end();
    expect(result.environment).toStrictEqual({ LINEAR_KEY: 'rotated-access' });
    expect(host.provider).toHaveBeenCalledTimes(1);
  });

  test('an OAuth token is delivered only under the header auth variable', async () => {
    const { database } = storing();
    const other = evaluationFor(
      { OTHER_KEY: { kind: 'secret', name: 'linear', field: 'access_token', id, revision: 1 } },
      evaluation.interface,
    );
    host.loadCipher.mockResolvedValue(cipher);
    host.readConnections.mockResolvedValue([rowWith(3_600_000)]);
    resolve({ 'mcp.linear.app': ['203.0.113.11'] });
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        {
          pool: database,
          scope: scope,
          evaluation: other,
          directory: '/unused',
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({ code: 'SECRET_FIELD_UNAVAILABLE' });
    await database.$client.end();
  });
});
