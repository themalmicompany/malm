import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ApiError, canonicalJson, connectionAuthSchema, toJsonValue } from '@malm/contracts';
import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { openDatabase, type Database, type Transaction } from '../../../database/connection.ts';
import {
  controllerActionClaimSchema,
  controllerScopeSchema,
  mtestEvalConfigSchema,
} from '@malm/eval-contracts';

const host = vi.hoisted(() => ({
  lookup: vi.fn<(name: string) => Promise<{ address: string; family: number }[]>>(),
  loadCipher: vi.fn(),
  optionalFact: vi.fn(),
  saveFact: vi.fn(),
  withAttempt:
    vi.fn<
      (
        pool: unknown,
        scope: unknown,
        work: (client: unknown, row: unknown, startable: boolean) => Promise<unknown>,
      ) => Promise<unknown>
    >(),
  withAction:
    vi.fn<
      (
        pool: unknown,
        scope: unknown,
        work: (
          client: unknown,
          row: unknown,
          action: unknown,
          eligible: boolean,
        ) => Promise<unknown>,
      ) => Promise<unknown>
    >(),
  scopeConnections: vi.fn<(client: unknown, orgId: string) => Promise<void>>(),
  readConnections: vi.fn<(client: unknown, orgId: string, config: unknown) => Promise<unknown[]>>(),
  provider: vi.fn<(url: unknown, options: unknown) => Promise<Response>>(),
}));

vi.mock('node:dns/promises', () => ({ lookup: host.lookup }));
vi.mock('../../../connections/encryption.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  loadConnectionCipher: host.loadCipher,
}));
vi.mock(import('../../../connections/oauth.ts'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    connectionOAuth: (cipher: Parameters<typeof original.connectionOAuth>[0]) =>
      original.connectionOAuth(cipher, undefined, host.provider),
  };
});
vi.mock('./state.ts', () => ({
  optionalControllerFact: host.optionalFact,
  saveControllerFact: host.saveFact,
}));
vi.mock('./ownership.ts', () => ({
  withControllerAttempt: host.withAttempt,
}));
vi.mock('./actions/ownership.ts', () => ({
  withControllerAction: host.withAction,
}));
vi.mock('./credential-gates.ts', () => ({
  scopeControllerConnections: host.scopeConnections,
}));
vi.mock('../../connections.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionConnections: host.readConnections,
}));

import { controllerTargetCredentials, resolveTargetEgress } from './credentials.ts';
import { connectionCipher, readCredentialsPayload } from '../../../connections/encryption.ts';

const resolve = (answers: Record<string, string[]>) => {
  host.lookup.mockImplementation((name) =>
    Promise.resolve((answers[name] ?? []).map((address) => ({ address, family: 4 }))),
  );
};

beforeEach(() => {
  vi.resetAllMocks();
  host.optionalFact.mockResolvedValue(null);
  host.withAttempt.mockImplementation((_pool, _scope, work) => work(undefined, {}, true));
  host.withAction.mockImplementation((_pool, _scope, work) => work(undefined, {}, {}, true));
  host.scopeConnections.mockResolvedValue(undefined);
});

const company = {
  id: 'malm',
  name: 'Malm',
  logo_url: 'https://example.invalid/logo.svg',
  product: { id: 'mtest', name: 'MTEST' },
};
const scopeFor = (orgId: string) =>
  controllerScopeSchema.parse({
    org_id: orgId,
    execution_id: orgId,
    request_id: orgId,
    controller_id: orgId,
    controller_epoch: 1,
    trial_id: 'scenario-0-coding-agent-0-repeat-1',
    attempt: 1,
  });
const actionScopeFor = (orgId: string) =>
  controllerActionClaimSchema.parse({
    org_id: orgId,
    evaluation_id: orgId,
    execution_id: orgId,
    request_id: orgId,
    controller_id: orgId,
    action_revision: 1,
  });
