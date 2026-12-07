import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { and, eq, sql } from 'drizzle-orm';
import { apiErrorResponseSchema, canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  controllerActionClaimSchema,
  controllerExecutionCheckpointSchema,
  executionResourcesSchema,
  executionSchema,
  hostedEvalConfigSchema,
  savedRequestHash,
  sealTrialSelection,
  trialSelectionBatch,
  type EvalConfig,
} from '@malm/eval-contracts';
import { createObjectStore } from '@malm/object-storage';
import { openDatabase, type Database } from '../../../apps/api/src/database/connection.ts';
import { migrate } from '../../../apps/api/src/database/migrate.ts';
import { inOrganization } from '../../../apps/api/src/database/client.ts';
import { buildServers } from '../../../apps/api/src/server.ts';
import { executionRowSchema } from '../../../apps/api/src/evals/executions/records.schema.ts';
import { executionRowProjection } from '../../../apps/api/src/evals/executions/records.ts';
import { attempts } from '../../../apps/api/src/evals/database/tables/attempts.ts';
import { executionResourcesFor } from '../../../apps/api/src/evals/executions/admission.ts';
import { controllerReportKey } from '../../../apps/api/src/evals/executions/controller/actions/report.ts';
import {
  claimTrialAttempt,
  renewTrialLease,
} from '../../../apps/api/src/evals/executions/controller/ownership.ts';
import {
  pendingControllerAttempts,
  readControllerWork,
} from '../../../apps/api/src/evals/executions/controller/work.ts';
import { materializeControllerExecution } from '../../../apps/api/src/evals/executions/controller/materialization.ts';
import {
  candidate,
  config as baseConfig,
} from '../../../apps/evals/src/execution/rerun.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../../apps/api/src/auth/built-in/unused.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';

