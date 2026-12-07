import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomBytes } from 'node:crypto';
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
import { buildModelGatewayServer } from '../../apps/api/src/evals/model-gateway/server.ts';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { createModelGateway } from '../../apps/api/src/evals/model-gateway/gateway.ts';
import { withControllerModelAttempt } from '../../apps/api/src/evals/model-gateway/controller.ts';
import { bindControllerModelGrant } from '../../apps/api/src/evals/executions/controller/model-grant.ts';
import {
  claimTrialAttempt,
  pinTrialLaunch,
  recordTrialPod,
  grantTrialStart,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { sha256, parseJson, apiErrorResponseSchema } from '@malm/contracts';
import { modelBudgetSchema } from '../../apps/api/src/evals/model-gateway/gateway.schema.ts';
import { modelTestRedisControlSchema } from './fixtures/fixture.schema.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

let databaseUrl = '';
let suiteDatabase: SuiteDatabase | undefined;
const redisUrl = process.env['MALM_TEST_REDIS_URL'];
const execute = promisify(execFile);

describe.skipIf(!dbUrl || !redisUrl)('real controller gateway, SQL, Redis and TLS', () => {
  const org = randomUUID(),
    evaluation = randomUUID();
  const connections: Database[] = [];
  let admin: Database, controller: Database, model: Database;
  let redis: Redis, directory: string, ca: Buffer;
  let api: Awaited<ReturnType<typeof buildModelGatewayServer>>;
  let planApi: Awaited<ReturnType<typeof buildModelGatewayServer>>;
  let port: number;
  let planPort: number;
  let received = 0;
  let heldResponse: Promise<undefined> | undefined;
  // The gateway refuses Redis without production persistence; a container restart drops CONFIG SET.
  const persistRedis = async () => {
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
  const seed = async (
    tenant = org,
    definition = evaluation,
    allowance = { calls: 16, tokens: 524_288 },
  ) => {
    const execution = randomUUID(),
      id = randomUUID();
    const frozen = { ...config, evaluation_id: definition };
    const resources = {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 3072,
      disk_mib: 16384,
      pids: 256,
      timeout_seconds: 120,
      model_calls: allowance.calls,
      model_tokens: allowance.tokens,
    };
    const work = {
      action: 'execute',
      action_revision: 1,
      request_id: id,
      request_hash: 'a'.repeat(64),
      state: 'queued',
      requested_by: { kind: 'api-key', id: 'fixture-key' },
      requested_at: new Date().toISOString(),
    };
    const trial = {
      trial_id: 'scenario-0-coding-agent-0-repeat-1',
      scenario_id: 'scenario-0',
      coding_agent_index: 0,
      repetition: 1,
      attempt: 1,
    };
    await admin.execute(
      sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,review_agents,inputs,selection,status,current_request_id,created_by_kind,created_by_id) VALUES (${execution},${tenant},${definition},${JSON.stringify(frozen)}::jsonb,${JSON.stringify(frozen.agents)}::jsonb,${JSON.stringify({ key: 'inputs/model-fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,${JSON.stringify({ manifest: null, trials: [trial] })}::jsonb,'queued',${id},'api-key','fixture-key')`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${id},${execution},${tenant},'submit',${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_states(execution_id,org_id) VALUES (${execution},${tenant})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget) VALUES (${tenant},${execution},${trial.trial_id},1,${id},${'a'.repeat(64)},0,0,1,'queued',${JSON.stringify(allowance)}::jsonb)`,
    );
    const scope = await claimTrialAttempt(controller, {
      org_id: tenant,
      execution_id: execution,
      trial_id: trial.trial_id,
      attempt: 1,
      request_id: id,
      controller_id: randomUUID(),
    });
    expect.assert(scope);
    const nonce = randomBytes(32).toString('base64url');
    const route = {
      ...scope,
      runtime: 'kubernetes_v1' as const,
      purpose: 'task' as const,
      provider: 'openai' as const,
      operation: 'responses' as const,
      model: 'model-a',
    };
    await bindControllerModelGrant(controller, route, sha256(Buffer.from(nonce)), true);
    const launch = {
      protocol: 'kubernetes_attempt_v1' as const,
      intent_id: randomUUID(),
      pod_name: 'trial-' + randomUUID().replaceAll('-', ''),
      namespace: 'malm-rehearsal',
      image: 'registry.invalid/fixture@sha256:' + 'a'.repeat(64),
      artifact_sha256: 'b'.repeat(64),
      pod_spec_sha256: 'c'.repeat(64),
      created_at: new Date().toISOString(),
    };
    await pinTrialLaunch(controller, scope, launch);
    const identity = {
      namespace: launch.namespace,
      name: launch.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
      node_name: 'fixture-node',
      node_uid: randomUUID(),
      volume_uid: randomUUID(),
    };
    await recordTrialPod(controller, scope, identity);
    await grantTrialStart(controller, scope, identity);
    return { scope, route, nonce };
  };
  /** One live plan-auth attempt whose trial agent is Claude on the messages route. */
  const seedPlan = async () => {
    const execution = randomUUID(),
      id = randomUUID();
    const frozen = {
      ...config,
      evaluation_id: evaluation,
      agents: [
        {
          kind: 'claude' as const,
          model: 'claude-sonnet-5-5',
          auth: { kind: 'api-key', key_env: 'SECOND_KEY' },
        },
      ],
    };
    const resources = {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 3072,
      disk_mib: 16384,
      pids: 256,
      timeout_seconds: 120,
      model_calls: 16,
      model_tokens: 524_288,
    };
    const work = {
      action: 'execute',
      action_revision: 1,
      request_id: id,
      request_hash: 'a'.repeat(64),
      state: 'queued',
      requested_by: { kind: 'api-key', id: 'fixture-key' },
      requested_at: new Date().toISOString(),
    };
    const trial = {
      trial_id: 'scenario-0-coding-agent-0-repeat-1',
      scenario_id: 'scenario-0',
      coding_agent_index: 0,
      repetition: 1,
      attempt: 1,
    };
    await admin.execute(
      sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,review_agents,inputs,selection,status,current_request_id,uses_plan_auth,created_by_kind,created_by_id) VALUES (${execution},${org},${evaluation},${JSON.stringify(frozen)}::jsonb,${JSON.stringify(frozen.agents)}::jsonb,${JSON.stringify({ key: 'inputs/model-fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,${JSON.stringify({ manifest: null, trials: [trial] })}::jsonb,'queued',${id},true,'api-key','fixture-key')`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${id},${execution},${org},'submit',${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_states(execution_id,org_id) VALUES (${execution},${org})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget) VALUES (${org},${execution},${trial.trial_id},1,${id},${'a'.repeat(64)},0,0,1,'queued',${JSON.stringify({ calls: 16, tokens: 524_288 })}::jsonb)`,
    );
    const scope = await claimTrialAttempt(controller, {
      org_id: org,
      execution_id: execution,
      trial_id: trial.trial_id,
      attempt: 1,
      request_id: id,
      controller_id: randomUUID(),
    });
    expect.assert(scope);
    const nonce = randomBytes(32).toString('base64url');
    const route = {
      ...scope,
      runtime: 'kubernetes_v1' as const,
      purpose: 'task' as const,
      provider: 'anthropic' as const,
      operation: 'messages' as const,
      model: 'claude-sonnet-5-5',
      plan_auth: true as const,
    };
    await bindControllerModelGrant(controller, route, sha256(Buffer.from(nonce)), true);
    const launch = {
      protocol: 'kubernetes_attempt_v1' as const,
      intent_id: randomUUID(),
      pod_name: 'trial-' + randomUUID().replaceAll('-', ''),
      namespace: 'malm-rehearsal',
      image: 'registry.invalid/fixture@sha256:' + 'a'.repeat(64),
      artifact_sha256: 'b'.repeat(64),
      pod_spec_sha256: 'c'.repeat(64),
      created_at: new Date().toISOString(),
    };
    await pinTrialLaunch(controller, scope, launch);
    const identity = {
      namespace: launch.namespace,
      name: launch.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
      node_name: 'fixture-node',
      node_uid: randomUUID(),
      volume_uid: randomUUID(),
    };
    await recordTrialPod(controller, scope, identity);
    await grantTrialStart(controller, scope, identity);
    return { execution, route, nonce };
  };
  const call = (nonce: string, input: string, abort = false) =>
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
  const planForward = (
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
  const budget = async (execution: string) =>
    (
      await admin.execute(
        sql`SELECT model_budget FROM malm.attempts WHERE execution_id=${execution}`,
      )
    ).rows[0]?.['model_budget'];
  /** The gateway's own usage rows; a refused call must never create one. */
  const modelCalls = async (execution: string) =>
    (
      await admin.execute(
        sql`SELECT count(*)::int AS calls FROM malm.model_calls WHERE execution_id=${execution}`,
      )
    ).rows[0]?.['calls'];
  /** One whole refusal body: the handler adds only a request ID the test cannot predict. */
  const expectPlanRefusal = (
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
  const waitSettled = async (execution: string, uncertain = false) => {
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
  test('organization status alone gates model gateway use without a watcher freshness write', async () => {
    const allowed = await seed();
    expect(await call(allowed.nonce, 'active before suspension')).toStrictEqual({
      status: 200,
      body: '{"id":"finite-response","output":[]}',
    });
    await waitSettled(allowed.scope.execution_id);
    const blocked = await seed();
    await admin.execute(sql`UPDATE malm.organizations SET status='suspended' WHERE id=${org}`);
    expect((await call(blocked.nonce, 'suspended')).status).toBe(403);
    await admin.execute(sql`UPDATE malm.organizations SET status='active' WHERE id=${org}`);
    const resumed = await seed();
    expect(await call(resumed.nonce, 'active after resumption')).toStrictEqual({
      status: 200,
      body: '{"id":"finite-response","output":[]}',
    });
    await waitSettled(resumed.scope.execution_id);
  });
  test('streams, replay, cancellation, disconnect, restore and Redis restart fail closed', async () => {
    const before = received;
    for (const statement of [
      sql`UPDATE malm.attempts SET status='running'`,
      sql`UPDATE malm.execution_states SET action=action`,
      sql`DELETE FROM malm.model_grants`,
      sql`UPDATE malm.model_grants SET expires_at=clock_timestamp()`,
    ]) {
      await expect(
        model.transaction(async (transaction) => {
          await transaction.execute(sql`SELECT set_config('malm.org_id', ${org}, true)`);
          await transaction.execute(statement);
        }),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
    }
    const first = await seed();
    const baseline = await budget(first.scope.execution_id);
    expect(await call(first.nonce, 'one')).toStrictEqual({
      status: 200,
      body: '{"id":"finite-response","output":[]}',
    });
    const settled = await waitSettled(first.scope.execution_id);
    expect(received - before).toBe(1);
    expect((await call(first.nonce, 'one')).status).toBe(403);
    expect(await budget(first.scope.execution_id)).toStrictEqual(settled);
    expect(await call(first.nonce, 'two')).toStrictEqual({
      status: 200,
      body: '{"id":"finite-response","output":[]}',
    });
    await waitSettled(first.scope.execution_id);
    expect((await call(first.nonce, 'one')).status).toBe(503);
    expect(received - before).toBe(2);
    await admin.execute(
      sql`UPDATE malm.attempts SET model_budget=${JSON.stringify(baseline)}::jsonb WHERE execution_id=${first.scope.execution_id}`,
    );
    expect((await call(first.nonce, 'after-restore')).status).toBe(503);
    expect(received - before).toBe(2);
    const cancelled = await seed();
    await admin.execute(
      sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE id=${cancelled.scope.execution_id}`,
    );
    expect((await call(cancelled.nonce, 'cancelled')).status).toBe(403);
    const disconnected = await seed();
    expect((await call(disconnected.nonce, 'disconnect', true)).status).toBe(200);
    const uncertain = await waitSettled(disconnected.scope.execution_id, true);
    expect((await call(disconnected.nonce, 'disconnect')).status).toBe(503);
    expect(await budget(disconnected.scope.execution_id)).toStrictEqual(uncertain);
    expect(received - before).toBe(3);
    const restart = await seed();
    expect((await call(restart.nonce, 'before-restart')).status).toBe(200);
    const beforeRestart = await waitSettled(restart.scope.execution_id);
    const control = modelTestRedisControlSchema.parse(
      parseJson(process.env['MALM_TEST_REDIS_CONTROL'] ?? '{}'),
    );
    const remote = 'ssh_config' in control;
    const docker = (args: string[]) =>
      remote
        ? execute('ssh', [
            '-F',
            control.ssh_config,
            control.host,
            'sudo',
            '-H',
            '--',
            'docker',
            ...args,
          ])
        : execute('docker', args);
    const format = '{{.Id}} {{index .Config.Labels "malm.owner"}}';
    // The remote shell splits the format, so it needs quoting there.
    const checked = await docker([
      'inspect',
      '--format',
      remote ? `'${format}'` : format,
      control.name,
    ]);
    expect(checked.stdout.trim()).toBe(control.id + ' ' + control.owner);
    const racing = await seed();
    const releaseLock = Promise.withResolvers<undefined>();
    const lockReady = Promise.withResolvers<undefined>();
    const holding = admin.transaction(async (transaction) => {
      await transaction.execute(sql`SELECT id FROM malm.organizations WHERE id=${org} FOR UPDATE`);
      lockReady.resolve(undefined);
      await releaseLock.promise;
    });
    await lockReady.promise;
    const racingRequest = call(racing.nonce, 'restart-during-pending-allocation');
    const waiting = async () =>
      (
        await admin.execute(
          sql`SELECT pid FROM pg_stat_activity WHERE usename='malm_gateway' AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM malm.organizations%'`,
        )
      ).rows.length === 1;
    try {
      for (let attempt = 0; attempt < 100 && !(await waiting()); attempt++) {
        await delay(10);
      }
      expect(await waiting()).toBe(true);
      redis.disconnect();
      await docker(['restart', '--time=10', control.name]);
      let connected = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        try {
          await redis.connect();
          await redis.ping();
          await persistRedis();
          connected = true;
          break;
        } catch {
          redis.disconnect();
          await delay(100);
        }
      }
      expect(connected).toBe(true);
      expect(await waiting()).toBe(true);
    } finally {
      releaseLock.resolve(undefined);
      await holding;
    }
    expect((await racingRequest).status).toBe(503);
    expect(received - before).toBe(4);
    expect((await call(restart.nonce, 'after-restart')).status).toBe(503);
    expect(await budget(restart.scope.execution_id)).toStrictEqual(beforeRestart);
    expect(received - before).toBe(4);
    const pending = modelBudgetSchema.parse(baseline);
    expect.assert(pending.allocation);
    await redis.unlink('malm:model:allocation:' + pending.allocation.id);
    expect((await call(first.nonce, 'after-combined-restore')).status).toBe(503);
    expect(await redis.exists('malm:model:allocation:' + pending.allocation.id)).toBe(0);
    expect(await budget(first.scope.execution_id)).toStrictEqual(baseline);
    expect(received - before).toBe(4);
    await delay(2100);
    const freshOrg = randomUUID(),
      freshEvaluation = randomUUID();
    await enrollOrganization(admin, freshOrg, 'Fresh post-restart fixture');
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${freshEvaluation},${freshOrg},${JSON.stringify({ ...config, evaluation_id: freshEvaluation })}::jsonb,'api-key','fixture-key')`,
    );
    const fresh = await seed(freshOrg, freshEvaluation);
    expect((await call(fresh.nonce, 'new-grant-after-restart')).status).toBe(200);
    await waitSettled(fresh.scope.execution_id);
    expect(received - before).toBe(5);
    const evidence = process.env['MALM_MODEL_EVIDENCE'];
    expect.assert(evidence);
    await writeFile(
      evidence,
      JSON.stringify(
        {
          provider_requests: received - before,
          successful_requests: 4,
          disconnected_requests: 1,
          rejected_replays: 3,
          cancellation_denied: true,
          stale_database_restore_denied: true,
          redis_restart_denied: true,
          restart_between_freshness_check_and_allocation_denied: true,
          combined_pending_sql_restore_and_redis_loss_denied: true,
          fresh_post_restart_grant_allowed: true,
          retained_uncertain_budget: uncertain,
          actual_kubernetes_execution: false,
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
  }, 60000);

  test('uncapped tasks cross the previous model ceilings and still reject replay', async () => {
    const baseline = received;
    const fresh = await seed(org, evaluation, { calls: 0, tokens: 0 });
    const input = 'x'.repeat(128 * 1024);
    for (let index = 0; index < 17; index++) {
      expect(await call(fresh.nonce, `${String(index)} ${input}`)).toStrictEqual({
        status: 200,
        body: '{"id":"finite-response","output":[]}',
      });
      await waitSettled(fresh.scope.execution_id);
    }
    const saved = modelBudgetSchema.parse(await budget(fresh.scope.execution_id));
    expect({ calls: saved.calls, tokens: saved.tokens }).toStrictEqual({ calls: 0, tokens: 0 });
    expect((await call(fresh.nonce, `0 ${input}`)).status).toBe(503);
    expect(received - baseline).toBe(17);
  }, 60000);

  test('saved reviews continue past the old call limit with exhausted counters', async () => {
    const { scope, route } = await seed();
    const requestId = randomUUID();
    const nonce = randomBytes(32).toString('base64url');
    const allocation = randomUUID();
    const actionScope = {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: scope.execution_id,
      request_id: requestId,
      controller_id: scope.controller_id,
      action_revision: 2,
    };
    const action = {
      protocol: 'controller_execution_action_v1',
      phase: 'saved',
      state: 'requested',
      scope: actionScope,
      lease_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const work = { action: 'judge', state: 'started', request_id: requestId, action_revision: 2 };
    // A saved review is its own request: supersede the current one, insert the
    // action request and make it the execution's live request.
    await admin.execute(
      sql`UPDATE malm.execution_requests SET superseded_at=clock_timestamp() WHERE org_id=${org} AND execution_id=${scope.execution_id} AND superseded_at IS NULL`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
        VALUES(${requestId},${scope.execution_id},${org},'review',${JSON.stringify(work)}::jsonb,'{}',${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`UPDATE malm.executions SET current_request_id=${requestId} WHERE org_id=${org} AND id=${scope.execution_id}`,
    );
    await admin.execute(
      sql`UPDATE malm.execution_states SET action=${JSON.stringify(action)}::jsonb WHERE org_id=${org} AND execution_id=${scope.execution_id}`,
    );
    const reviewer = {
      protocol: 'controller_saved_reviewer_v1',
      launch_requested: true,
      stop_proof: null,
      release_proof: null,
    };
    const allowance = { calls: 0, tokens: 0, allocation: { id: allocation, state: 'pending' } };
    await admin.execute(
      sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,reviewer,model_budget)
          VALUES(${org},${scope.execution_id},${requestId},${scope.trial_id},1,'review',${randomUUID()},'{}'::jsonb,'requested',${JSON.stringify(reviewer)}::jsonb,${JSON.stringify(allowance)}::jsonb)`,
    );
    const reviewGrant = { ...route, purpose: 'judge', request_id: requestId, controller_epoch: 2 };
    await admin.execute(
      sql`INSERT INTO malm.model_grants(nonce_sha256,org_id,execution_id,scope,expires_at)
          VALUES(${sha256(Buffer.from(nonce))},${org},${scope.execution_id},${JSON.stringify(reviewGrant)}::jsonb,clock_timestamp()+interval '1 minute')`,
    );

    const baseline = received;
    // A review may only use the reviewer route persisted at submission.
    await admin.execute(
      sql`UPDATE malm.executions SET review_agents=${JSON.stringify([{ kind: 'opencode', model: 'deepseek/deepseek-flash', auth: { kind: 'api-key', key_env: 'DEEPSEEK_API_KEY' } }])}::jsonb WHERE org_id=${org} AND id=${scope.execution_id}`,
    );
    expect((await call(nonce, 'wrong reviewer route')).status).not.toBe(200);
    expect(received).toBe(baseline);
    await admin.execute(
      sql`UPDATE malm.executions SET review_agents=config->'agents' WHERE org_id=${org} AND id=${scope.execution_id}`,
    );
    const key = 'malm:model:allocation:' + allocation;
    const reviewSettled = async () => {
      const [row] = (
        await admin.execute(sql`SELECT model_budget ? 'in_flight' AS pending
        FROM malm.trial_actions WHERE execution_id=${scope.execution_id} AND request_id=${requestId}`)
      ).rows;
      return row?.['pending'] === false;
    };
    expect((await call(nonce, 'first saved review')).status).toBe(200);
    await expect.poll(reviewSettled).toBe(true);
    expect(await redis.hmget(key, 'calls', 'tokens')).toStrictEqual(['0', '0']);
    for (let request = 2; request <= 17; request++) {
      expect((await call(nonce, 'saved review ' + String(request))).status).toBe(200);
      await expect.poll(reviewSettled).toBe(true);
    }
    expect(await redis.hmget(key, 'calls', 'tokens')).toStrictEqual(['0', '0']);
    expect(received - baseline).toBe(17);
    expect((await call(nonce, 'saved review 17')).status).toBe(403);
  }, 60000);
  test('automatic reviews bind one allocation and authorize each call from their own action', async () => {
    const { scope, route } = await seed();
    const reviewNonce = randomBytes(32).toString('base64url');
    const actionScope = {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: scope.execution_id,
      request_id: scope.request_id,
      controller_id: scope.controller_id,
      action_revision: 1,
    };
    const claimed = {
      protocol: 'controller_execution_action_v1',
      phase: 'saved',
      state: 'claimed',
      scope: actionScope,
      automatic_trial_id: scope.trial_id,
      artifact_sha256: 'a'.repeat(64),
      resources: {
        concurrency: 1,
        cpu_millis: 2500,
        memory_mib: 2816,
        disk_mib: 256,
        pids: 256,
        timeout_seconds: 0,
        model_calls: 0,
        model_tokens: 0,
      },
      saved: { active: false },
      lease_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,model_budget,automatic_action)
      VALUES(${org},${scope.execution_id},${scope.request_id},${scope.trial_id},1,'review',${randomUUID()},'{}'::jsonb,'queued','{"calls":0,"tokens":0}'::jsonb,${JSON.stringify(claimed)}::jsonb)`);
    const reviewGrant = {
      ...route,
      purpose: 'judge' as const,
      request_id: scope.request_id,
      controller_epoch: 1,
    };
    const allowance = async () =>
      (
        await admin.execute(
          sql`SELECT model_budget FROM malm.trial_actions WHERE execution_id=${scope.execution_id} AND trial_id=${scope.trial_id}`,
        )
      ).rows[0]?.['model_budget'];
    await bindControllerModelGrant(controller, reviewGrant, sha256(Buffer.from(reviewNonce)), true);
    const allocated = modelBudgetSchema.parse(await allowance());
    expect(allocated.allocation).toMatchObject({ state: 'pending' });
    await expect(
      bindControllerModelGrant(
        controller,
        reviewGrant,
        sha256(Buffer.from(randomBytes(32).toString('base64url'))),
        true,
      ),
    ).rejects.toThrow('Existing model allowance cannot be allocated again.');
    await bindControllerModelGrant(
      controller,
      reviewGrant,
      sha256(Buffer.from(reviewNonce)),
      false,
    );
    expect(modelBudgetSchema.parse(await allowance()).allocation?.id).toBe(
      allocated.allocation?.id,
    );
    expect(
      (
        await admin.execute(sql`SELECT count(*)::int AS count FROM malm.model_grants
          WHERE execution_id=${scope.execution_id} AND scope->>'purpose'='judge'`)
      ).rows,
    ).toStrictEqual([{ count: 1 }]);

    // A sibling review in the same execution keeps its own allocation; neither can replace the other.
    const siblingTrialId = 'scenario-0-coding-agent-0-repeat-2';
    await admin.execute(sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget)
      SELECT org_id,execution_id,${siblingTrialId},attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget
      FROM malm.attempts WHERE execution_id=${scope.execution_id} AND trial_id=${scope.trial_id}`);
    const secondReviewNonce = randomBytes(32).toString('base64url');
    await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,model_budget,automatic_action)
      VALUES(${org},${scope.execution_id},${scope.request_id},${siblingTrialId},1,'review',${randomUUID()},'{}'::jsonb,'queued','{"calls":0,"tokens":0}'::jsonb,${JSON.stringify({ ...claimed, automatic_trial_id: siblingTrialId })}::jsonb)`);
    const secondReviewGrant = { ...reviewGrant, trial_id: siblingTrialId };
    await bindControllerModelGrant(
      controller,
      secondReviewGrant,
      sha256(Buffer.from(secondReviewNonce)),
      true,
    );
    const siblingAllowance = async () =>
      (
        await admin.execute(
          sql`SELECT model_budget FROM malm.trial_actions WHERE execution_id=${scope.execution_id} AND trial_id=${siblingTrialId}`,
        )
      ).rows[0]?.['model_budget'];
    const siblingAllocated = modelBudgetSchema.parse(await siblingAllowance());
    expect.assert(siblingAllocated.allocation);
    expect(siblingAllocated.allocation.id).not.toBe(allocated.allocation?.id);
    expect(modelBudgetSchema.parse(await allowance()).allocation?.id).toBe(
      allocated.allocation?.id,
    );
    await bindControllerModelGrant(
      controller,
      secondReviewGrant,
      sha256(Buffer.from(secondReviewNonce)),
      false,
    );
    expect(modelBudgetSchema.parse(await siblingAllowance()).allocation?.id).toBe(
      siblingAllocated.allocation.id,
    );
    expect(
      (
        await admin.execute(sql`SELECT count(*)::int AS count FROM malm.model_grants
          WHERE execution_id=${scope.execution_id} AND scope->>'purpose'='judge'`)
      ).rows,
    ).toStrictEqual([{ count: 2 }]);

    const live = await seed();
    const liveNonce = randomBytes(32).toString('base64url');
    const allocationId = randomUUID();
    const liveAction = {
      ...claimed,
      state: 'requested',
      scope: {
        ...actionScope,
        execution_id: live.scope.execution_id,
        request_id: live.scope.request_id,
        controller_id: live.scope.controller_id,
      },
      automatic_trial_id: live.scope.trial_id,
    };
    const reviewer = {
      protocol: 'controller_saved_reviewer_v1',
      launch_requested: true,
      stop_proof: null,
      release_proof: null,
    };
    await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,reviewer,model_budget,automatic_action)
      VALUES(${org},${live.scope.execution_id},${live.scope.request_id},${live.scope.trial_id},1,'review',${randomUUID()},'{}'::jsonb,'requested',${JSON.stringify(reviewer)}::jsonb,${JSON.stringify({ calls: 0, tokens: 0, allocation: { id: allocationId, state: 'pending' } })}::jsonb,${JSON.stringify(liveAction)}::jsonb)`);
    const liveReviewGrant = {
      ...live.route,
      purpose: 'judge',
      request_id: live.scope.request_id,
      controller_epoch: 1,
    };
    const grant = (nonce: string, scopeValue: Record<string, unknown>) =>
      admin.execute(
        sql`INSERT INTO malm.model_grants(nonce_sha256,org_id,execution_id,scope,expires_at)
          VALUES(${sha256(Buffer.from(nonce))},${org},${live.scope.execution_id},${JSON.stringify(scopeValue)}::jsonb,clock_timestamp()+interval '1 minute')`,
      );
    await grant(liveNonce, liveReviewGrant);
    expect((await call(liveNonce, 'owned review call')).status).toBe(200);
    await admin.execute(
      sql`UPDATE malm.trial_actions SET automatic_action=jsonb_set(automatic_action,'{lease_expires_at}',to_jsonb(${new Date(Date.now() - 60000).toISOString()}::text)) WHERE execution_id=${live.scope.execution_id} AND trial_id=${live.scope.trial_id}`,
    );
    expect((await call(liveNonce, 'expired review call')).status).toBe(403);
    await admin.execute(
      sql`UPDATE malm.trial_actions SET automatic_action=jsonb_set(automatic_action,'{lease_expires_at}',to_jsonb(${new Date(Date.now() + 60000).toISOString()}::text)) WHERE execution_id=${live.scope.execution_id} AND trial_id=${live.scope.trial_id}`,
    );
    const siblingNonce = randomBytes(32).toString('base64url');
    await grant(siblingNonce, {
      ...liveReviewGrant,
      trial_id: 'scenario-0-coding-agent-0-repeat-2',
    });
    expect((await call(siblingNonce, 'sibling review call')).status).toBe(403);
    const liveGrant = async (scopeValue: Record<string, unknown>) => {
      await admin.execute(
        sql`DELETE FROM malm.model_grants WHERE nonce_sha256=${sha256(Buffer.from(liveNonce))}`,
      );
      await grant(liveNonce, scopeValue);
    };
    await liveGrant({ ...liveReviewGrant, controller_epoch: 2 });
    expect((await call(liveNonce, 'stale epoch review call')).status).toBe(403);
    await liveGrant(liveReviewGrant);
    expect((await call(liveNonce, 'renewed review call')).status).toBe(200);
  }, 60000);
  test('forwards distinct calls concurrently while rejecting a duplicate', async () => {
    const { nonce, scope } = await seed();
    const release = Promise.withResolvers<undefined>();
    heldResponse = release.promise;
    const baseline = received;
    const first = call(nonce, 'hold parallel response');
    try {
      await expect.poll(() => received).toBe(baseline + 1);
      expect((await call(nonce, 'hold parallel response')).status).toBe(403);
      expect((await call(nonce, 'second parallel response')).status).toBe(200);
      expect(received).toBe(baseline + 2);
    } finally {
      release.resolve(undefined);
      heldResponse = undefined;
      await first;
    }
    expect((await first).status).toBe(200);
    await waitSettled(scope.execution_id);
  });
  test('settles a completed Responses stream when the client closes before EOF', async () => {
    const { nonce, scope } = await seed();
    const baseline = received;
    const result = await call(nonce, 'terminal event before client close', true);
    expect(result.status).toBe(200);
    expect(result.body).toContain('response.completed');
    expect((await call(nonce, 'next response')).status).toBe(200);
    await waitSettled(scope.execution_id);
    expect((await call(nonce, 'next response')).status).toBe(403);
    expect(received - baseline).toBe(2);
  });
  test('keeps a disconnected Responses stream without a completion event fenced', async () => {
    const { nonce, scope } = await seed();
    const baseline = received;
    expect((await call(nonce, 'disconnect', true)).status).toBe(200);
    await waitSettled(scope.execution_id, true);
    expect((await call(nonce, 'next response')).status).toBe(503);
    expect(received - baseline).toBe(1);
  });
  test('the plan route is refused while local plan Secrets are off', async () => {
    const { nonce } = await seedPlan();
    const result = await planForward(port, nonce);
    expectPlanRefusal(result, {
      status: 400,
      code: 'TRIAL_PLAN_UNSUPPORTED',
      message: 'Claude plan forwarding is disabled; start the local server with malm server up.',
      hint: 'Correct the request fields or upload size indicated by this error before submitting again.',
    });
    expect(result.body).not.toContain('fake-plan-bearer');
  });
  test('a cancelled execution refuses its plan grant on the plan route', async () => {
    const { execution, nonce } = await seedPlan();
    await admin.execute(
      sql`UPDATE malm.executions SET status='cancelled',cancel_requested_at=clock_timestamp() WHERE id=${execution}`,
    );
    const calls = await modelCalls(execution);
    const result = await planForward(planPort, nonce);
    expectPlanRefusal(result, {
      status: 403,
      code: 'MODEL_SCOPE_INVALID',
      message: 'Request could not be processed.',
      hint: 'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
    });
    // The plan route never calls the fake provider, so the stored rows are the
    // evidence that the refusal happened before any forwarding: none may exist.
    expect(await modelCalls(execution)).toStrictEqual(calls);
    expect(calls).toStrictEqual(0);
  }, 60000);
  test('a finished execution refuses its plan grant on the plan route', async () => {
    const { execution, nonce } = await seedPlan();
    await admin.execute(sql`UPDATE malm.executions SET status='completed' WHERE id=${execution}`);
    const result = await planForward(planPort, nonce);
    expectPlanRefusal(result, {
      status: 403,
      code: 'MODEL_SCOPE_INVALID',
      message: 'Request could not be processed.',
      hint: 'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
    });
    expect(await modelCalls(execution)).toStrictEqual(0);
  }, 60000);
  test('a live plan grant passes the same attempt check forwardPlan makes', async () => {
    const { route } = await seedPlan();
    await expect(
      withControllerModelAttempt(model, route, () => Promise.resolve(undefined)),
    ).resolves.toBeUndefined();
  }, 60000);
  test('a plan grant is refused on the ordinary grant route', async () => {
    const { nonce } = await seedPlan();
    const result = await planForward(port, undefined, 'Bearer ' + nonce);
    expectPlanRefusal(result, {
      status: 403,
      code: 'MODEL_SCOPE_INVALID',
      message: 'Request could not be processed.',
      hint: 'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
    });
    expect(result.body).not.toContain('fake-plan-bearer');
  }, 60000);
  test('a normal grant is refused on the plan route', async () => {
    const { nonce } = await seed();
    const result = await planForward(planPort, nonce);
    expectPlanRefusal(result, {
      status: 403,
      code: 'MODEL_SCOPE_INVALID',
      message: 'Request could not be processed.',
      hint: 'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
    });
    expect(result.body).not.toContain('fake-plan-bearer');
  }, 60000);
});
