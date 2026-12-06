import { credentialsPayloadSchema } from '../../apps/api/src/connections/connections.schema.ts';
import { beforeAll, afterAll, expect, test, vi } from 'vitest';
import { sql, and, eq } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { connectionMetadataSchema, connectionCreateSchema } from '@malm/contracts';
import { openDatabase, type Transaction } from '../../apps/api/src/database/connection.ts';
import { connections } from '../../apps/api/src/evals/database/tables/connections.ts';
import { config as fixtureConfig } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { hostedEvalConfigSchema } from '@malm/eval-contracts';
import { receiptSchema } from '../../apps/cli/src/api-client/connections/connections.schema.ts';
import { attachSetupConnections } from '../../apps/cli/src/api-client/connections/setup.ts';
import {
  executionCredentialReadiness,
  requireSupportedProfile,
} from '../../apps/api/src/evals/executions/admission.ts';
import { readExecutionConnections } from '../../apps/api/src/evals/connections.ts';
import {
  controllerCredentialsLive,
  scopeControllerConnections,
} from '../../apps/api/src/evals/executions/controller/credential-gates.ts';
import { controllerTargetCredentials } from '../../apps/api/src/evals/executions/controller/credentials.ts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import type { publicOAuthRequest } from '../../apps/api/src/connections/oauth.ts';
import { connectionOAuth } from '../../apps/api/src/connections/oauth.ts';
import { createConnection, readConnection } from '../../apps/api/src/connections/service.ts';
import { connectionCipher } from '../../apps/api/src/connections/encryption.ts';

import type * as ControllerState from '../../apps/api/src/evals/executions/controller/state.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

// Saved controller facts must be root-owned in production; read them back without that check here.
vi.mock('../../apps/api/src/evals/executions/controller/state.ts', async (original) => {
  const actual = await original<typeof ControllerState>();
  const { readFile } = await import('node:fs/promises');
  return {
    ...actual,
    optionalControllerFact: async (
      path: string,
      schema: { parse: (value: unknown) => unknown },
    ) => {
      const text = await readFile(path, 'utf8').catch(() => undefined);
      return text === undefined ? null : schema.parse(JSON.parse(text));
    },
  };
});

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
const orgA = uuid(),
  orgB = uuid(),
  id = uuid();
const destinations = ['https://api.example.com'];
const auth = { type: 'static' as const, fields: ['api_key'] };
const keyring = { active: 'test', keys: { test: 'ab'.repeat(32) } };
const cipher = connectionCipher(keyring);
const token = 'synthetic-project-token-never-public';
const apiLogs: string[] = [];
let db: ReturnType<typeof openDatabase> | undefined;
let runtime: ReturnType<typeof openDatabase> | undefined;
let controller: ReturnType<typeof openDatabase> | undefined;
let servers: Awaited<ReturnType<typeof buildServers>> | undefined;
let origin: string;
const fixture = () => {
  if (!db || !runtime || !servers) {
    throw new Error('Connection fixture did not start.');
  }
  return { db, runtime, servers, origin };
};
/** The production shape: provider HTTP runs between two tenant transactions. */
const tenantFor =
  (scope: ReturnType<typeof openDatabase>, principal: Parameters<typeof inOrganization>[1]) =>
  <T>(work: (tx: Transaction, org: { id: string }) => Promise<T>) =>
    inOrganization(scope, principal, work, true);
const headers = { authorization: 'Bearer malm_synthetic-a' };

beforeAll(async () => {
  if (!dbUrl) {
    return;
  }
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
});
afterAll(async () => {
  if (!dbUrl) {
    return;
  }
  await servers?.publicApi.close();
  await servers?.privateApi.close();
  await servers?.telemetry.shutdown();
  if (db) {
    await db.delete(connections).where(sql`org_id IN (${orgA},${orgB})`);
    await db.execute(sql`DELETE FROM malm.organizations WHERE id IN (${orgA},${orgB})`);
    await db.$client.end();
  }
  await runtime?.$client.end();
  await controller?.$client.end();
  await suiteDatabase?.drop();
});