// A dedicated disposable database. The suite migrates it and refuses an existing
// `malm` schema.
let url = '';
let suiteDatabase: SuiteDatabase | undefined;
const id = (number: number) => `b4000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const org = id(1),
  other = id(2),
  evaluation = id(3),
  controller = id(4);
const bucket = 'actions-evidence';
const apiKey = 'malm_actions-key',
  otherKey = 'malm_actions-other-key';
const config: EvalConfig = hostedEvalConfigSchema.parse({
  ...baseConfig,
  evaluation_id: evaluation,
  agents: [
    {
      kind: 'opencode',
      model: 'deepseek/deepseek-flash',
      auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
    },
  ],
  env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' } },
  scenarios: baseConfig.scenarios.slice(0, 1),
  settings: { repetitions: 1, concurrency: 1 },
});
const selection = sealTrialSelection(config);
const manifest = {
  key: 'inputs/manifest',
  sha256: 'a'.repeat(64),
  bytes: 100,
  revision: 1,
};
const resources = executionResourcesSchema.parse(executionResourcesFor(config, selection.count));
const createdAt = new Date('2026-11-01T00:00:00.000Z');
const attemptCheckpoint = {
  key: 'captures/manifest.json',
  sha256: 'b'.repeat(64),
  bytes: 10,
};
const selectedTrials = (execution: string) =>
  trialSelectionBatch(execution, config, selection, 0, 64).map(
    ({ trial_id, scenario_id, coding_agent_index, repetition, attempt }) => ({
      trial_id,
      scenario_id,
      coding_agent_index,
      repetition,
      attempt,
    }),
  );
const trial = selectedTrials(id(20))[0];
if (!trial) {
  throw new Error('The fixture selection must include one trial.');
}
const executeWork = (
  evaluationId: string,
  request: string,
  state: 'queued' | 'started' | 'finished' | 'cancelled',
) => ({
  action: 'execute' as const,
  action_revision: 1,
  request_id: request,
  request_hash: canonicalJson(toJsonValue({ evaluation_id: evaluationId, request_id: request }))
    .hash,
  state,
  requested_by: { kind: 'api-key', id: 'key_test' },
  requested_at: createdAt.toISOString(),
});

describe.skipIf(!dbUrl)('execution actions through HTTP and PostgreSQL', () => {
  let admin: Database, api: Database, controllerDb: Database;
  let policyUrl: string;
  let store: ReturnType<typeof createObjectStore> | undefined;
  let servers: Awaited<ReturnType<typeof buildServers>> | undefined;
  const connections: Database[] = [];
  const objects = new Map<string, Uint8Array>();

  const reportFor = (execution: string, request: string) => {
    const scope = controllerActionClaimSchema.parse({
      org_id: org,
      evaluation_id: evaluation,
      execution_id: execution,
      request_id: request,
      controller_id: controller,
      action_revision: 1,
    });
    const html = Buffer.from('<!doctype html><p>Saved report.</p>');
    const checkpoint = controllerExecutionCheckpointSchema.parse({
      protocol: 'controller_execution_checkpoint_v1',
      ...scope,
      sequence: 1,
      status: 'completed',
      config_sha256: canonicalJson(toJsonValue(config)).hash,
      input_sha256: manifest.sha256,
      preparation_sha256: null,
      selection_sha256: selection.sha256,
      progress: {
        total: selection.count,
        queued: 0,
        preparing: 0,
        running: 0,
        finalizing: 0,
        stopping: 0,
        completed: selection.count,
        failed: 0,
        cancelled: 0,
        unknown: 0,
        retained: 0,
      },
      result_pages: null,
      result_entries: 0,
      redaction_checked: true,
      inline_report_html: html.toString('utf8'),
      files: [{ path: 'report.html', bytes: html.length, sha256: sha256(html) }],
    });
    const canonical = canonicalJson(toJsonValue(checkpoint));
    const ref = {
      key: controllerReportKey(scope, canonical.hash, 'manifest'),
      sha256: canonical.hash,
      bytes: canonical.bytes.length,
    };
    return {
      bytes: canonical.bytes,
      ref,
      head: {
        ...scope,
        protocol: 'controller_execution_results_v1',
        manifest_sha256: ref.sha256,
        checkpoint: ref,
        status: 'completed',
      },
      action: {
        protocol: 'controller_execution_action_v1',
        scope,
        phase: 'report',
        state: 'finished',
        artifact_sha256: 'c'.repeat(64),
        report: {
          before_ordinal: 0,
          head: ref,
          final_checkpoint: ref,
          entries: selection.count,
          bytes: 0,
          operations: 0,
          inflight: null,
        },
        resources,
        lease_expires_at: new Date(Date.now() + 120000).toISOString(),
      },
    };
  };

  const insertExecution = async (seed: {
    execution: string;
    request: string;
    status: 'queued' | 'preparing' | 'running' | 'completed';
    materialized?: boolean;
    report?: boolean;
    state?: 'queued' | 'started' | 'finished';
    selectionManifest?: boolean;
    queuedAttempt?: boolean;
    orgId?: string;
    evaluationId?: string;
    preparation?: boolean;
  }) => {
    const orgId = seed.orgId ?? org;
    const evaluationId = seed.evaluationId ?? evaluation;
    const executionConfig =
      evaluationId === evaluation
        ? config
        : hostedEvalConfigSchema.parse({ ...config, evaluation_id: evaluationId });
    const executionSelection =
      evaluationId === evaluation ? selection : sealTrialSelection(executionConfig);
    const executionTrials = trialSelectionBatch(
      seed.execution,
      executionConfig,
      executionSelection,
      0,
      64,
    ).map(({ trial_id, scenario_id, coding_agent_index, repetition, attempt }) => ({
      trial_id,
      scenario_id,
      coding_agent_index,
      repetition,
      attempt,
    }));
    const selectionManifest = seed.selectionManifest ?? true;
    const materialized = selectionManifest && (seed.materialized ?? true);
    const workRequest = executeWork(
      evaluationId,
      seed.request,
      seed.state ?? (seed.status === 'queued' ? 'queued' : 'started'),
    );
    const requestHash = workRequest.request_hash;
    const report = seed.report ? reportFor(seed.execution, seed.request) : undefined;
    if (report) {
      objects.set(report.ref.key, report.bytes);
    }
    await admin.execute(sql`INSERT INTO malm.executions
      (id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,materialized_count,
       is_materialized,created_by_kind,created_by_id,created_at,updated_at)
      VALUES (${seed.execution}::uuid,${orgId}::uuid,${evaluationId}::uuid,
        ${JSON.stringify(executionConfig)}::jsonb,${JSON.stringify(manifest)}::jsonb,
        ${JSON.stringify({ manifest: selectionManifest ? toJsonValue(executionSelection) : null, trials: executionTrials })}::jsonb,
        ${seed.status},${seed.request}::uuid,${materialized ? executionSelection.count : 0},
        ${selectionManifest ? materialized : true},'api-key','key_test',${createdAt.toISOString()},${createdAt.toISOString()})`);
    await admin.execute(sql`INSERT INTO malm.execution_requests
      (id,execution_id,org_id,kind,request,resources,request_sha256,created_at)
      VALUES (${seed.request}::uuid,${seed.execution}::uuid,${orgId}::uuid,'submit',
        ${JSON.stringify(workRequest)}::jsonb,${JSON.stringify(resources)}::jsonb,${requestHash},
        ${createdAt.toISOString()})`);
    await admin.execute(sql`INSERT INTO malm.execution_states
      (execution_id,org_id,preparation,action,result_head,checkpoint)
      VALUES (${seed.execution}::uuid,${orgId}::uuid,
        ${seed.preparation ? JSON.stringify(toJsonValue(candidate)) : null}::jsonb,
        ${report ? JSON.stringify(report.action) : null}::jsonb,
        ${report ? JSON.stringify(report.head) : null}::jsonb,
        ${report ? JSON.stringify(report.ref) : null}::jsonb)`);
    if (seed.queuedAttempt) {
      await admin.execute(sql`INSERT INTO malm.attempts
        (org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,
         repetition,status,model_budget)
        VALUES (${orgId}::uuid,${seed.execution}::uuid,${trial.trial_id},1,${seed.request}::uuid,
          ${requestHash},0,0,1,'queued','{"calls":0,"tokens":0}'::jsonb)`);
    }
    if (report) {
      await admin.execute(sql`INSERT INTO malm.attempts
        (org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,
         repetition,status,controller_id,controller_epoch,lease_expires_at,retention_state,
         model_budget,checkpoint,capture,released_at)
        VALUES (${org}::uuid,${seed.execution}::uuid,${trial.trial_id},1,${seed.request}::uuid,
          ${requestHash},0,0,1,'completed',${controller},1,
          ${new Date(Date.now() + 120000).toISOString()},'released',
          '{"calls":0,"tokens":0}'::jsonb,${JSON.stringify(attemptCheckpoint)}::jsonb,
          ${JSON.stringify({
            protocol: 'trial_capture_state_v1',
            state: 'applied',
            verified: attemptCheckpoint,
            manifest: { redaction_checked: true },
            release_receipt_pending: false,
          })}::jsonb,${new Date().toISOString()})`);
    }
    return report;
  };

  beforeAll(async () => {
    suiteDatabase = await createSuiteDatabase('actions');
    url = suiteDatabase.url;
    admin = openDatabase(url);
    connections.push(admin);
    expect((await admin.execute(sql`SELECT to_regnamespace('malm') AS schema`)).rows).toStrictEqual(
      [{ schema: null }],
    );
    await ensureApiRole(admin);
    await migrate(url);
    // Run again to cover the replay path: applied checksums must match and be skipped.
    await migrate(url);
    await admin.execute(sql`ALTER ROLE malm_api LOGIN PASSWORD 'actions-integration-test'`);
    const connection = new URL(url);
    connection.username = 'malm_api';
    connection.password = 'actions-integration-test';
    api = openDatabase(connection.toString());
    connections.push(api);
    // The suspension operator and the trial controller connect as their own roles.
    for (const role of ['malm_controller', 'malm_operator']) {
      await admin.execute(
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'actions-integration-test'`,
      );
    }
    const controllerConnection = new URL(url);
    controllerConnection.username = 'malm_controller';
    controllerConnection.password = 'actions-integration-test';
    controllerDb = openDatabase(controllerConnection.toString());
    connections.push(controllerDb);
    const operatorConnection = new URL(url);
    operatorConnection.username = 'malm_operator';
    operatorConnection.password = 'actions-integration-test';
    policyUrl = operatorConnection.toString();
    await enrollOrganization(admin, org);
    await enrollOrganization(admin, other);
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,inputs,created_by_kind,created_by_id)
      VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify(config)}::jsonb,
        ${JSON.stringify(manifest)}::jsonb,'api-key','key_test')`,
    );

    store = createObjectStore({
      endpoint: 'http://127.0.0.1:9',
      region: 'test',
      accessKeyId: 'fixture',
      secretAccessKey: 'fixture-only',
    });
    vi.spyOn(store, 'readVerified').mockImplementation(({ key }) => {
      const body = objects.get(key);
      if (!body) {
        return Promise.reject(new Error(`Unexpected object ${key}.`));
      }
      return Promise.resolve(Readable.from([Buffer.from(body)]));
    });
    servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      storage: { store, bucket },
      verifyBuiltInApiKey: (secret) => {
        const principals = new Map([
          [apiKey, { actor: { kind: 'api-key' as const, id: 'key_test' }, org_id: org }],
          [otherKey, { actor: { kind: 'api-key' as const, id: 'key_other' }, org_id: other }],
        ]);
        const principal = principals.get(secret);
        if (!principal) {
          return Promise.reject(new Error('Unknown fixture key.'));
        }
        return Promise.resolve(principal);
      },
    });
  });
  afterAll(async () => {
    if (servers) {
      await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
      await servers.telemetry.shutdown();
    }
    store?.close();
    await Promise.all(connections.map((connection) => connection.$client.end()));
    await suiteDatabase?.drop();
  });

  const post = async (path: string, payload: object, key = apiKey) => {
    expect.assert(servers);
    return servers.publicApi.inject({
      method: 'POST',
      url: path,
      headers: { authorization: `Bearer ${key}` },
      payload,
    });
  };
  const get = (path: string, key = apiKey) => {
    expect.assert(servers);
    return servers.publicApi.inject({
      method: 'GET',
      url: path,
      headers: { authorization: `Bearer ${key}` },
    });
  };
  const stored = async (execution: string) => {
    const [row] = (
      await admin.execute(
        sql`SELECT ${executionRowProjection} FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id WHERE e.id=${execution}::uuid`,
      )
    ).rows;
    expect.assert(row);
    return executionRowSchema.parse(row);
  };
  const storedCancel = async (execution: string) => {
    const [row] = (
      await admin.execute(
        sql`SELECT e.cancel_requested_at,e.cancel_requested_by_kind,e.cancel_requested_by_id FROM malm.executions e WHERE e.id=${execution}::uuid`,
      )
    ).rows;
    expect.assert(row);
    const requestedAt = row['cancel_requested_at'];
    return {
      ...row,
      cancel_requested_at:
        requestedAt instanceof Date
          ? requestedAt
          : typeof requestedAt === 'string'
            ? new Date(requestedAt)
            : null,
    };
  };
  const expectError = (
    response: Awaited<ReturnType<typeof post>>,
    expected: { status: number; code: string; message: string; hint: string },
  ) => {
    expect(response.statusCode, response.body).toBe(expected.status);
    const body = apiErrorResponseSchema.parse(response.json());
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

  describe('cancel', () => {
    const cancellation = (execution: string, key?: string) =>
      post(`/v1/orgs/${org}/executions/${execution}/cancel`, {}, key);

    test.each([
      ['queued', false, 'cancelled', 'cancelled'],
      ['preparing', true, 'stopping', 'started'],
      ['running', true, 'stopping', 'started'],
    ] as const)('a %s execution ends %s', async (status, materialized, ended, work) => {
      const execution = id(status === 'queued' ? 10 : status === 'preparing' ? 11 : 12);
      const request = id(status === 'queued' ? 110 : status === 'preparing' ? 111 : 112);
      await insertExecution({
        execution,
        request,
        status,
        materialized,
        state: status === 'queued' ? 'queued' : 'started',
      });

      const response = await cancellation(execution);
      expect(response.statusCode).toBe(200);
      const result = executionSchema.parse(response.json());
      expect(result).toStrictEqual(await stored(execution));
      expect({
        status: result.status,
        work_request: result.work_request,
        cancel_requested_at: result.cancel_requested_at,
      }).toStrictEqual({
        status: ended,
        work_request: executeWork(evaluation, request, work),
        cancel_requested_at: result.cancel_requested_at,
      });
      expect.assert(result.cancel_requested_at);
      expect(await storedCancel(execution)).toStrictEqual({
        cancel_requested_at: new Date(result.cancel_requested_at),
        cancel_requested_by_kind: 'api-key',
        cancel_requested_by_id: 'key_test',
      });
    });

    test('a replayed cancel keeps the first request time', async () => {
      const execution = id(13);
      await insertExecution({ execution, request: id(113), status: 'queued', materialized: false });
      const first = await cancellation(execution);
      expect(first.statusCode).toBe(200);
      const recorded = executionSchema.parse(first.json()).cancel_requested_at;

      const replay = await cancellation(execution);
      expect(replay.statusCode).toBe(200);
      const result = executionSchema.parse(replay.json());
      expect(result).toStrictEqual(await stored(execution));
      expect(result.status).toBe('cancelled');
      expect(result.cancel_requested_at).toBe(recorded);
      expect((await stored(execution)).cancel_requested_at).toBe(recorded);
    });

    test('a terminal execution is returned unchanged', async () => {
      const execution = id(14);
      await insertExecution({
        execution,
        request: id(114),
        status: 'completed',
        state: 'finished',
      });
      const before = await stored(execution);
      const response = await cancellation(execution);
      expect(response.statusCode).toBe(200);
      expect(executionSchema.parse(response.json())).toStrictEqual(before);
      expect(await stored(execution)).toStrictEqual(before);
    });

    test('a cancel without held work cancels the execution and its queued attempts', async () => {
      const execution = id(16);
      const request = id(116);
      await insertExecution({
        execution,
        request,
        status: 'queued',
        selectionManifest: false,
        queuedAttempt: true,
      });

      const response = await cancellation(execution);
      expect(response.statusCode).toBe(200);
      const result = executionSchema.parse(response.json());
      expect(result).toStrictEqual(await stored(execution));
      expect({
        status: result.status,
        work_request: result.work_request,
      }).toStrictEqual({
        status: 'cancelled',
        work_request: executeWork(evaluation, request, 'cancelled'),
      });
      expect.assert(result.cancel_requested_at);
      expect(await storedCancel(execution)).toStrictEqual({
        cancel_requested_at: new Date(result.cancel_requested_at),
        cancel_requested_by_kind: 'api-key',
        cancel_requested_by_id: 'key_test',
      });
      const [attempt] = await admin
        .select({
          status: attempts.status,
          released: sql<boolean>`released_at IS NOT NULL`,
        })
        .from(attempts)
        .where(
          and(
            eq(attempts.org_id, org),
            eq(attempts.execution_id, execution),
            eq(attempts.trial_id, trial.trial_id),
          ),
        );
      expect(attempt).toStrictEqual({ status: 'cancelled', released: true });
    });

    test("another organization cannot cancel this organization's execution", async () => {
      const execution = id(15);
      await insertExecution({ execution, request: id(115), status: 'queued', materialized: false });
      const response = await post(`/v1/orgs/${other}/executions/${execution}/cancel`, {}, otherKey);
      expectError(response, {
        status: 404,
        code: 'NOT_FOUND',
        message: 'Execution not found.',
        hint: 'Check the resource ID within the selected organization.',
      });
      await inOrganization(
        api,
        { actor: { kind: 'api-key', id: 'key_other' }, org_id: other },
        async (client) => {
          expect(
            (
              await client.execute(
                sql`UPDATE malm.executions SET updated_at=now() WHERE id=${execution} RETURNING id`,
              )
            ).rows,
          ).toStrictEqual([]);
          expect(
            (await client.execute(sql`SELECT id FROM malm.executions WHERE id=${execution}`)).rows,
          ).toStrictEqual([]);
        },
      );
      expect((await stored(execution)).status).toBe('queued');
    });
  });

  describe('saved actions', () => {
    const gradeBody = (baseline: string, request: string) => ({
      request_id: request,
      expected_revision: 1,
      baseline_sha256: baseline,
      trials: [{ trial_id: trial.trial_id, attempt: 1 }],
    });

    test('grades a saved Kubernetes execution and replays the same request idempotently', async () => {
      const execution = id(20),
        request = id(120),
        executeRequest = id(220);
      const report = await insertExecution({
        execution,
        request: executeRequest,
        status: 'completed',
        report: true,
        state: 'finished',
      });
      expect.assert(report);
      const body = gradeBody(report.ref.sha256, request);
      const path = `/v1/orgs/${org}/executions/${execution}/grade`;

      const accepted = await post(path, body);
      expect(accepted.statusCode, accepted.body).toBe(202);
      const result = executionSchema.parse(accepted.json());
      expect(result).toStrictEqual(await stored(execution));
      expect(result.status).toBe('queued');
      expect.assert(result.work_request.action === 'grade');
      const work = result.work_request;
      const [revision] = work.grading_revisions;
      expect.assert(revision);
      expect(work).toStrictEqual({
        action: 'grade',
        action_revision: 2,
        request_id: request,
        request_hash: savedRequestHash(
          'grade',
          { orgId: org, evaluationId: evaluation, executionId: execution },
          body,
        ),
        state: 'queued',
        requested_by: { kind: 'api-key', id: 'key_test' },
        requested_at: work.requested_at,
        // Minted per request by the API telemetry span; executionSchema already checks its W3C format.
        traceparent: work.traceparent,
        baseline: { manifest_sha256: report.ref.sha256, checkpoint: report.ref },
        grading_revisions: [
          {
            trial_id: trial.trial_id,
            attempt: 1,
            grade_id: revision.grade_id,
            created_at: work.requested_at,
          },
        ],
      });
      expect(result.resources).toStrictEqual({
        concurrency: 1,
        cpu_millis: 500,
        memory_mib: 768,
        disk_mib: 256,
        pids: 192,
        timeout_seconds: 0,
        model_calls: 0,
        model_tokens: 0,
      });
      expect(revision.grade_id).toMatch(/^[0-9a-f-]{36}$/u);

      const replay = await post(path, body);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(executionSchema.parse(replay.json())).toStrictEqual(result);
      expect(await stored(execution)).toStrictEqual(result);
    });

    test('rejects a different body under an accepted saved request id', async () => {
      const execution = id(26),
        request = id(126),
        executeRequest = id(226);
      const report = await insertExecution({
        execution,
        request: executeRequest,
        status: 'completed',
        report: true,
        state: 'finished',
      });
      expect.assert(report);
      const path = `/v1/orgs/${org}/executions/${execution}/grade`;
      expect((await post(path, gradeBody(report.ref.sha256, request))).statusCode).toBe(202);
      const accepted = await stored(execution);

      const conflict = await post(path, gradeBody('f'.repeat(64), request));
      expectError(conflict, {
        status: 409,
        code: 'EXECUTION_REQUEST_CONFLICT',
        message: 'Request ID already belongs to different work.',
        hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
      });
      expect(await stored(execution)).toStrictEqual(accepted);
    });

    test('renders a saved Kubernetes execution and replays the same request idempotently', async () => {
      const execution = id(21),
        request = id(121),
        executeRequest = id(221);
      const report = await insertExecution({
        execution,
        request: executeRequest,
        status: 'completed',
        report: true,
        state: 'finished',
      });
      expect.assert(report);
      const body = { ...gradeBody(report.ref.sha256, request), trials: [] };
      const path = `/v1/orgs/${org}/executions/${execution}/render`;

      const accepted = await post(path, body);
      expect(accepted.statusCode, accepted.body).toBe(202);
      const result = executionSchema.parse(accepted.json());
      expect(result).toStrictEqual(await stored(execution));
      expect(result.status).toBe('queued');
      expect.assert(result.work_request.action === 'render');
      const work = result.work_request;
      expect(work).toStrictEqual({
        action: 'render',
        action_revision: 2,
        request_id: request,
        request_hash: savedRequestHash(
          'render',
          { orgId: org, evaluationId: evaluation, executionId: execution },
          body,
        ),
        state: 'queued',
        requested_by: { kind: 'api-key', id: 'key_test' },
        requested_at: work.requested_at,
        // Minted per request by the API telemetry span; executionSchema already checks its W3C format.
        traceparent: work.traceparent,
        baseline: { manifest_sha256: report.ref.sha256, checkpoint: report.ref },
        grading_revisions: [],
      });

      const replay = await post(path, body);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(executionSchema.parse(replay.json())).toStrictEqual(result);
      expect(await stored(execution)).toStrictEqual(result);
    });
  });

  describe('organization suspension', () => {
    const otherEvaluation = id(5);
    const runOperator = (action: 'suspend' | 'resume') => {
      const operator = new URL(policyUrl);
      expect({
        user: operator.username,
        loopback: ['127.0.0.1', '::1', 'localhost'].includes(operator.hostname),
      }).toStrictEqual({ user: 'malm_operator', loopback: true });
      execFileSync(
        process.execPath,
        [
          '--experimental-strip-types',
          join(import.meta.dirname, '../../../apps/api/src/auth/lifecycle/main.ts'),
        ],
        {
          env: {
            POLICY_DATABASE_URL: policyUrl,
            ORG_ID: org,
            ORGANIZATION_ACTION: action,
          },
          timeout: 15000,
          stdio: 'pipe',
        },
      );
    };
    // `pendingControllerAttempts` orders by admission time, which a refused claim still bumps, so
    // compare the work queue by a stable identity instead of admission order.
    const byExecutionThenTrial = (
      attempts: Awaited<ReturnType<typeof pendingControllerAttempts>>,
    ) =>
      attempts.toSorted(
        (left, right) =>
          left.execution_id.localeCompare(right.execution_id) ||
          left.trial_id.localeCompare(right.trial_id),
      );
    const pendingWork = async () =>
      byExecutionThenTrial(await pendingControllerAttempts(controllerDb, controller));

    test('suspending an organization holds queued and claimed work, refuses lease renewal and denies reads; resume restores them, and other organizations are unaffected', async () => {
      const claimedExecution = id(30),
        claimedRequest = id(130),
        queuedExecution = id(31),
        queuedRequest = id(131),
        otherExecution = id(32),
        otherRequest = id(132);
      // The fixture supports the claimed state: one execution is claimed before suspension and a
      // second one stays queued. Both are materialized so only the organization gate can stop them.
      await insertExecution({
        execution: claimedExecution,
        request: claimedRequest,
        status: 'queued',
        queuedAttempt: true,
      });
      await insertExecution({
        execution: queuedExecution,
        request: queuedRequest,
        status: 'queued',
        queuedAttempt: true,
        preparation: true,
      });
      await admin.execute(
        sql`INSERT INTO malm.evaluations(id,org_id,config,inputs,created_by_kind,created_by_id)
        VALUES (${otherEvaluation}::uuid,${other}::uuid,
          ${JSON.stringify(hostedEvalConfigSchema.parse({ ...config, evaluation_id: otherEvaluation }))}::jsonb,
          ${JSON.stringify(manifest)}::jsonb,'api-key','key_other')`,
      );
      await insertExecution({
        execution: otherExecution,
        request: otherRequest,
        status: 'queued',
        queuedAttempt: true,
        preparation: true,
        orgId: other,
        evaluationId: otherEvaluation,
      });

      const claimOf = (execution: string, request: string) => ({
        org_id: org,
        execution_id: execution,
        trial_id: trial.trial_id,
        attempt: 1,
        request_id: request,
        controller_id: controller,
      });
      const queuedClaim = claimOf(queuedExecution, queuedRequest);
      const otherPending = {
        org_id: other,
        execution_id: otherExecution,
        trial_id: trial.trial_id,
        attempt: 1,
        request_id: otherRequest,
        controller_id: controller,
      };
      const claimed = await claimTrialAttempt(
        controllerDb,
        claimOf(claimedExecution, claimedRequest),
      );
      expect.assert(claimed);
      expect(claimed).toStrictEqual({
        org_id: org,
        execution_id: claimedExecution,
        trial_id: trial.trial_id,
        attempt: 1,
        request_id: claimedRequest,
        controller_id: controller,
        controller_epoch: 1,
      });
      expect(await pendingWork()).toStrictEqual(
        byExecutionThenTrial([
          {
            org_id: org,
            execution_id: queuedExecution,
            trial_id: trial.trial_id,
            attempt: 1,
            request_id: queuedRequest,
            controller_id: controller,
          },
          otherPending,
        ]),
      );

      runOperator('suspend');

      try {
        expect(
          (
            await admin.execute(
              sql`SELECT id,status FROM malm.organizations WHERE id IN (${org},${other}) ORDER BY id`,
            )
          ).rows,
        ).toStrictEqual([
          { id: org, status: 'suspended' },
          { id: other, status: 'active' },
        ]);
        // Queued work: it disappears from the claim queue and a direct claim is refused.
        expect(await pendingWork()).toStrictEqual(byExecutionThenTrial([otherPending]));
        expect(await claimTrialAttempt(controllerDb, queuedClaim)).toBeNull();
        expect(await materializeControllerExecution(controllerDb, org, queuedExecution)).toBeNull();
        // Claimed work: lease renewal is refused, which is what stops a live runtime.
        expect(await renewTrialLease(controllerDb, claimed)).toBe(false);
        await expect(readControllerWork(controllerDb, claimed)).rejects.toMatchObject({
          status: 409,
          code: 'ATTEMPT_NOT_STARTABLE',
          message: 'Trial cannot start under its current ownership or policy.',
        });
        // HTTP reads: the whole organization is denied, while the other organization still reads.
        for (const execution of [claimedExecution, queuedExecution]) {
          expectError(await get(`/v1/orgs/${org}/executions/${execution}`), {
            status: 403,
            code: 'ORG_SUSPENDED',
            message: 'Organization is suspended.',
            hint: 'Check the selected organization and its access status with an administrator.',
          });
        }
        const otherRead = await get(`/v1/orgs/${other}/executions/${otherExecution}`, otherKey);
        expect(otherRead.statusCode, otherRead.body).toBe(200);
        expect(executionSchema.parse(otherRead.json())).toStrictEqual({
          ...(await stored(otherExecution)),
          progress: {
            total: 1,
            queued: 1,
            preparing: 0,
            running: 0,
            finalizing: 0,
            stopping: 0,
            completed: 0,
            failed: 0,
            cancelled: 0,
            unknown: 0,
            retained: 0,
            requested_concurrency: 1,
            effective_concurrency: 1,
            admitted_pending: 0,
            materialized: 1,
          },
        });
        expect(await pendingWork()).toStrictEqual(byExecutionThenTrial([otherPending]));

        runOperator('resume');

        expect(
          (
            await admin.execute(
              sql`SELECT id,status FROM malm.organizations WHERE id IN (${org},${other}) ORDER BY id`,
            )
          ).rows,
        ).toStrictEqual([
          { id: org, status: 'active' },
          { id: other, status: 'active' },
        ]);
        // Queued work resumes: it is offered again and can be claimed exactly once.
        expect(await pendingWork()).toStrictEqual(
          byExecutionThenTrial([
            otherPending,
            {
              org_id: org,
              execution_id: queuedExecution,
              trial_id: trial.trial_id,
              attempt: 1,
              request_id: queuedRequest,
              controller_id: controller,
            },
          ]),
        );
        expect(await claimTrialAttempt(controllerDb, queuedClaim)).toStrictEqual({
          org_id: org,
          execution_id: queuedExecution,
          trial_id: trial.trial_id,
          attempt: 1,
          request_id: queuedRequest,
          controller_id: controller,
          controller_epoch: 1,
        });
        // Claimed work continues: its lease can be renewed again.
        expect(await renewTrialLease(controllerDb, claimed)).toBe(true);
        expect(await pendingWork()).toStrictEqual(byExecutionThenTrial([otherPending]));
        const resumed = await get(`/v1/orgs/${org}/executions/${claimedExecution}`);
        expect(resumed.statusCode, resumed.body).toBe(200);
        expect(executionSchema.parse(resumed.json())).toStrictEqual({
          ...(await stored(claimedExecution)),
          progress: {
            total: 1,
            queued: 0,
            preparing: 1,
            running: 0,
            finalizing: 0,
            stopping: 0,
            completed: 0,
            failed: 0,
            cancelled: 0,
            unknown: 0,
            retained: 1,
            requested_concurrency: 1,
            effective_concurrency: 1,
            admitted_pending: 1,
            materialized: 1,
          },
        });
        // Nothing was lost or duplicated: three executions, one attempt each, and the other
        // organization still has its own untouched queued work.
        expect(
          (
            await admin.execute(
              sql`SELECT execution_id,status,count(*)::int AS attempts,
                count(*) FILTER (WHERE controller_id IS NOT NULL)::int AS owned
                FROM malm.attempts
                WHERE execution_id IN (${claimedExecution},${queuedExecution},${otherExecution})
                GROUP BY execution_id,status ORDER BY execution_id`,
            )
          ).rows,
        ).toStrictEqual([
          { execution_id: claimedExecution, status: 'preparing', attempts: 1, owned: 1 },
          { execution_id: queuedExecution, status: 'preparing', attempts: 1, owned: 1 },
          { execution_id: otherExecution, status: 'queued', attempts: 1, owned: 0 },
        ]);
        expect(
          (
            await admin.execute(
              sql`SELECT count(*)::int AS executions FROM malm.executions
                WHERE id IN (${claimedExecution},${queuedExecution},${otherExecution})`,
            )
          ).rows,
        ).toStrictEqual([{ executions: 3 }]);
      } finally {
        // Resume is idempotent: it writes `status='active'` on an already-active organization,
        // so this cannot fail or double-suspend after the explicit resume above. It only guards
        // against a failure leaving the org suspended.
        runOperator('resume');
      }
    });
  });
});
