import { expect, test } from 'vitest';
import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { openDatabase, type Transaction } from '../../database/connection.ts';
import { mtestEvalConfigSchema } from '@malm/eval-contracts';
import { secretMatches } from '../secrets.ts';
import { executionCredentialReadiness, requireSupportedProfile } from './admission.ts';

const config = (interfaceConfig: object, source: object, env: object = {}) =>
  mtestEvalConfigSchema.parse({
    name: 'Fixture evaluation',
    evaluation_id: 'fixture-evaluation',
    company: {
      id: 'malm',
      name: 'Malm',
      logo_url: 'https://example.invalid/logo.svg',
      product: { id: 'mtest', name: 'MTEST' },
    },
    source,
    interface: interfaceConfig,
    env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' }, ...env },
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

test('a plugin eval with an npm package passes admission', () => {
  const accepted = config(
    { kind: 'plugin', commands: ['example'] },
    { kind: 'npm', package: 'docs', version: '1.0.0' },
  );
  expect(() => {
    requireSupportedProfile(accepted);
  }).not.toThrow();
});

test('a stdio MCP eval with a published package passes admission', () => {
  const accepted = config(
    { kind: 'mcp-stdio', server_name: 'docs', command: 'docs' },
    { kind: 'npm', package: 'docs', version: '1.0.0' },
  );
  expect(() => {
    requireSupportedProfile(accepted);
  }).not.toThrow();
});

test('a stdio MCP eval without an npm or PyPI package is refused', () => {
  const refused = config(
    { kind: 'mcp-stdio', server_name: 'docs', command: 'docs' },
    { kind: 'local', path: 'docs' },
  );
  expect(() => {
    requireSupportedProfile(refused);
  }).toThrow(expect.objectContaining({ status: 400, code: 'EXECUTION_PROFILE_UNAVAILABLE' }));
});

test('a remote HTTP MCP eval passes admission', () => {
  const accepted = config(
    { kind: 'mcp-http', server_name: 'docs', url: 'https://learn.microsoft.com/api/mcp' },
    { kind: 'npm', package: 'docs', version: '1.0.0' },
  );
  expect(() => {
    requireSupportedProfile(accepted);
  }).not.toThrow();
});

test('a CLI eval with a published package is accepted', () => {
  const accepted = config(
    { kind: 'cli', command: 'semver' },
    { kind: 'npm', package: 'semver', version: '7.7.1' },
  );
  expect(() => {
    requireSupportedProfile(accepted);
  }).not.toThrow();
});

const linearInterface = {
  kind: 'mcp-http',
  server_name: 'linear',
  url: 'https://mcp.linear.app/mcp',
  auth: { header: 'Authorization', key_env: 'LINEAR_KEY', prefix: 'Bearer ' },
};
const linearSecret = {
  secret: 'linear',
  id: '00000000-0000-4000-8000-000000000001',
  revision: 1,
};
const npm = { kind: 'npm', package: 'docs', version: '1.0.0' };

test('an HTTP MCP eval with header auth from a Secret passes admission', () => {
  const accepted = config(linearInterface, npm, { LINEAR_KEY: linearSecret });
  expect(() => {
    requireSupportedProfile(accepted);
  }).not.toThrow();
});

test('an HTTP MCP eval with header auth from a non-Secret reference is refused', () => {
  const refused = config(linearInterface, npm, {
    LINEAR_KEY: { kind: 'env', from_env: 'LINEAR_KEY' },
  });
  expect(() => {
    requireSupportedProfile(refused);
  }).toThrow(expect.objectContaining({ status: 400, code: 'EXECUTION_PROFILE_UNAVAILABLE' }));
  expect(() => {
    requireSupportedProfile(refused);
  }).toThrow(/LINEAR_KEY to reference a Secret/u);
});

test('a Secret for another origin than the MCP URL is refused', () => {
  const accepted = config(linearInterface, npm, { LINEAR_KEY: linearSecret });
  const row = (destinations: string[]) => ({
    name: 'linear',
    use: 'trial' as const,
    destinations,
    auth: { type: 'static' as const },
  });
  expect(secretMatches(row(['https://mcp.linear.app']), linearSecret, accepted)).toBe(true);
  expect(secretMatches(row(['https://api.linear.app']), linearSecret, accepted)).toBe(false);
});

test('a Secret with another name never matches the reference', () => {
  const accepted = config(linearInterface, npm, { LINEAR_KEY: linearSecret });
  const row = {
    name: 'other',
    use: 'trial' as const,
    destinations: ['https://mcp.linear.app'],
    auth: { type: 'static' as const },
  };
  expect(secretMatches(row, linearSecret, accepted)).toBe(false);
});

test.each(['model', 'sandbox'] as const)('a %s Secret never matches a trial reference', (use) => {
  const accepted = config(linearInterface, npm, { LINEAR_KEY: linearSecret });
  const row = {
    name: 'linear',
    use,
    destinations: ['https://mcp.linear.app'],
    auth: { type: 'static' as const },
  };
  expect(secretMatches(row, linearSecret, accepted)).toBe(false);
});

test('Codex with a header prefix it cannot apply is refused', () => {
  const refused = config(
    { ...linearInterface, auth: { header: 'X-Api-Key', key_env: 'LINEAR_KEY', prefix: 'Token ' } },
    npm,
    { LINEAR_KEY: linearSecret },
  );
  expect(() => {
    requireSupportedProfile(refused);
  }).toThrow(expect.objectContaining({ status: 400, code: 'EXECUTION_PROFILE_UNAVAILABLE' }));
  expect(() => {
    requireSupportedProfile(refused);
  }).toThrow(/Codex can send the MCP credential only/u);
});

const oauthRow = (destinations: string[], resource = linearInterface.url) => ({
  name: 'linear',
  use: 'trial',
  status: 'active',
  check_status: 'authorized',
  destinations,
  auth: {
    type: 'oauth2' as const,
    flow: 'authorization_code' as const,
    issuer: 'https://oauth.example.com',
    client_id: 'fixture-client',
    client_auth: 'none' as const,
    scopes: [],
    resource,
  },
});
const readiness = (row: ReturnType<typeof oauthRow>, interfaceConfig: object = linearInterface) => {
  const database = openDatabase('postgresql://fixture@127.0.0.1:1/malm');
  const dialect = new PgDialect();
  const tx: Transaction = new NodePgTransaction(
    dialect,
    new NodePgSession(database.$client, dialect, undefined),
    undefined,
  );
  // The readiness query selects status, check_status, name, use, auth and destinations.
  Object.defineProperty(database.$client, 'query', {
    value: () =>
      Promise.resolve({
        rows: [[row.status, row.check_status, row.name, row.use, row.auth, row.destinations]],
      }),
  });
  return executionCredentialReadiness(
    tx,
    config(interfaceConfig, npm, { LINEAR_KEY: linearSecret }),
  ).finally(() => database.$client.end());
};

test('an OAuth Secret for the MCP server origin supplies HTTP MCP auth', async () => {
  expect(await readiness(oauthRow(['https://mcp.linear.app']))).toMatchObject({ blockers: [] });
});

test('an OAuth Secret for another origin or resource than the MCP URL is refused', async () => {
  for (const row of [
    oauthRow(['https://api.linear.app']),
    oauthRow(['https://mcp.linear.app'], 'https://mcp.linear.app/other'),
  ]) {
    expect((await readiness(row)).blockers).toStrictEqual([
      expect.objectContaining({ code: 'SECRET_NOT_READY' }),
    ]);
  }
});

test('an OAuth Secret is still refused for a stdio MCP eval', async () => {
  const stdio = { kind: 'mcp-stdio', server_name: 'linear', command: 'linear-mcp' };
  expect((await readiness(oauthRow(['https://mcp.linear.app']), stdio)).blockers).toStrictEqual([
    expect.objectContaining({ code: 'EXECUTION_PROFILE_UNAVAILABLE' }),
  ]);
});