const evaluationFor = (
  env: Record<string, unknown>,
  interfaceValue: Record<string, unknown> = { kind: 'cli', command: 'example' },
) =>
  mtestEvalConfigSchema.parse({
    name: 'Fixture evaluation',
    evaluation_id: 'fixture-evaluation',
    company,
    source: { kind: 'npm', package: 'example', version: '1.0.0' },
    interface: interfaceValue,
    env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' }, ...env },
    agents: [
      {
        kind: 'codex',
        model: 'gpt-5.5',
        auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
      },
    ],
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'observe',
        prompt: 'Update the fixture.',
        requirements: [{ id: 'req-1', kind: 'file', path: 'out.txt', expect: { exists: true } }],
      },
    ],
  });

const pool = () => openDatabase('postgresql://fixture@127.0.0.1:1/malm');

test('a connection field is delivered with its approved origin and never the store policy', async () => {
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = scopeFor(id);
  const evaluation = evaluationFor({
    TARGET: { kind: 'connection', name: 'target-conn', field: 'token', id, revision: 1 },
  });
  const cipher = connectionCipher({ active: 'a', keys: { a: '11'.repeat(32) } });
  host.loadCipher.mockResolvedValue(cipher);
  host.readConnections.mockResolvedValue([
    {
      org_id: scope.org_id,
      id,
      revision: 1,
      name: 'target-conn',
      status: 'active',
      auth: { type: 'static', fields: ['token'] },
      destinations: ['https://example.invalid'],
      ...cipher.encrypt(
        JSON.stringify({ values: { token: 'target-secret' }, history: [] }),
        scope.org_id,
        id,
        1,
      ),
    },
  ]);
  resolve({ 'example.invalid': ['203.0.113.10'] });
  const database = pool();
  try {
    const result = await controllerTargetCredentials(
      { CONTROLLER_REHEARSAL: '0' },
      database,
      scope,
      evaluation,
      '/unused',
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      environment: { TARGET: 'target-secret' },
      candidate_env: ['TARGET'],
      secrets: ['target-secret'],
      policy: [],
      egress: [{ address: '203.0.113.10', port: 443, hosts: ['example.invalid'] }],
    });
  } finally {
    await database.$client.end();
  }
});

test('an HTTP MCP header credential is delivered like a stdio one and redacted', async () => {
  const id = '70000000-0000-4000-8000-000000000002';
  const scope = scopeFor(id);
  const evaluation = evaluationFor(
    { LINEAR_KEY: { kind: 'connection', name: 'linear', field: 'token', id, revision: 1 } },
    {
      kind: 'mcp-http',
      server_name: 'linear',
      url: 'https://mcp.linear.app/mcp',
      auth: { header: 'Authorization', key_env: 'LINEAR_KEY', prefix: 'Bearer ' },
    },
  );
  const cipher = connectionCipher({ active: 'a', keys: { a: '11'.repeat(32) } });
  host.loadCipher.mockResolvedValue(cipher);
  host.readConnections.mockResolvedValue([
    {
      org_id: scope.org_id,
      id,
      revision: 1,
      name: 'linear',
      status: 'active',
      auth: { type: 'static', fields: ['token'] },
      destinations: ['https://mcp.linear.app'],
      ...cipher.encrypt(
        JSON.stringify({ values: { token: 'linear-secret' }, history: [] }),
        scope.org_id,
        id,
        1,
      ),
    },
  ]);
  resolve({ 'mcp.linear.app': ['203.0.113.11'] });
  const database = pool();
  try {
    const result = await controllerTargetCredentials(
      { CONTROLLER_REHEARSAL: '0' },
      database,
      scope,
      evaluation,
      '/unused',
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      environment: { LINEAR_KEY: 'linear-secret' },
      candidate_env: ['LINEAR_KEY'],
      secrets: ['linear-secret'],
      egress: [{ address: '203.0.113.11', port: 443, hosts: ['mcp.linear.app'] }],
    });
  } finally {
    await database.$client.end();
  }
});

