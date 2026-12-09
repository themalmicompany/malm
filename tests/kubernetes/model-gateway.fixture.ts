import { afterAll, beforeAll, expect } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import {
  assertRestrictedRole,
  openDatabase,
  type Database,
} from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import { buildModelGatewayServer } from '../../apps/api/src/evals/model-gateway/server.ts';
import { createModelGateway } from '../../apps/api/src/evals/model-gateway/gateway.ts';
import { parseJson, apiErrorResponseSchema } from '@malm/contracts';
import {
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

let databaseUrl = '';
let suiteDatabase: SuiteDatabase | undefined;
export const redisUrl = process.env['MALM_TEST_REDIS_URL'];
export const execute = promisify(execFile);
export const org = randomUUID(),
  evaluation = randomUUID();
const connections: Database[] = [];
export let admin: Database, controller: Database, model: Database;
export let redis: Redis;
let directory: string, ca: Buffer;
let api: Awaited<ReturnType<typeof buildModelGatewayServer>>;
let planApi: Awaited<ReturnType<typeof buildModelGatewayServer>>;
export let port: number;
export let planPort: number;
export let received = 0;
let heldResponse: Promise<undefined> | undefined;
// The gateway refuses Redis without production persistence; a container restart drops CONFIG SET.
export const persistRedis = async () => {
  await redis.config('SET', 'appendonly', 'yes');
  await redis.config('SET', 'appendfsync', 'always');
  await redis.config('SET', 'maxmemory', '256mb');
  await redis.config('SET', 'maxmemory-policy', 'noeviction');
};
const provider = createServer((req, res) => {
  void (async () => {
    expect(req.url).toBe('/v1/responses');
    expect(req.headers.authorization).toBe('Bearer finite-provider-key');
    let raw = '';
    for await (const chunk of req) {
      raw += String(chunk);
    }
    const value = parseJson(raw);
    expect(value).toHaveProperty('model', 'model-a');
    received++;
    if (raw.includes('terminal event before client close')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
      return;
    }
    if (raw.includes('disconnect')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"partial":true}\n\n');
      return;
    }
    if (
      value &&
      typeof value === 'object' &&
      'input' in value &&
      value['input'] === 'hold parallel response'
    ) {
      await heldResponse;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"id":"finite-response","output":[]}');
  })().catch((error: unknown) => {
    res.destroy(error instanceof Error ? error : new Error('Finite provider failed.'));
  });
});
const connect = (role: string) => {
  expect.assert(databaseUrl);
  const url = new URL(databaseUrl);
  url.username = role;
  url.password = 'local-model-integration';
  const pool = openDatabase(url.toString());
  connections.push(pool);
  return pool;
};
/** The provider holds a "hold parallel response" request until this settles. */
export const holdProvider = (response: Promise<undefined> | undefined) => {
  heldResponse = response;
};
export const call = (nonce: string, input: string, abort = false) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const payload = JSON.stringify({
      model: 'model-a',
      input,
      max_output_tokens: 32,
      stream: abort,
    });
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/v1/responses',
        method: 'POST',
        ca,
        headers: {
          authorization: 'Bearer ' + nonce,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += String(chunk);
          if (abort) {
            req.destroy();
            resolve({ status: res.statusCode ?? 0, body });
          }
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
export const planForward = (
  targetPort: number,
  grantValue: string | undefined,
  authorization = 'Bearer fake-plan-bearer',
) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const payload = JSON.stringify({
      model: 'claude-sonnet-5-5',
      max_tokens: 16,
      messages: [],
    });
    const req = request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: '/v1/messages',
        method: 'POST',
        ca,
        headers: {
          authorization,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...(grantValue === undefined ? {} : { 'x-malm-model-grant': grantValue }),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += String(chunk);
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
export const budget = async (execution: string) =>
  (await admin.execute(sql`SELECT model_budget FROM malm.attempts WHERE execution_id=${execution}`))
    .rows[0]?.['model_budget'];
/** The gateway's own usage rows; a refused call must never create one. */
export const modelCalls = async (execution: string) =>
  (
    await admin.execute(
      sql`SELECT count(*)::int AS calls FROM malm.model_calls WHERE execution_id=${execution}`,
    )
  ).rows[0]?.['calls'];
/** One whole refusal body: the handler adds only a request ID the test cannot predict. */
export const expectPlanRefusal = (
  result: { status: number; body: string },
  expected: { status: number; code: string; message: string; hint: string },
) => {
  expect(result.status).toStrictEqual(expected.status);
  const body = apiErrorResponseSchema.parse(JSON.parse(result.body));
  expect(body).toStrictEqual({
    error: {
      code: expected.code,
      message: expected.message,
      retryable: false,
      request_id: body.error.request_id,
      hint: expected.hint,
    },
  });
};
export const waitSettled = async (execution: string, uncertain = false) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await budget(execution);
    if (
      uncertain
        ? JSON.stringify(value).includes('uncertain')
        : !JSON.stringify(value).includes('in_flight')
    ) {
      return value;
    }
    await delay(20);
  }
  throw new Error('Gateway did not durably settle its live HTTP response.');
};
export const useModelGateway = () => {
  beforeAll(async () => {
    expect.assert(redisUrl);
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('kubernetes-gateway');
    databaseUrl = suiteDatabase.url;
    directory = await mkdtemp(join(tmpdir(), 'malm-model-tls-'));
    await execute('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(directory, 'key.pem'),
      '-out',
      join(directory, 'cert.pem'),
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ]);
    ca = await readFile(join(directory, 'cert.pem'));
    admin = openDatabase(databaseUrl);
    connections.push(admin);
    expect((await admin.execute(sql`SELECT to_regnamespace('malm') AS schema`)).rows).toStrictEqual(
      [{ schema: null }],
    );
    await ensureApiRole(admin);
    await migrate(databaseUrl);
    await migrate(databaseUrl);
    await enrollOrganization(admin, org, 'Model fixture');
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation},${org},${JSON.stringify({ ...config, evaluation_id: evaluation })}::jsonb,'api-key','fixture-key')`,
    );
    for (const role of ['malm_controller', 'malm_gateway']) {
      await admin.execute(
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'local-model-integration'`,
      );
    }
    controller = connect('malm_controller');
    model = connect('malm_gateway');
    await assertRestrictedRole(model, 'malm_gateway');
    redis = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      commandTimeout: 1000,
      connectTimeout: 1000,
    });
    redis.on('error', () => {});
    await redis.connect();
    await persistRedis();
    await new Promise<void>((resolve) => {
      provider.listen(0, '127.0.0.1', resolve);
    });
    const address = provider.address();
    expect.assert(address && typeof address !== 'string');
    const gateway = createModelGateway(
      model,
      redis,
      {
        signingKey: 's'.repeat(32),
        providers: [
          {
            provider: 'openai',
            operation: 'responses',
            providerUrl: `http://127.0.0.1:${String(address.port)}/v1/responses`,
            providerKey: 'finite-provider-key',
            allowedModels: ['model-a'],
          },
        ],
      },
      undefined,
      model,
    );
    api = await buildModelGatewayServer({
      tls: { key: await readFile(join(directory, 'key.pem')), cert: ca },
      gateway,
    });
    api.addHook('onError', async (_request, _reply, error) => {
      const evidence = process.env['MALM_MODEL_EVIDENCE'];
      if (evidence) {
        await writeFile(
          evidence + '.error',
          (error.stack ?? error.message) +
            (error.cause instanceof Error
              ? '\nCause: ' +
                error.cause.message +
                (error.cause.cause instanceof Error ? '\nSQL: ' + error.cause.cause.message : '')
              : ''),
          { mode: 0o600 },
        );
      }
    });
    await api.listen({ host: '127.0.0.1', port: 0 });
    const endpoint = api.server.address();
    expect.assert(endpoint && typeof endpoint !== 'string');
    port = endpoint.port;
    planApi = await buildModelGatewayServer({
      tls: { key: await readFile(join(directory, 'key.pem')), cert: ca },
      gateway,
      localPlanSecrets: true,
    });
    await planApi.listen({ host: '127.0.0.1', port: 0 });
    const planEndpoint = planApi.server.address();
    expect.assert(planEndpoint && typeof planEndpoint !== 'string');
    planPort = planEndpoint.port;
  }, 60000);
  afterAll(async () => {
    await planApi.close();
    await api.close();
    provider.closeAllConnections();
    await new Promise<void>((resolve) =>
      provider.close(() => {
        resolve();
      }),
    );
    redis.disconnect();
    await Promise.all(connections.map((pool) => pool.$client.end()));
    await suiteDatabase?.drop();
    if (directory) {
      await rm(directory, { recursive: true });
    }
  });
};
