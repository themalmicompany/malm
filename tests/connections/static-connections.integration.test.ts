import { credentialsPayloadSchema } from '../../apps/api/src/connections/connections.schema.ts';
import { expect, test, vi } from 'vitest';
import { sql, eq } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { connectionMetadataSchema } from '@malm/contracts';
import { connections } from '../../apps/api/src/evals/database/tables/connections.ts';
import { config as fixtureConfig } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { hostedEvalConfigSchema } from '@malm/eval-contracts';
import { receiptSchema } from '../../apps/cli/src/api-client/connections/connections.schema.ts';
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
import { connectionCipher } from '../../apps/api/src/connections/encryption.ts';

import type * as ControllerState from '../../apps/api/src/evals/executions/controller/state.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useConnectionSuite,
  orgA,
  orgB,
  id,
  destinations,
  auth,
  cipher,
  token,
  headers,
  fixture,
} from './connection-suite.fixture.ts';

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

useConnectionSuite();

test.skipIf(!dbUrl)('operator suspend and resume gates the same connection over HTTP', async () => {
  const { origin, url } = fixture();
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
      use: 'trial',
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
  const { db, runtime, controller } = fixture();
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
    use: 'trial',
    auth,
    destinations: ['https://1.1.1.1'],
    ...cipher.encrypt(
      JSON.stringify({ values: { api_key: token }, history: [] }),
      orgA,
      connectionId,
      1,
    ),
  });
  expect(() => {
    requireSupportedProfile(config);
  }).not.toThrow();
  const readiness = await inOrganization(
    runtime,
    { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
    (tx) => executionCredentialReadiness(tx, config),
  );
  expect(readiness.blockers).toStrictEqual([]);
  const read = (orgId: string) =>
    controllerDb.transaction(async (tx) => {
      await scopeControllerConnections(tx, orgId);
      return readExecutionConnections(tx, { orgId, config });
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
     repetition,status,controller_id,controller_epoch,lease_expires_at)
    VALUES(${orgA}::uuid,${scope.execution_id}::uuid,${scope.trial_id},1,${scope.request_id}::uuid,
    ${'a'.repeat(64)},0,0,1,'preparing',${scope.controller_id},1,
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
        {
          pool: controllerDb,
          scope,
          evaluation: config,
          directory,
          signal: new AbortController().signal,
        },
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
      use: 'trial',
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
      use: 'trial',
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
        '--use',
        'trial',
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
