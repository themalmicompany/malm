import { beforeEach, expect, test, vi } from 'vitest';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import { mtestEvalConfigSchema } from '@malm/eval-contracts';
import {
  actionScopeFor,
  company,
  evaluationFor,
  host,
  lockedAction,
  pool,
  resetCredentialHost,
  resolve,
  scopeFor,
} from './credentials.fixture.ts';

vi.mock('node:dns/promises', async () => ({
  lookup: (await import('./credentials.fixture.ts')).host.lookup,
}));
vi.mock('../../../connections/encryption.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  loadConnectionCipher: (await import('./credentials.fixture.ts')).host.loadCipher,
}));
vi.mock(import('../../../connections/oauth.ts'), async (importOriginal) => {
  const original = await importOriginal();
  const { host } = await import('./credentials.fixture.ts');
  return {
    ...original,
    connectionOAuth: (cipher: Parameters<typeof original.connectionOAuth>[0]) =>
      original.connectionOAuth(cipher, undefined, host.provider),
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
vi.mock('../../connections.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionConnections: (await import('./credentials.fixture.ts')).host.readConnections,
}));

beforeEach(resetCredentialHost);

import { controllerTargetCredentials, type TargetCredentialRequest } from './credentials.ts';
import { connectionCipher } from '../../../connections/encryption.ts';

const deliver = (
  database: TargetCredentialRequest['pool'],
  scope: TargetCredentialRequest['scope'],
  evaluation: TargetCredentialRequest['evaluation'],
) =>
  controllerTargetCredentials(
    { CONTROLLER_REHEARSAL: '0' },
    {
      pool: database,
      scope,
      evaluation,
      directory: '/unused',
      signal: new AbortController().signal,
    },
  );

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
    const result = await deliver(database, scope, evaluation);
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
    const result = await deliver(database, scope, evaluation);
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
    const result = await deliver(database, scope, evaluation);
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
    await expect(deliver(database, scope, evaluation)).rejects.toMatchObject({
      code: 'CONNECTION_CHANGED',
    });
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
    await expect(deliver(database, scope, evaluation)).rejects.toMatchObject({
      code: 'EXECUTION_ACTION_STALE',
    });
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
  lockedAction({ organization_live: true, cancelled: true });
  const database = pool();
  try {
    await expect(deliver(database, scope, evaluation)).rejects.toMatchObject({
      code: 'EXECUTION_PREPARATION_DENIED',
    });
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
    await expect(deliver(database, scope, evaluation)).rejects.toMatchObject({
      code: 'CONNECTION_CHANGED',
    });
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
    await expect(deliver(database, scope, evaluation)).rejects.toThrow(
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
    await expect(deliver(database, scope, evaluation)).rejects.toThrow(
      'Hosted target credentials must use approved connection references.',
    );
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
    await expect(deliver(database, scope, evaluation)).rejects.toMatchObject({
      code: 'CONNECTION_CHANGED',
    });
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
    error = await deliver(database, scope, evaluation).catch((caught: unknown) => caught);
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
    await expect(deliver(database, scope, evaluation)).resolves.toMatchObject({
      environment: { TARGET: 'stored-value' },
      secrets: ['stored-value'],
    });
    expect(host.loadCipher).not.toHaveBeenCalled();
  } finally {
    await database.$client.end();
  }
});