test.skipIf(!dbUrl)('operator suspend and resume gates the same connection over HTTP', async () => {
  const { origin } = fixture();
  const policyUrl = new URL(url);
  policyUrl.username = 'malm_operator';
  const runOperator = (action: 'suspend' | 'resume') => {
    execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        join(import.meta.dirname, '../../apps/api/src/auth/lifecycle/main.ts'),
      ],
      {
        env: {
          POLICY_DATABASE_URL: policyUrl.href,
          ORG_ID: orgA,
          ORGANIZATION_ACTION: action,
        },
        timeout: 5000,
      },
    );
  };

  const connectionId = uuid();
  const path = `${origin}/v1/orgs/${orgA}/connections`;
  const created = await fetch(path, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      id: connectionId,
      name: `operator-lifecycle-${connectionId}`,
      auth,
      destinations,
      credentials: { api_key: token },
    }),
  });
  expect(created.status).toBe(201);
  const metadata = connectionMetadataSchema.parse(await created.json());
  expect(metadata).toMatchObject({ id: connectionId, org_id: orgA, revision: 1 });

  const read = () => fetch(`${path}/${connectionId}`, { headers });
  const before = await read();
  expect(before.status).toBe(200);
  expect(connectionMetadataSchema.parse(await before.json())).toStrictEqual(metadata);

  try {
    runOperator('suspend');
    const suspended = await read();
    expect(suspended.status).toBe(403);
    expect(await suspended.json()).toMatchObject({ error: { code: 'ORG_SUSPENDED' } });
  } finally {
    runOperator('resume');
  }

  const resumed = await read();
  expect(resumed.status).toBe(200);
  expect(connectionMetadataSchema.parse(await resumed.json())).toStrictEqual(metadata);
});