test('a preparation claim resolves a stored static connection into its environment field', async () => {
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = actionScopeFor(id);
  const evaluation = evaluationFor({
    TARGET: { kind: 'connection', name: 'target-conn', field: 'token', id, revision: 1 },
  });
  const cipher = connectionCipher({ active: 'a', keys: { a: '11'.repeat(32) } });
  host.loadCipher.mockResolvedValue(cipher);
  host.readConnections.mockResolvedValue([
    {
      org_id: scope.org_id,
      id,
      revision: 1,
      name: 'target-conn',
      status: 'active',
      auth: { type: 'static', fields: ['token'] },
      destinations: ['https://example.invalid'],
      ...cipher.encrypt(
        JSON.stringify({ values: { token: 'target-secret' }, history: [] }),
        scope.org_id,
        id,
        1,
      ),
    },
  ]);
  resolve({ 'example.invalid': ['203.0.113.10'] });
  const database = pool();
  try {
    const result = await controllerTargetCredentials(
      { CONTROLLER_REHEARSAL: '0' },
      database,
      scope,
      evaluation,
      '/unused',
      new AbortController().signal,
    );
    expect(result.environment).toStrictEqual({ TARGET: 'target-secret' });
    expect(result.candidate_env).toStrictEqual(['TARGET']);
    expect(result.secrets).toStrictEqual(['target-secret']);
    expect(result.policy).toStrictEqual([]);
    expect(result.egress).toStrictEqual([
      { address: '203.0.113.10', port: 443, hosts: ['example.invalid'] },
    ]);
    // The action claim reads its connections through the action transaction, not the trial path.
    expect(host.withAction).toHaveBeenCalledWith(database, scope, expect.any(Function));
    expect(host.withAttempt).not.toHaveBeenCalled();
    expect(host.readConnections.mock.calls[0]?.[1]).toBe(scope.org_id);
    expect(host.readConnections.mock.calls[0]?.[2]).toBe(evaluation);
  } finally {
    await database.$client.end();
  }
});

test('a preparation claim refuses a connection it cannot read in its own organization', async () => {
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = actionScopeFor(id);
  const evaluation = evaluationFor({
    TARGET: { kind: 'connection', name: 'target-conn', field: 'token', id, revision: 1 },
  });
  host.readConnections.mockRejectedValue(
    new ApiError(
      409,
      'CONNECTION_CHANGED',
      'The selected connection or credential field changed or was disabled.',
    ),
  );
  const database = pool();
  try {
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        database,
        scope,
        evaluation,
        '/unused',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
    // Tenant scoping comes from the claim, so a foreign connection is never returned.
    expect(host.readConnections.mock.calls[0]?.[1]).toBe(scope.org_id);
    expect(host.loadCipher).not.toHaveBeenCalled();
  } finally {
    await database.$client.end();
  }
});

test('a preparation claim whose ownership changed is refused', async () => {
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = actionScopeFor(id);
  const evaluation = evaluationFor({
    TARGET: { kind: 'connection', name: 'target-conn', field: 'token', id, revision: 1 },
  });
  host.withAction.mockRejectedValue(
    new ApiError(409, 'EXECUTION_ACTION_STALE', 'Execution action ownership changed.'),
  );
  const database = pool();
  try {
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        database,
        scope,
        evaluation,
        '/unused',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_ACTION_STALE' });
    expect(host.readConnections).not.toHaveBeenCalled();
    expect(host.loadCipher).not.toHaveBeenCalled();
  } finally {
    await database.$client.end();
  }
});

test('a cancelled preparation claim is refused before any credential is read', async () => {
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = actionScopeFor(id);
  const evaluation = evaluationFor({
    TARGET: { kind: 'connection', name: 'target-conn', field: 'token', id, revision: 1 },
  });
  host.withAction.mockImplementation((_pool, _scope, work) => work(undefined, {}, {}, false));
  const database = pool();
  try {
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        database,
        scope,
        evaluation,
        '/unused',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_DENIED' });
    expect(host.readConnections).not.toHaveBeenCalled();
    expect(host.loadCipher).not.toHaveBeenCalled();
  } finally {
    await database.$client.end();
  }
});

