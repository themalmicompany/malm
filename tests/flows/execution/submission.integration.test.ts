import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import {
  apiErrorResponseSchema,
  canonicalJson,
  jsonObjectSchema,
  parseJson,
  toJsonValue,
  traceparentSchema,
} from '@malm/contracts';
import {
  executionResourcesSchema,
  hostedEvalConfigSchema,
  sealTrialSelection,
  trialSelectionBatch,
} from '@malm/eval-contracts';
import type { executionSubmissionSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { Database } from '../../../apps/api/src/database/connection.ts';
import { buildServers } from '../../../apps/api/src/server.ts';
import { createObjectStore } from '@malm/object-storage';
import { attempts } from '../../../apps/api/src/evals/database/tables/attempts.ts';
import { executionRowSchema } from '../../../apps/api/src/evals/executions/records.schema.ts';
import { executionRowProjection } from '../../../apps/api/src/evals/executions/records.ts';
import { executionResourcesFor } from '../../../apps/api/src/evals/executions/admission.ts';
import {
  materializeControllerExecution,
  pendingControllerMaterializations,
} from '../../../apps/api/src/evals/executions/controller/materialization.ts';
import { config as baseConfig } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import { submissionReceiptSchema } from '../../../apps/cli/src/api-client/evals/submission/submission.schema.ts';
import {
  dbUrl,
  openDisposablePostgres,
  runCli,
} from '../../support/disposable-postgres.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../../apps/api/src/auth/built-in/unused.fixture.ts';

const id = (number: number) => `70000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const org = id(1),
  other = id(2),
  evaluation = id(3),
  plan = id(4);
const bucket = 'submission-inputs';
const apiKey = 'malm_submission-key',
  otherKey = 'malm_submission-other-key';
const config = hostedEvalConfigSchema.parse({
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
const manifest = {
  schema_version: 1,
  org_id: org,
  evaluation_id: evaluation,
  revision: 1,
  upload_id: plan,
  files: [],
};
const manifestBytes = Buffer.from(JSON.stringify(manifest));
const reference = {
  key: 'inputs/manifest',
  sha256: createHash('sha256').update(manifestBytes).digest('hex'),
  bytes: manifestBytes.byteLength,
  revision: 1,
};

describe.skipIf(!dbUrl)('CLI submission through HTTP and PostgreSQL', () => {
  let admin: Database, controller: Database, api: Database;
  let store: ReturnType<typeof createObjectStore> | undefined;
  let servers: Awaited<ReturnType<typeof buildServers>> | undefined;
  let s3: Server | undefined;
  let origin: string, directory: string;
  let closeDatabase: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const database = await openDisposablePostgres('submission');
    closeDatabase = database.close;
    admin = database.admin;
    controller = await database.connect('malm_controller');
    api = await database.connect('malm_api');
    await enrollOrganization(admin, org);
    await enrollOrganization(admin, other);
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,inputs,created_by_kind,created_by_id)
      VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify(config)}::jsonb,
        ${JSON.stringify(reference)}::jsonb,'api-key','key_test')`,
    );

    const objectServer = createServer((request, reply) => {
      const path = decodeURIComponent(new URL(request.url ?? '/', 'http://fixture').pathname);
      if (request.method !== 'GET' || path !== `/${bucket}/${reference.key}`) {
        reply.writeHead(404, { 'content-type': 'application/xml' });
        reply.end('<Error><Code>NoSuchKey</Code></Error>');
        return;
      }
      reply.writeHead(200, {
        'content-type': 'application/json',
        'content-length': manifestBytes.byteLength,
      });
      reply.end(manifestBytes);
    });
    s3 = objectServer;
    await new Promise<void>((resolve) => objectServer.listen(0, '127.0.0.1', resolve));
    const address = objectServer.address();
    expect.assert(address && typeof address !== 'string');
    store = createObjectStore({
      endpoint: `http://127.0.0.1:${String(address.port)}`,
      region: 'test',
      accessKeyId: 'fixture',
      secretAccessKey: 'fixture-only',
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
    origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
    directory = await realpath(await mkdtemp(join(tmpdir(), 'malm-submission-')));
  });
  afterAll(async () => {
    if (servers) {
      await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
      await servers.telemetry.shutdown();
    }
    store?.close();
    s3?.close();
    s3?.closeAllConnections();
    await closeDatabase?.();
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  const cli = (args: string[], key = apiKey) =>
    runCli(origin, args, {
      cwd: directory,
      env: { PATH: process.env['PATH'], HOME: directory, MALM_HOME: directory, MALM_API_KEY: key },
    });
  /** Parses a CLI failure and the API correlation id it forwarded, which must look like the API's. */
  const failureOf = (stdout: string) => {
    const output = jsonObjectSchema.parse(parseJson(stdout));
    const details = jsonObjectSchema.parse(jsonObjectSchema.parse(output['error'])['details']);
    const source =
      details['api_error'] === undefined ? details : jsonObjectSchema.parse(details['api_error']);
    const correlation = apiErrorResponseSchema.shape.error.shape.request_id.parse(
      source['request_id'],
    );
    // Fastify counts request ids per server in base 36: req-1 … req-a.
    expect(correlation).toMatch(/^req-[0-9a-z]+$/u);
    return { output, correlation };
  };
  const receiptFor = (request: z.infer<typeof executionSubmissionSchema>) =>
    submissionReceiptSchema.parse({
      schema_version: 1,
      origin,
      profile: 'default',
      organization_id: org,
      evaluation_id: evaluation,
      request,
      request_sha256: canonicalJson(toJsonValue(request)).hash,
      created_at: new Date().toISOString(),
    });
  const writeReceipt = async (name: string, receipt: unknown) => {
    const path = join(directory, name);
    await writeFile(path, JSON.stringify(receipt), { mode: 0o600 });
    return path;
  };

  // These four steps run in order and share the one accepted submission.
  let first:
    | {
        output: z.infer<typeof jsonObjectSchema>;
        receipt: z.infer<typeof submissionReceiptSchema>;
        receiptPath: string;
        executionId: string;
        selectedTrial: string;
      }
    | undefined;

  test('the CLI submission is accepted with a receipt and a frozen selection', async () => {
    const submitted = await cli(['eval', 'execute', '--evaluation', evaluation]);
    expect({ code: submitted.code, stderr: submitted.stderr }).toStrictEqual({
      code: 0,
      stderr: '',
    });
    const output = jsonObjectSchema.parse(parseJson(submitted.stdout));
    const data = jsonObjectSchema.parse(output['data']);
    const receiptPath = data['receipt_path'];
    expect.assert(typeof receiptPath === 'string');
    const receipt = submissionReceiptSchema.parse(JSON.parse(await readFile(receiptPath, 'utf8')));
    const request = receipt.request;
    const executionId = receipt.execution_id;
    expect.assert(executionId);
    expect(receipt).toStrictEqual({
      schema_version: 1,
      origin,
      profile: 'default',
      organization_id: org,
      evaluation_id: evaluation,
      request: {
        evaluation_id: evaluation,
        request_id: request.request_id,
        expected_revision: 1,
        input_sha256: reference.sha256,
      },
      request_sha256: canonicalJson(
        toJsonValue({
          evaluation_id: evaluation,
          request_id: request.request_id,
          expected_revision: 1,
          input_sha256: reference.sha256,
        }),
      ).hash,
      created_at: receipt.created_at,
      execution_id: executionId,
    });
    expect(receipt.created_at).toBe(new Date(receipt.created_at).toISOString());
    expect(receiptPath).toBe(
      join(directory, 'receipts', 'submissions', `${request.request_id}.json`),
    );
    expect(output).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      data: {
        execution: {
          evaluation_id: evaluation,
          execution_id: executionId,
          request_id: request.request_id,
          action: 'execute',
          status: 'queued',
          selected_trials: 1,
          cancel_requested_at: null,
          observation: null,
        },
        receipt_path: receiptPath,
        resumed: false,
        next_action: {
          argv: [
            'malm',
            '--api-origin',
            origin,
            '--profile',
            'default',
            '--org',
            org,
            '--allow-loopback-http',
            'execution',
            'watch',
            '--evaluation',
            evaluation,
            '--execution',
            executionId,
            '--request',
            request.request_id,
          ],
          cwd: directory,
        },
      },
    });

    const [row] = (
      await admin.execute(
        sql`SELECT ${executionRowProjection} FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id`,
      )
    ).rows;
    expect.assert(row);
    const contract = executionRowSchema.parse(row);
    const { created_at, updated_at, work_request, ...stable } = contract;
    const { requested_at, traceparent, ...requested } = work_request;
    expect(created_at).toBe(new Date(String(row['created_at'])).toISOString());
    expect(updated_at).toBe(new Date(String(row['updated_at'])).toISOString());
    const selection = sealTrialSelection(config);
    const [selectedTrial] = trialSelectionBatch(executionId, config, selection, 0, 64);
    expect.assert(selectedTrial);
    expect(stable).toStrictEqual({
      id: executionId,
      org_id: org,
      evaluation_id: evaluation,
      config_snapshot: config,
      input_manifest: reference,
      // One scenario, one agent and one repetition select exactly one trial.
      selected_trials: [
        {
          trial_id: selectedTrial.trial_id,
          scenario_id: 'scenario-0',
          coding_agent_index: 0,
          repetition: 1,
          attempt: 1,
        },
      ],
      selection_manifest: selection,
      status: 'queued',
      resources: executionResourcesSchema.parse(executionResourcesFor(config, selection.count)),
      worker_id: null,
      owner_epoch: 0,
      cancel_requested_at: null,
    });
    expect(requested).toStrictEqual({
      action: 'execute',
      action_revision: 1,
      request_id: request.request_id,
      request_hash: receipt.request_sha256,
      state: 'queued',
      requested_by: { kind: 'api-key', id: 'key_test' },
    });
    expect(requested_at).toBe(new Date(requested_at).toISOString());
    // The API telemetry span mints a trace for every accepted request.
    expect(() => traceparentSchema.parse(traceparent)).not.toThrow();
    first = { output, receipt, receiptPath, executionId, selectedTrial: selectedTrial.trial_id };
  });

  test('the controller materializes exactly the frozen selection', async () => {
    expect.assert(first, 'needs the acceptance step; run this file in order');
    const { receipt, executionId, selectedTrial } = first;
    // HTTP acceptance freezes the selection; the controller creates the queued attempts.
    expect(await pendingControllerMaterializations(controller)).toStrictEqual([
      { org_id: org, execution_id: executionId },
    ]);
    expect(await materializeControllerExecution(controller, org, executionId)).toStrictEqual({
      cursor: 1,
      complete: true,
    });
    expect(await pendingControllerMaterializations(controller)).toStrictEqual([]);
    expect(
      await admin
        .select({
          org_id: attempts.org_id,
          execution_id: attempts.execution_id,
          trial_id: attempts.trial_id,
          attempt: attempts.attempt,
          request_id: attempts.request_id,
          request_sha256: attempts.request_sha256,
          scenario_index: attempts.scenario_index,
          agent_index: attempts.agent_index,
          repetition: attempts.repetition,
          status: attempts.status,
          model_budget: attempts.model_budget,
        })
        .from(attempts),
    ).toStrictEqual([
      {
        org_id: org,
        execution_id: executionId,
        trial_id: selectedTrial,
        attempt: 1,
        request_id: receipt.request.request_id,
        request_sha256: receipt.request_sha256,
        scenario_index: 0,
        agent_index: 0,
        repetition: 1,
        status: 'queued',
        model_budget: { calls: 0, tokens: 0 },
      },
    ]);
    expect(
      (
        await admin.execute(
          sql`SELECT materialized_count::int AS materialized_count,is_materialized FROM malm.executions`,
        )
      ).rows,
    ).toStrictEqual([{ materialized_count: 1, is_materialized: true }]);
  });

  test('replaying the receipt returns the same execution without new work', async () => {
    expect.assert(first, 'needs the acceptance step; run this file in order');
    const { output, receipt } = first;
    const rows = (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
      attemptRows = (
        await admin.execute(sql`SELECT * FROM malm.attempts ORDER BY execution_id,trial_id`)
      ).rows;
    const replayReceipt: Record<string, unknown> = { ...receipt };
    delete replayReceipt['execution_id'];
    const replayPath = await writeReceipt('replay.json', replayReceipt);
    const replay = await cli([
      'eval',
      'execute',
      '--evaluation',
      evaluation,
      '--resume',
      replayPath,
    ]);
    expect({ code: replay.code, stderr: replay.stderr }).toStrictEqual({ code: 0, stderr: '' });
    expect(jsonObjectSchema.parse(parseJson(replay.stdout))).toStrictEqual({
      ...output,
      data: { ...jsonObjectSchema.parse(output['data']), receipt_path: replayPath, resumed: true },
    });
    expect(
      (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
    ).toStrictEqual(rows);
    expect(
      (await admin.execute(sql`SELECT * FROM malm.attempts ORDER BY execution_id,trial_id`)).rows,
    ).toStrictEqual(attemptRows);
  });

  test('a reused request id with different inputs is rejected without changes', async () => {
    expect.assert(first, 'needs the acceptance step; run this file in order');
    const request = first.receipt.request;
    const rows = (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows;
    const conflictPath = await writeReceipt(
      'conflict.json',
      receiptFor({ ...request, expected_revision: 2 }),
    );
    const rejected = await cli([
      'eval',
      'execute',
      '--evaluation',
      evaluation,
      '--resume',
      conflictPath,
    ]);
    expect({ code: rejected.code, stderr: rejected.stderr }).toStrictEqual({ code: 1, stderr: '' });
    const { output, correlation } = failureOf(rejected.stdout);
    expect(output).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'EXECUTION_REJECTED',
        message: 'Request ID already belongs to different inputs.',
        retryable: false,
        hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
        details: {
          request_id: request.request_id,
          receipt_path: conflictPath,
          outcome_uncertain: false,
          status: 409,
          api_error: {
            code: 'EXECUTION_REQUEST_CONFLICT',
            message: 'Request ID already belongs to different inputs.',
            hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
            status: 409,
            request_id: correlation,
          },
        },
      },
    });
    expect(
      (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
    ).toStrictEqual(rows);
  });

  test.each([
    ['expected_revision', 2, reference.sha256],
    ['input_sha256', 1, 'b'.repeat(64)],
  ] as const)('rejects a stale %s before creating work', async (field, revision, input) => {
    const request = {
      evaluation_id: evaluation,
      request_id: id(field === 'expected_revision' ? 5 : 6),
      expected_revision: revision,
      input_sha256: input,
    };
    const path = await writeReceipt(`${field}.json`, receiptFor(request));
    const before = (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows;
    const result = await cli(['eval', 'execute', '--evaluation', evaluation, '--resume', path]);
    expect({ code: result.code, stderr: result.stderr }).toStrictEqual({ code: 1, stderr: '' });
    const { output: failed, correlation } = failureOf(result.stdout);
    expect(failed).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'EXECUTION_REJECTED',
        message: 'Seal the current evaluation inputs before submission.',
        retryable: false,
        hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
        details: {
          request_id: request.request_id,
          receipt_path: path,
          outcome_uncertain: false,
          status: 409,
          api_error: {
            code: 'EVALUATION_INPUTS_STALE',
            message: 'Seal the current evaluation inputs before submission.',
            hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
            status: 409,
            request_id: correlation,
          },
        },
      },
    });
    expect(
      (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
    ).toStrictEqual(before);
  });

  test("another organization's key cannot see the evaluation", async () => {
    const before = (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows;
    const result = await cli(['eval', 'execute', '--evaluation', evaluation], otherKey);
    expect({ code: result.code, stderr: result.stderr }).toStrictEqual({ code: 1, stderr: '' });
    const { output: failed, correlation } = failureOf(result.stdout);
    expect(failed).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'Evaluation not found.',
        retryable: false,
        hint: 'Check the resource ID within the selected organization.',
        details: { status: 404, request_id: correlation },
      },
    });
    expect(
      (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
    ).toStrictEqual(before);
  });
});