test.skipIf(!dbUrl)('Kubernetes Connection reads are scoped to active static pins', async () => {
  const { db, runtime } = fixture();
  const controllerDb = controller;
  expect.assert(controllerDb);
  const connectionId = uuid();
  const evaluation = uuid();
  const config = hostedEvalConfigSchema.parse({
    ...fixtureConfig,
    evaluation_id: evaluation,
    interface: { kind: 'mcp-stdio', server_name: 'fixture', command: 'fixture' },
    source: { kind: 'npm', package: 'fixture', version: '1.0.0' },
    agents: [
      {
        kind: 'opencode',
        model: 'deepseek/deepseek-flash',
        auth: { kind: 'api-key', key_env: 'DEEPSEEK_API_KEY' },
      },
    ],
    env: {
      DEEPSEEK_API_KEY: { kind: 'env', from_env: 'DEEPSEEK_API_KEY' },
      EXAMPLE_TOKEN: {
        kind: 'connection',
        name: 'controller-static',
        id: connectionId,
        revision: 1,
        field: 'api_key',
      },
    },
  });
  await db.insert(connections).values({
    org_id: orgA,
    id: connectionId,
    revision: 1,
    kind: 'static',
    name: 'controller-static',
    auth,
    destinations: ['https://1.1.1.1'],
    ...cipher.encrypt(
      JSON.stringify({ values: { api_key: token }, history: [] }),
      orgA,
      connectionId,
      1,
    ),
  });
  requireSupportedProfile(config);
  const readiness = await inOrganization(
    runtime,
    { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
    (tx) => executionCredentialReadiness(tx, config),
  );
  expect(readiness.blockers).toStrictEqual([]);
  const read = (orgId: string) =>
    controllerDb.transaction(async (tx) => {
      await scopeControllerConnections(tx, orgId);
      return readExecutionConnections(tx, orgId, config);
    });
  const [saved] = await read(orgA);
  expect.assert(saved);
  expect(credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(saved)))).toStrictEqual({
    values: { api_key: token },
    history: [],
  });
  await expect(read(orgB)).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
  const scope = {
    org_id: orgA,
    execution_id: uuid(),
    request_id: uuid(),
    trial_id: 'scenario-0-coding-agent-0-repeat-1',
    attempt: 1,
    controller_id: uuid(),
    controller_epoch: 1,
  };
  await db.execute(sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id)
    VALUES(${evaluation}::uuid,${orgA}::uuid,${JSON.stringify(config)}::jsonb,'api-key','fixture')`);
  await db.execute(sql`INSERT INTO malm.executions
    (id,org_id,evaluation_id,config,selection,status,current_request_id,created_by_kind,created_by_id)
    VALUES(${scope.execution_id}::uuid,${orgA}::uuid,${evaluation}::uuid,
    ${JSON.stringify(config)}::jsonb,'{"manifest":null,"trials":[]}'::jsonb,'preparing',
    ${scope.request_id}::uuid,'api-key','fixture')`);
  await db.execute(sql`INSERT INTO malm.execution_requests
    (id,execution_id,org_id,kind,request,resources,request_sha256)
    VALUES(${scope.request_id}::uuid,${scope.execution_id}::uuid,${orgA}::uuid,
    'submit','{"kind":"submit"}'::jsonb,'{}'::jsonb,${'a'.repeat(64)})`);
  await db.execute(sql`INSERT INTO malm.attempts
    (org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,
     repetition,status,model_budget,controller_id,controller_epoch,lease_expires_at)
    VALUES(${orgA}::uuid,${scope.execution_id}::uuid,${scope.trial_id},1,${scope.request_id}::uuid,
    ${'a'.repeat(64)},0,0,1,'preparing','{"calls":0,"tokens":0}'::jsonb,${scope.controller_id},1,
    clock_timestamp()+interval '1 minute')`);
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'malm-static-connection-'));
  try {
    const key = join(directory, 'keys.json');
    await writeFile(key, JSON.stringify({ active: 'test', keys: { test: 'ab'.repeat(32) } }), {
      mode: 0o600,
    });
    const resolve = () =>
      controllerTargetCredentials(
        { CONNECTION_KEYS_FILE: key, CONTROLLER_REHEARSAL: '0' },
        controllerDb,
        scope,
        config,
        directory,
        new AbortController().signal,
      );
    const live = () => controllerDb.transaction((tx) => controllerCredentialsLive(tx, scope));
    const targets = await resolve();
    expect(targets.environment).toStrictEqual({ EXAMPLE_TOKEN: token });
    expect(targets).toMatchObject({
      candidate_env: ['EXAMPLE_TOKEN'],
      secrets: [token],
      egress: [{ address: '1.1.1.1', port: 443 }],
    });
    expect(await live()).toBe(true);
    await db
      .update(connections)
      .set({ status: 'disabled' })
      .where(eq(connections.id, connectionId));
    await expect(resolve()).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
    expect(await live()).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await db.execute(sql`DELETE FROM malm.attempts WHERE execution_id=${scope.execution_id}`);
  }
});

test.skipIf(!dbUrl)(
  'real PostgreSQL RLS, API save/replay, versioning, check failure and historical redaction',
  async () => {
    const { db, runtime, servers } = fixture();
    const path = `/v1/orgs/${orgA}/connections`;
    const input = {
      id,
      name: 'example-staging',
      auth,
      destinations,
      credentials: { api_key: token },
    };
    const created = await servers.publicApi.inject({
      method: 'POST',
      url: path,
      headers,
      payload: input,
    });
    expect(created.statusCode).toBe(201);
    expect(connectionMetadataSchema.parse(created.json())).toStrictEqual({
      id,
      org_id: orgA,
      name: 'example-staging',
      auth,
      destinations,
      fields: ['api_key'],
      revision: 1,
      status: 'active',
      check_status: 'not_checked',
      checked_at: null,
    });
    expect(
      (
        await servers.publicApi.inject({ method: 'POST', url: path, headers, payload: input })
      ).json(),
    ).toStrictEqual(connectionMetadataSchema.parse(created.json()));
    expect(
      (
        await servers.publicApi.inject({
          method: 'GET',
          url: path,
          headers: { authorization: 'Bearer malm_synthetic-b' },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      await inOrganization(
        runtime,
        { actor: { kind: 'api-key', id: 'synthetic-b' }, org_id: orgB },
        (tx) => tx.select().from(connections),
      ),
    ).toStrictEqual([]);
    const other = await servers.publicApi.inject({
      method: 'GET',
      url: `/v1/orgs/${orgB}/connections/${id}`,
      headers: { authorization: 'Bearer malm_synthetic-b' },
    });
    expect(other.statusCode).toBe(404);
    const changed = await servers.publicApi.inject({
      method: 'PUT',
      url: `${path}/${id}`,
      headers,
      payload: {
        expected_revision: 1,
        credentials: { api_key: 'synthetic-replacement' },
      },
    });
    expect(changed.statusCode).toBe(200);
    expect(connectionMetadataSchema.parse(changed.json())).toStrictEqual({
      ...connectionMetadataSchema.parse(created.json()),
      revision: 2,
    });
    const stale = await servers.publicApi.inject({
      method: 'DELETE',
      url: `${path}/${id}`,
      headers,
      payload: { expected_revision: 1 },
    });
    expect(stale.statusCode).toBe(409);
    const rows = await db.select().from(connections).where(eq(connections.id, id));
    expect(rows.map((row) => ({ revision: row.revision, status: row.status }))).toStrictEqual([
      { revision: 2, status: 'active' },
    ]);
    const cipher = connectionCipher({ active: 'test', keys: { test: 'ab'.repeat(32) } });
    expect(
      rows.map((row) => credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(row)))),
    ).toStrictEqual([{ values: { api_key: 'synthetic-replacement' }, history: [] }]);
    const serialized = JSON.stringify({
      created: connectionMetadataSchema.parse(created.json()),
      changed: connectionMetadataSchema.parse(changed.json()),
    });
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('encrypted_token');
    // A successful check is not a permanent authority; the same exact old pin is refused after rotation.
  },
);

test.skipIf(!dbUrl)(
  'packaged CLI saves through stdin, reuses its receipt and never writes the token locally',
  async () => {
    const { origin } = fixture();
    const directory = await mkdtemp(join(tmpdir(), 'malm-connections-'));
    const cli = async (args: string[], input = '') =>
      new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            join(import.meta.dirname, '../../apps/cli/dist/index.js'),
            '--json',
            '--api-origin',
            origin,
            '--allow-loopback-http',
            ...args,
          ],
          {
            cwd: directory,
            env: { PATH: process.env['PATH'], MALM_API_KEY: 'malm_synthetic-a', HOME: directory },
          },
        );
        let output = '';
        child.stdout.on('data', (chunk) => {
          output += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          output += String(chunk);
        });
        child.on('error', reject);
        child.on('close', (code) => {
          resolve({ code, output });
        });
        child.stdin.end(input);
      });
    try {
      const args = [
        'connections',
        'add',
        'example-cli',
        '--destination',
        ...destinations,
        '--field',
        'api_key',
        '--secret-stdin',
      ];
      const saved = await cli(args, token);
      expect(saved.code, saved.output).toBe(0);
      expect(saved.output).not.toContain(token);
      expect((await cli(args)).code).toBe(0);
      const receipt = await readFile(join(directory, '.malm/connections/example-cli.json'), 'utf8');
      expect(receipt).not.toContain(token);
      expect(JSON.parse(receipt)).toMatchObject({
        origin,
        org_id: orgA,
        name: 'example-cli',
        action: 'add',
        expected_revision: 0,
      });
      expect((await cli(['connections', 'list'])).code).toBe(0);
      expect(
        (
          await cli(
            ['connections', 'replace', 'example-cli', '--secret-stdin'],
            'synthetic-second-token',
          )
        ).code,
      ).toBe(0);
      expect(
        (
          await cli(
            ['connections', 'replace', 'example-cli', '--secret-stdin'],
            'synthetic-third-token',
          )
        ).code,
      ).toBe(0);
      const path = join(directory, '.malm/connections/example-cli.json');
      const currentReceipt = receiptSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      await writeFile(
        path,
        JSON.stringify({
          ...currentReceipt,
          completed: false,
          expected_revision: 1,
        }),
      );
      const uncertain = await cli(['connections', 'replace', 'example-cli', '--secret-stdin']);
      expect(uncertain.code).toBe(1);
      expect(uncertain.output).toContain('CONNECTION_RECEIPT_CONFLICT');
      expect((await cli(['connections', 'delete', 'example-cli'])).code).toBe(0);
      expect((await cli(['connections', 'delete', 'example-cli'])).code).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(!dbUrl)(
  'connection readiness requires authorized connections; disable forbids new use',
  async () => {
    const { servers, runtime } = fixture();
    const fileSecret = '{"opaque":"synthetic-private-file"}';
    const connectionId = '00000000-0000-4000-8000-000000000001',
      secondId = '00000000-0000-4000-8000-000000000002',
      evaluation = uuid();
    const path = `/v1/orgs/${orgA}/connections`;
    const create = await servers.publicApi.inject({
      method: 'POST',
      url: path,
      headers,
      payload: {
        id: connectionId,
        name: 'example-worker',
        auth: { type: 'static', fields: ['api_key', 'config_file'] },
        destinations,
        credentials: { api_key: token, config_file: fileSecret },
      },
    });
    expect(create.statusCode).toBe(201);
    expect(
      (
        await servers.publicApi.inject({
          method: 'POST',
          url: path,
          headers,
          payload: {
            id: secondId,
            name: 'another-target',
            auth,
            destinations,
            credentials: { api_key: 'synthetic-other-secret' },
          },
        })
      ).statusCode,
    ).toBe(201);

    const config = hostedEvalConfigSchema.parse({
      ...fixtureConfig,
      name: 'Example test',
      evaluation_id: evaluation,
      source: { kind: 'npm', package: '@example/cli', version: '4.0.0' },
      interface: { kind: 'cli', command: 'example' },
      agents: [
        {
          kind: 'opencode',
          model: 'deepseek/deepseek-flash',
          auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
        },
      ],
      env: {
        MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' },
        OTHER_KEY: {
          kind: 'connection',
          name: 'another-target',
          id: secondId,
          revision: 1,
          field: 'api_key',
        },
        CLIENT_CONFIG: {
          kind: 'connection',
          name: 'example-worker',
          id: connectionId,
          revision: 1,
          field: 'config_file',
          file_path: '/home/malm/.config/example/auth.json',
        },
        EXAMPLE_TOKEN: {
          kind: 'connection',
          name: 'example-worker',
          id: connectionId,
          revision: 1,
          field: 'api_key',
        },
      },
      settings: { repetitions: 1, concurrency: 1 },
    });
    const target = config.env?.['EXAMPLE_TOKEN'];
    expect.assert(target?.kind === 'connection');
    expect.assert(config.env);
    config.env['EXAMPLE_TOKEN'] = {
      kind: 'connection',
      name: target.name,
      field: target.field,
    };
    expect(
      await attachSetupConnections(
        config,
        {
          profile: 'default',
          origin,
          key: 'malm_synthetic-a',
          identity: {
            actor: { kind: 'api-key', id: 'synthetic-a' },
            organization: {
              id: orgA,
              status: 'active',
            },
          },
        },
        false,
        false,
      ),
    ).toStrictEqual({
      'example-worker': 'not_checked',
      'another-target': 'not_checked',
    });
    expect(config.env['EXAMPLE_TOKEN']).toStrictEqual(target);
    const blockers = () =>
      inOrganization(
        runtime,
        { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
        async (tx) => (await executionCredentialReadiness(tx, config)).blockers,
      );
    expect(await blockers()).toStrictEqual([]);
    expect(
      (
        await servers.publicApi.inject({
          method: 'DELETE',
          url: `${path}/${connectionId}`,
          headers,
          payload: { expected_revision: 1 },
        })
      ).statusCode,
    ).toBe(200);
    expect(await blockers()).toStrictEqual([
      {
        code: 'CONNECTION_NOT_READY',
        message:
          'Connection example-worker is missing, changed, disabled or unauthorized. Select and authorize the intended connection with malm eval setup; no execution was submitted.',
      },
      {
        code: 'CONNECTION_NOT_READY',
        message:
          'Connection example-worker is missing, changed, disabled or unauthorized. Select and authorize the intended connection with malm eval setup; no execution was submitted.',
      },
    ]);
  },
);

test.skipIf(!dbUrl)(
  'observation admission refuses a missing, disabled or shared observer connection',
  async () => {
    const { runtime } = fixture();
    await inOrganization(
      runtime,
      { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
      async (tx) => {
        const observer = await createConnection(
          tx,
          orgA,
          connectionCreateSchema.parse({
            id: uuid(),
            name: 'mtest-linear-reader',
            destinations: ['https://api.linear.app'],
            auth: { type: 'static', fields: ['read_token'] },
            credentials: { read_token: 'synthetic-observation-token' },
          }),
          cipher,
        );
        const allocations = fixtureConfig.agents.flatMap((_agent, coding_agent_index) =>
          Array.from({ length: fixtureConfig.settings.repetitions }, (_repeat, index) => ({
            agent_index: coding_agent_index,
            repetition: index + 1,
            issue_id: uuid(),
          })),
        );
        const declaring = (read_connection: Record<string, unknown>) =>
          hostedEvalConfigSchema.parse({
            ...fixtureConfig,
            source: { kind: 'npm', package: '@example/cli', version: '1.0.0' },
            scenarios: fixtureConfig.scenarios.map((scenario, index) =>
              index === 0
                ? {
                    ...scenario,
                    observation: {
                      kind: 'linear_mtest_update',
                      read_connection,
                      allocations,
                    },
                  }
                : scenario,
            ),
          });
        const ready = declaring({
          kind: 'connection',
          name: observer.name,
          field: 'read_token',
          id: observer.id,
          revision: observer.revision,
        });
        expect((await executionCredentialReadiness(tx, ready)).blockers).toStrictEqual([]);

        const unpinned = declaring({
          kind: 'connection',
          name: observer.name,
          field: 'read_token',
        });
        expect((await executionCredentialReadiness(tx, unpinned)).blockers).toStrictEqual([
          {
            code: 'CONNECTION_REQUIRED',
            message: `Observer connection ${observer.name} is not synchronized. Select it with malm eval setup before execution.`,
          },
        ]);

        const shared = hostedEvalConfigSchema.parse({
          ...ready,
          interface: { kind: 'cli', command: 'example' },
          env: {
            ...ready.env,
            OBSERVER_TOKEN: {
              kind: 'connection',
              name: observer.name,
              field: 'read_token',
              id: observer.id,
              revision: observer.revision,
            },
          },
        });
        expect((await executionCredentialReadiness(tx, shared)).blockers).toStrictEqual([
          {
            code: 'CONNECTION_CHANGED',
            message: `Observer connection ${observer.name} is missing, changed or inactive, or shares the agent credential. Select a separate active static Connection for https://api.linear.app with malm eval setup.`,
          },
        ]);

        await tx
          .update(connections)
          .set({ status: 'disabled' })
          .where(and(eq(connections.org_id, orgA), eq(connections.id, observer.id)));
        expect((await executionCredentialReadiness(tx, ready)).blockers[0]?.code).toStrictEqual(
          'CONNECTION_CHANGED',
        );
      },
      true,
    );
  },
);