test('a preparation claim keeps CONNECTION_CHANGED for a revision that moved on', async () => {
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = actionScopeFor(id);
  const evaluation = evaluationFor({
    TARGET: { kind: 'connection', name: 'target-conn', field: 'token', id, revision: 1 },
  });
  host.readConnections.mockRejectedValue(
    new ApiError(
      409,
      'CONNECTION_CHANGED',
      'The selected connection or credential field changed or was disabled.',
    ),
  );
  const database = pool();
  try {
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        database,
        scope,
        evaluation,
        '/unused',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
    // A revision mismatch surfaces as CONNECTION_CHANGED, never a field gap.
    expect(host.loadCipher).not.toHaveBeenCalled();
  } finally {
    await database.$client.end();
  }
});

test('a target credential cannot alias infrastructure or model-grant environment names', async () => {
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = scopeFor(id);
  const evaluation = evaluationFor({
    DATABASE_URL: { kind: 'connection', name: 'target-conn', field: 'token', id, revision: 1 },
  });
  host.loadCipher.mockResolvedValue(undefined);
  host.readConnections.mockResolvedValue([]);
  const database = pool();
  try {
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        database,
        scope,
        evaluation,
        '/unused',
        new AbortController().signal,
      ),
    ).rejects.toThrow(
      'Target credentials cannot alias model grants or infrastructure environment names.',
    );
    expect(host.saveFact).not.toHaveBeenCalled();
  } finally {
    await database.$client.end();
  }
});

test('a hosted environment reference is refused before any value is delivered', async () => {
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = scopeFor(id);
  const evaluation = evaluationFor({ TARGET: { kind: 'env', from_env: 'TARGET_REF' } });
  host.readConnections.mockResolvedValue([]);
  const database = pool();
  try {
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        database,
        scope,
        evaluation,
        '/unused',
        new AbortController().signal,
      ),
    ).rejects.toThrow('Hosted target credentials must use approved connection references.');
    expect(host.loadCipher).not.toHaveBeenCalled();
    expect(host.saveFact).not.toHaveBeenCalled();
  } finally {
    await database.$client.end();
  }
});

test('a target credential cannot reuse the scenario observer connection', async () => {
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = scopeFor(id);
  const observer = { kind: 'connection', name: 'observer', id, revision: 1, field: 'token' };
  const evaluation = mtestEvalConfigSchema.parse({
    name: 'Fixture evaluation',
    evaluation_id: 'fixture-evaluation',
    company,
    source: { kind: 'npm', package: 'example', version: '1.0.0' },
    interface: { kind: 'cli', command: 'example' },
    env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' }, TARGET: observer },
    agents: [
      {
        kind: 'codex',
        model: 'gpt-5.5',
        auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
      },
    ],
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'observe',
        prompt: 'Update the fixture.',
        requirements: [{ id: 'protected-fields', kind: 'linear-observation' }],
        observation: {
          kind: 'linear_mtest_update',
          read_connection: observer,
          allocations: [{ agent_index: 0, repetition: 1, issue_id: id }],
        },
      },
    ],
  });
  host.readConnections.mockResolvedValue([]);
  const database = pool();
  try {
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        database,
        scope,
        evaluation,
        '/unused',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
    expect(host.loadCipher).not.toHaveBeenCalled();
  } finally {
    await database.$client.end();
  }
});