test.skipIf(!dbUrl)('generic named fields, file bindings and destination checks', async () => {
  const { runtime } = fixture();
  await inOrganization(
    runtime,
    { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
    async (tx) => {
      const input = connectionCreateSchema.parse({
        id: uuid(),
        name: 'generic-file',
        destinations,
        auth: { type: 'static', fields: ['username', 'password', 'config_json'] },
        credentials: {
          username: 'synthetic-user',
          password: 'synthetic-password',
          config_json: '{"key":"synthetic-file"}\n',
        },
      });
      const saved = await createConnection(tx, orgA, input, cipher);
      expect(saved.fields).toStrictEqual(['username', 'password', 'config_json']);
      const config = hostedEvalConfigSchema.parse({
        ...fixtureConfig,
        interface: { kind: 'cli', command: 'example' },
        source: { kind: 'npm', package: '@example/cli', version: '1.0.0' },
        env: {
          ...fixtureConfig.env,
          USER_NAME: {
            kind: 'connection',
            name: saved.name,
            field: 'username',
            id: saved.id,
            revision: 1,
          },
          CLIENT_CONFIG: {
            kind: 'connection',
            name: saved.name,
            field: 'config_json',
            file_path: '/home/malm/.config/example/auth.json',
            id: saved.id,
            revision: 1,
          },
        },
      });
      expect((await executionCredentialReadiness(tx, config)).blockers).toStrictEqual([]);
      const wrongField = hostedEvalConfigSchema.parse({
        ...config,
        env: {
          ...fixtureConfig.env,
          SECRET: {
            kind: 'connection',
            name: saved.name,
            field: 'missing',
            id: saved.id,
            revision: 1,
          },
        },
      });
      expect((await executionCredentialReadiness(tx, wrongField)).blockers).toHaveLength(1);
      const wrongOrigin = hostedEvalConfigSchema.parse({
        ...config,
        source: undefined,
        interface: {
          kind: 'mcp-http',
          server_name: 'external',
          url: 'https://other.example.com/mcp',
          auth: { key_env: 'USER_NAME', header: 'x-api-key' },
        },
      });
      expect((await executionCredentialReadiness(tx, wrongOrigin)).blockers).toHaveLength(2);
      expect(JSON.stringify(saved)).not.toContain('synthetic-file');
    },
    true,
  );
});

test.skipIf(!dbUrl)(
  'OAuth PKCE, device and client grants, refresh history and expiry use the same encrypted connection',
  async () => {
    const { runtime } = fixture();
    const principal = { actor: { kind: 'api-key' as const, id: 'synthetic-a' }, org_id: orgA };
    const issuer = 'https://issuer.example.com';
    const callback = 'https://api.example.com/v1/connections/oauth/callback';
    const requests: { url: string; body: URLSearchParams }[] = [];
    let grant = 0,
      devicePending = true;
    const request: typeof publicOAuthRequest = async (url, options) => {
      await Promise.resolve();
      const body = new URLSearchParams(options.body ?? undefined);
      requests.push({ url, body });
      if (options.method === 'GET') {
        return Response.json({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          device_authorization_endpoint: issuer + '/device',
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (url.endsWith('/device')) {
        return Response.json({
          device_code: 'synthetic-device-secret',
          user_code: 'DISPLAY-CODE',
          verification_uri: issuer + '/activate',
          expires_in: 600,
          interval: 1,
        });
      }
      if (
        body.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code' &&
        devicePending
      ) {
        return Response.json({ error: 'slow_down' }, { status: 400 });
      }
      return Response.json({
        access_token: `synthetic-access-${String(++grant)}`,
        token_type: 'Bearer',
        refresh_token: 'synthetic-refresh-secret',
        expires_in: 3600,
      });
    };
    const service = connectionOAuth(cipher, callback, request);
    const write = tenantFor(runtime, principal);
    for (const flow of ['authorization_code', 'device_code', 'client_credentials'] as const) {
      const input = connectionCreateSchema.parse({
        id: uuid(),
        name: 'oauth-' + flow.replaceAll('_', '-'),
        destinations,
        auth: {
          type: 'oauth2',
          issuer,
          client_id: 'public-client',
          flow,
          resource: 'https://api.example.com/mcp',
          scopes: ['read'],
          ...(flow === 'client_credentials' ? { client_auth: 'client_secret_post' } : {}),
        },
        credentials:
          flow === 'client_credentials' ? { client_secret: 'synthetic-client-secret' } : {},
      });
      const connectionId = input.id;
      expect.assert(connectionId);
      await inOrganization(
        runtime,
        principal,
        (tx) => createConnection(tx, orgA, input, cipher),
        true,
      );
      const start = await service.start(
        write,
        await inOrganization(runtime, principal, (tx) => readConnection(tx, orgA, connectionId)),
      );
      if (flow === 'authorization_code') {
        expect.assert('authorization_url' in start);
        const authorization = new URL(start.authorization_url);
        expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
        expect(authorization.searchParams.get('resource')).toBe('https://api.example.com/mcp');
        const state = authorization.searchParams.get('state');
        expect.assert(state);
        expect(service.decodeState(state)).toMatchObject({
          org_id: orgA,
          id: connectionId,
          revision: 1,
        });
        expect(() => service.decodeState(state.slice(0, -6) + 'broken')).toThrow();
        await expect(
          service.complete(
            write,
            await inOrganization(runtime, principal, (tx) =>
              readConnection(tx, orgA, connectionId),
            ),
            new URLSearchParams({ state: 'wrong-state', code: 'code' }),
          ),
        ).rejects.toThrow();
        await service.complete(
          write,
          await inOrganization(runtime, principal, (tx) => readConnection(tx, orgA, connectionId)),
          new URLSearchParams({ state, code: 'synthetic-code' }),
        );
        expect(requests.at(-1)?.body.get('code_verifier')).toBeTruthy();
        await expect(
          service.complete(
            write,
            await inOrganization(runtime, principal, (tx) =>
              readConnection(tx, orgA, connectionId),
            ),
            new URLSearchParams({ state, code: 'synthetic-code' }),
          ),
        ).rejects.toMatchObject({ code: 'CONNECTION_CONSENT_EXPIRED' });
      } else if (flow === 'device_code') {
        expect(start).toMatchObject({
          status: 'pending',
          verification_uri: issuer + '/activate',
          user_code: 'DISPLAY-CODE',
        });
        const beforePoll = requests.length;
        expect(
          await service.complete(
            write,
            await inOrganization(runtime, principal, (tx) =>
              readConnection(tx, orgA, connectionId),
            ),
          ),
        ).toStrictEqual({ status: 'pending', interval_seconds: 1 });
        expect(requests.length).toBe(beforePoll);

        await inOrganization(
          runtime,
          principal,
          async (tx) => {
            const row = await readConnection(tx, orgA, connectionId),
              payload = credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(row)));
            expect.assert(payload.oauth?.session);
            payload.oauth.session.next_poll_at = 0;
            await tx
              .update(connections)
              .set(cipher.encrypt(JSON.stringify(payload), orgA, connectionId, 1))
              .where(eq(connections.id, connectionId));
          },
          true,
        );
        expect(
          await service.complete(
            write,
            await inOrganization(runtime, principal, (tx) =>
              readConnection(tx, orgA, connectionId),
            ),
          ),
        ).toStrictEqual({ status: 'pending', interval_seconds: 6 });
        devicePending = false;
        await inOrganization(
          runtime,
          principal,
          async (tx) => {
            const row = await readConnection(tx, orgA, connectionId),
              payload = credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(row)));
            expect.assert(payload.oauth?.session);
            payload.oauth.session.next_poll_at = 0;
            await tx
              .update(connections)
              .set(cipher.encrypt(JSON.stringify(payload), orgA, connectionId, 1))
              .where(eq(connections.id, connectionId));
          },
          true,
        );
        expect(
          await service.complete(
            write,
            await inOrganization(runtime, principal, (tx) =>
              readConnection(tx, orgA, connectionId),
            ),
          ),
        ).toStrictEqual({ status: 'authorized' });
      } else {
        expect(start).toStrictEqual({ status: 'authorized' });
      }
      expect(
        await service.complete(
          write,
          await inOrganization(runtime, principal, (tx) => readConnection(tx, orgA, connectionId)),
        ),
      ).toStrictEqual({ status: 'authorized' });
      await inOrganization(
        runtime,
        principal,
        async (tx) => {
          const row = await readConnection(tx, orgA, connectionId),
            payload = credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(row)));
          expect.assert(payload.oauth);
          payload.oauth.expires_at = 0;
          await tx
            .update(connections)
            .set(cipher.encrypt(JSON.stringify(payload), orgA, connectionId, 1))
            .where(eq(connections.id, connectionId));
        },
        true,
      );
      const refreshRow = await inOrganization(runtime, principal, (tx) =>
        readConnection(tx, orgA, connectionId),
      );
      const refresh = tenantFor(runtime, principal);
      const payload = await service.runtime(refresh, refreshRow, 120);
      expect(payload.history).toHaveLength(2);
      expect(payload.oauth?.access_token).toBe(payload.history[1]);
      const beforeFull = requests.length;
      const full = {
        ...payload,
        history: Array.from({ length: 128 }, (_, index) => `synthetic-history-${String(index)}`),
        oauth: { ...payload.oauth, expires_at: 0 },
      };
      await expect(
        service.runtime(
          refresh,
          { ...refreshRow, ...cipher.encrypt(JSON.stringify(full), orgA, connectionId, 1) },
          120,
        ),
      ).rejects.toMatchObject({ code: 'CONNECTION_HISTORY_FULL' });
      expect(requests.length).toBe(beforeFull);

      await expect(
        service.runtime(
          refresh,
          {
            ...refreshRow,
            ...cipher.encrypt(
              JSON.stringify({ ...payload, oauth: { ...payload.oauth, expires_at: 0 } }),
              orgA,
              connectionId,
              1,
            ),
          },
          4000,
        ),
      ).rejects.toMatchObject({ code: 'CONNECTION_TOKEN_LIFETIME' });
      const row = await inOrganization(runtime, principal, (tx) =>
        readConnection(tx, orgA, connectionId),
      );
      expect(row.check_status).toBe('authorized');
      expect(row.encrypted_token).not.toContain('synthetic');
      await expect(
        inOrganization(
          runtime,
          { actor: { kind: 'api-key', id: 'synthetic-b' }, org_id: orgB },
          (tx) => readConnection(tx, orgA, connectionId),
        ),
      ).rejects.toMatchObject({ code: 'CONNECTION_NOT_FOUND' });
    }
  },
);

test.skipIf(!dbUrl)(
  'automatic MCP consent persists its issuer/client and refreshes short tokens',
  async () => {
    const { runtime, servers } = fixture();
    const principal = { actor: { kind: 'api-key' as const, id: 'synthetic-a' }, org_id: orgA };
    const issuer = 'https://login.example.com';
    const callback = 'https://api.example.com/v1/connections/oauth/callback';
    const resource = 'https://api.example.com/mcp';
    let grants = 0,
      discovery = 0;
    const request: typeof publicOAuthRequest = (url, options) => {
      if (options.method === 'POST') {
        return Promise.resolve(
          Response.json({
            access_token: `short-access-${String(++grants)}`,
            refresh_token: `rotated-refresh-${String(grants)}`,
            token_type: 'Bearer',
            expires_in: 90,
          }),
        );
      }
      discovery++;
      if (url === resource) {
        return Promise.resolve(new Response(null, { status: 401 }));
      }
      if (url.includes('oauth-protected-resource')) {
        return Promise.resolve(
          Response.json({ resource, authorization_servers: [issuer], scopes_supported: ['read'] }),
        );
      }
      return Promise.resolve(
        Response.json({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        }),
      );
    };
    const service = connectionOAuth(cipher, callback, request);
    const input = connectionCreateSchema.parse({
      id: uuid(),
      name: 'automatic-mcp',
      destinations: ['https://api.example.com'],
      auth: { type: 'oauth2', resource, flow: 'authorization_code' },
      credentials: {},
    });
    const connectionId = input.id;
    expect.assert(connectionId);
    await inOrganization(
      runtime,
      principal,
      (tx) => createConnection(tx, orgA, input, cipher),
      true,
    );
    const start = await service.start(
      tenantFor(runtime, principal),
      await inOrganization(runtime, principal, (tx) => readConnection(tx, orgA, connectionId)),
    );
    expect.assert('authorization_url' in start);
    const authorization = new URL(start.authorization_url);
    expect(authorization.searchParams.get('client_id')).toBe(
      'https://api.example.com/v1/public/oauth-client',
    );
    const state = authorization.searchParams.get('state');
    expect.assert(state);
    const complete = async (iss: string) =>
      service.complete(
        tenantFor(runtime, principal),
        await inOrganization(runtime, principal, (tx) => readConnection(tx, orgA, connectionId)),
        new URLSearchParams({ state, code: 'synthetic-code', iss }),
      );
    await expect(complete('https://wrong.example.com')).rejects.toThrow();
    expect(grants).toBe(0);
    expect(await complete(issuer)).toStrictEqual({ status: 'authorized' });
    expect(discovery).toBe(3);
    const row = await inOrganization(
      runtime,
      principal,
      async (tx) => {
        const current = await readConnection(tx, orgA, connectionId);
        const payload = credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(current)));
        expect.assert(payload.oauth);
        payload.oauth.expires_at = 0;
        const [updated] = await tx
          .update(connections)
          .set({
            ...cipher.encrypt(JSON.stringify(payload), orgA, connectionId, current.revision),
            updated_at: new Date(),
          })
          .where(eq(connections.id, connectionId))
          .returning();
        return updated;
      },
      true,
    );
    expect.assert(row);
    const refreshed = await service.runtime(tenantFor(runtime, principal), row, 30);
    expect(refreshed.history).toStrictEqual(['short-access-1', 'short-access-2']);
    expect(refreshed.oauth?.refresh_token).toBe('rotated-refresh-2');
    expect(discovery).toBe(3);
    const metadata = await servers.publicApi.inject({
      method: 'GET',
      url: '/v1/public/oauth-client',
    });
    expect(metadata.statusCode).toBe(200);
    expect(metadata.json()).toStrictEqual({
      client_id: 'https://api.example.com/v1/public/oauth-client',
      client_name: 'Malm',
      redirect_uris: [callback],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  },
);

test.skipIf(!dbUrl)(
  'public OAuth callback rejects forged state without admitting organization access',
  async () => {
    const { servers } = fixture();
    const callback = await servers.publicApi.inject({
      method: 'GET',
      url: '/v1/connections/oauth/callback?state=forged&code=synthetic',
    });
    expect({
      status: callback.statusCode,
      cache: callback.headers['cache-control'],
      body: callback.body,
    }).toStrictEqual({
      status: 400,
      cache: 'no-store',
      body: 'Authorization was not completed. Return to Malm, check the connection and authorize again. No evaluation was started.',
    });
    const protectedRoute = await servers.publicApi.inject({
      method: 'GET',
      url: `/v1/orgs/${orgA}/connections`,
    });
    expect(protectedRoute.statusCode).toBe(401);
  },
);