test('a connection row that decrypts to non-JSON is rejected without leaking the plaintext', async () => {
  const marker = 'PLAINTEXT-MARKER-7f3';
  const id = '70000000-0000-4000-8000-000000000001';
  const scope = scopeFor(id);
  const evaluation = evaluationFor({
    TARGET: { kind: 'connection', name: 'target-conn', field: 'token', id, revision: 1 },
  });
  const cipher = connectionCipher({ active: 'a', keys: { a: '11'.repeat(32) } });
  host.loadCipher.mockResolvedValue(cipher);
  host.readConnections.mockResolvedValue([
    {
      org_id: scope.org_id,
      id,
      revision: 1,
      name: 'target-conn',
      status: 'active',
      auth: { type: 'static', fields: ['token'] },
      destinations: ['https://example.invalid'],
      ...cipher.encrypt(marker, scope.org_id, id, 1),
    },
  ]);
  const database = pool();
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  let error: unknown;
  try {
    error = await controllerTargetCredentials(
      { CONTROLLER_REHEARSAL: '0' },
      database,
      scope,
      evaluation,
      '/unused',
      new AbortController().signal,
    ).catch((caught: unknown) => caught);
  } finally {
    errorSpy.mockRestore();
    logSpy.mockRestore();
    await database.$client.end();
  }
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) {
    throw new Error('expected controllerTargetCredentials to reject with an Error');
  }
  expect(error.message).toBe('The stored connection payload is unreadable.');
  expect(String(error)).not.toContain(marker);
  expect(error.stack ?? '').not.toContain(marker);
  expect(errorSpy).not.toHaveBeenCalled();
  expect(logSpy).not.toHaveBeenCalled();
});

test('a saved fact without a configured key file is returned without re-reading secrets', async () => {
  const orgId = '70000000-0000-4000-8000-000000000001';
  const scope = scopeFor(orgId);
  const evaluation = evaluationFor({
    TARGET: { kind: 'connection', name: 'target-conn', field: 'token', id: orgId, revision: 1 },
  });
  const existing = {
    scope,
    config_sha256: '',
    environment: { TARGET: 'stored-value' },
    candidate_env: ['TARGET'],
    secrets: ['stored-value'],
    policy: [],
    egress: [],
  };
  // Match the saved fact to the current config hash so it is reused as-is.
  existing.config_sha256 = canonicalJson(toJsonValue(evaluation)).hash;
  host.optionalFact.mockResolvedValue(existing);
  host.loadCipher.mockResolvedValue(undefined);
  const database = pool();
  try {
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        database,
        scope,
        evaluation,
        '/unused',
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      environment: { TARGET: 'stored-value' },
      secrets: ['stored-value'],
    });
    expect(host.loadCipher).not.toHaveBeenCalled();
  } finally {
    await database.$client.end();
  }
});

test('each resolved peer records its hostname and default HTTPS port', async () => {
  resolve({ 'learn.microsoft.com': ['203.0.113.10'] });
  expect(await resolveTargetEgress(['https://learn.microsoft.com'])).toStrictEqual([
    { address: '203.0.113.10', port: 443, hosts: ['learn.microsoft.com'] },
  ]);
  expect(host.lookup).toHaveBeenCalledWith('learn.microsoft.com', { family: 4, all: true });
});

test('an explicit port and repeated origins keep one stable entry', async () => {
  resolve({ 'api.linear.app': ['198.51.100.20'] });
  expect(
    await resolveTargetEgress(['https://api.linear.app:8443', 'https://api.linear.app:8443']),
  ).toStrictEqual([{ address: '198.51.100.20', port: 8443, hosts: ['api.linear.app'] }]);
});

test('hosts sharing an address and port keep one entry listing both hosts', async () => {
  resolve({
    'b.example.com': ['203.0.113.7'],
    'a.example.com': ['203.0.113.7', '203.0.113.9'],
  });
  expect(
    await resolveTargetEgress([
      'https://b.example.com',
      'https://a.example.com',
      'https://a.example.com:80',
    ]),
  ).toStrictEqual([
    { address: '203.0.113.7', port: 80, hosts: ['a.example.com'] },
    { address: '203.0.113.7', port: 443, hosts: ['a.example.com', 'b.example.com'] },
    { address: '203.0.113.9', port: 80, hosts: ['a.example.com'] },
    { address: '203.0.113.9', port: 443, hosts: ['a.example.com'] },
  ]);
});

test('three hosts behind one 16-address CDN stay within the 16 entries the addresses need', async () => {
  const edge = Array.from({ length: 16 }, (_, index) => `203.0.113.${String(index + 1)}`);
  resolve({ 'a.example.com': edge, 'b.example.com': edge, 'c.example.com': edge });
  const egress = await resolveTargetEgress([
    'https://a.example.com',
    'https://b.example.com',
    'https://c.example.com',
  ]);
  expect(egress).toHaveLength(16);
  expect(egress[0]).toStrictEqual({
    address: '203.0.113.1',
    port: 443,
    hosts: ['a.example.com', 'b.example.com', 'c.example.com'],
  });
});

test('a name the pod cannot pin keeps its egress rule without a pin', async () => {
  resolve({ 'svc_a.example.com': ['203.0.113.12'] });
  expect(await resolveTargetEgress(['https://svc_a.example.com'])).toStrictEqual([
    { address: '203.0.113.12', port: 443 },
  ]);
});

test('an IP-literal origin needs no hostname pin', async () => {
  resolve({ '203.0.113.11': ['203.0.113.11'] });
  expect(await resolveTargetEgress(['https://203.0.113.11:8080'])).toStrictEqual([
    { address: '203.0.113.11', port: 8080 },
  ]);
});

test('an unbounded or empty answer is rejected', async () => {
  resolve({ 'empty.example.com': [] });
  await expect(resolveTargetEgress(['https://empty.example.com'])).rejects.toThrow(
    'Target endpoint has no bounded public IPv4 route.',
  );
  resolve({ 'wide.example.com': Array.from({ length: 17 }, (_, i) => `203.0.113.${String(i)}`) });
  await expect(resolveTargetEgress(['https://wide.example.com'])).rejects.toThrow(
    'Target endpoint has no bounded public IPv4 route.',
  );
});

describe('an OAuth Connection supplies the HTTP MCP bearer token', () => {
  const id = '70000000-0000-4000-8000-000000000003';
  const scope = scopeFor(id);
  const issuer = 'https://oauth.example.com';
  const evaluation = evaluationFor(
    { LINEAR_KEY: { kind: 'connection', name: 'linear', field: 'access_token', id, revision: 1 } },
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
      scope.org_id,
      id,
      1,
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
        database,
        scope,
        evaluation,
        '/unused',
        new AbortController().signal,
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
      error instanceof ApiError && [error.code, error.message.includes('malm connections')],
    ).toStrictEqual(['CONNECTION_RECONNECT_REQUIRED', true]);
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
        scope.org_id,
        id,
        1,
      ),
    };
    const { database } = storing();
    host.readConnections.mockResolvedValueOnce([rowWith(60_000)]).mockResolvedValueOnce([rotated]);
    host.loadCipher.mockResolvedValue(cipher);
    resolve({ 'mcp.linear.app': ['203.0.113.11'] });
    const result = await controllerTargetCredentials(
      { CONTROLLER_REHEARSAL: '0' },
      database,
      scope,
      evaluation,
      '/unused',
      new AbortController().signal,
    );
    await database.$client.end();
    expect(result.environment).toStrictEqual({ LINEAR_KEY: 'rotated-access' });
    expect(host.provider).toHaveBeenCalledTimes(1);
  });

  test('an OAuth token is delivered only under the header auth variable', async () => {
    const { database } = storing();
    const other = evaluationFor(
      { OTHER_KEY: { kind: 'connection', name: 'linear', field: 'access_token', id, revision: 1 } },
      evaluation.interface,
    );
    host.loadCipher.mockResolvedValue(cipher);
    host.readConnections.mockResolvedValue([rowWith(3_600_000)]);
    resolve({ 'mcp.linear.app': ['203.0.113.11'] });
    await expect(
      controllerTargetCredentials(
        { CONTROLLER_REHEARSAL: '0' },
        database,
        scope,
        other,
        '/unused',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'CONNECTION_FIELD_UNAVAILABLE' });
    await database.$client.end();
  });
});
