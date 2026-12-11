import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Database } from '../../../apps/api/src/database/connection.ts';
import {
  dbUrl,
  openDisposablePostgres,
  runCli,
} from '../../support/disposable-postgres.fixture.ts';
import { sql } from 'drizzle-orm';
import { evaluations as evaluationsTable } from '../../../apps/api/src/evals/database/tables/evaluations.ts';
import { connections } from '../../../apps/api/src/evals/database/tables/connections.ts';
import { config } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import { executionPreviewSchema } from '@malm/eval-contracts';
import { previewExecution } from '../../../apps/api/src/evals/executions/service.ts';
import {
  submitExecution,
  type SubmissionRequest,
} from '../../../apps/api/src/evals/executions/submission.ts';
import { readTrialProgress } from '../../../apps/api/src/evals/executions/history/trials.ts';
import {
  ApiError,
  apiErrorResponseSchema,
  canonicalJson,
  jsonObjectSchema,
  parseJson,
  toJsonValue,
} from '@malm/contracts';
import { buildServers } from '../../../apps/api/src/server.ts';
import { createObjectStore } from '@malm/object-storage';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inOrganization } from '../../../apps/api/src/database/client.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../../apps/api/src/auth/built-in/unused.fixture.ts';

const id = (number: number) => `50000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const org = id(1),
  evaluation = id(2);

const submit = (
  tenant: SubmissionRequest['tenant'],
  store: SubmissionRequest['store'],
  body: SubmissionRequest['body'],
) =>
  submitExecution({ tenant, store, bucket: 'private', orgId: org, evaluationId: evaluation, body });

const expectedApiError = (status: number) => ({
  apiCode: status === 404 ? 'NOT_FOUND' : status === 429 ? 'RATE_LIMITED' : 'SERVICE_UNAVAILABLE',
  apiMessage:
    status === 404
      ? 'Evaluation not found.'
      : status === 429
        ? 'Identity verification is busy.'
        : 'Request could not be processed.',
  apiHint:
    status === 404
      ? 'Check the resource ID within the selected organization.'
      : status === 429
        ? 'Wait for identity verification capacity.'
        : 'Read the current operation state before retrying a write. Preserve its request ID and report this correlation ID if the failure persists.',
});

describe.skipIf(!dbUrl)('submission recovery against migrated PostgreSQL', () => {
  let admin: Database, api: Database;
  let closeDatabase: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    const database = await openDisposablePostgres('dispatch');
    closeDatabase = database.close;
    admin = database.admin;
    api = await database.connect('malm_api');
  });
  afterAll(async () => {
    await closeDatabase?.();
  });
  beforeEach(async () => {
    await admin.execute(sql`TRUNCATE malm.organizations CASCADE`);
    await enrollOrganization(admin, org, 'Test');
    await admin.insert(evaluationsTable).values({
      id: evaluation,
      org_id: org,
      config: { ...config, evaluation_id: evaluation },
      created_by_kind: 'api-key',
      created_by_id: 'key_test',
    });
  });
  const tenant: SubmissionRequest['tenant'] = (work) =>
    inOrganization(
      api,
      { actor: { kind: 'api-key', id: 'key_test' }, org_id: org },
      (client, organization) => work(client, organization, { kind: 'api-key', id: 'key_test' }),
      true,
    );
  const savedConfig = (settings: { repetitions: number; concurrency: number }) => ({
    ...config,
    evaluation_id: evaluation,
    scenarios: config.scenarios.slice(0, 1),
    agents: [
      {
        kind: 'opencode',
        model: 'deepseek/deepseek-flash',
        auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
      },
    ],
    env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' } },
    settings,
  });

  test('retained evidence limits do not block admission or a replay', async () => {
    const reference = {
      key: 'inputs/manifest',
      sha256: 'a'.repeat(64),
      bytes: 100,
      revision: 1,
    };
    await admin.execute(
      sql`UPDATE malm.evaluations SET inputs=${JSON.stringify(reference)}::jsonb,config=${JSON.stringify(
        savedConfig({ repetitions: 1, concurrency: 1 }),
      )}::jsonb WHERE id=${evaluation}::uuid`,
    );
    const store: SubmissionRequest['store'] = {
      verify: (input) => Promise.resolve(input),
      readJson: (_ref, schema) =>
        Promise.resolve(
          schema.parse({
            schema_version: 1,
            org_id: org,
            evaluation_id: evaluation,
            revision: 1,
            upload_id: id(9),
            files: [],
          }),
        ),
    };
    const request = {
      evaluation_id: evaluation,
      request_id: id(3),
      expected_revision: 1,
      input_sha256: reference.sha256,
    };
    const preview = await tenant((client, organization) =>
      previewExecution(client, organization, { body: {}, evaluationId: evaluation }),
    );
    expect(preview.blockers).toStrictEqual([]);
    const accepted = await submit(tenant, store, request);
    await admin.execute(
      sql`UPDATE malm.execution_states SET reserved_bytes=190000000,reserved_operations=1900 WHERE execution_id=${accepted.id}::uuid`,
    );
    const busy = await tenant((client) => readTrialProgress(client, org, evaluation, accepted.id));
    expect(busy.admission_blocker).toBeUndefined();
    await admin.execute(
      sql`UPDATE malm.execution_states SET reserved_bytes=0,reserved_operations=0,uploaded_bytes=190000000,upload_operations=1900 WHERE execution_id=${accepted.id}::uuid`,
    );
    const exhausted = await tenant((client) =>
      readTrialProgress(client, org, evaluation, accepted.id),
    );
    expect(exhausted.admission_blocker).toBeUndefined();
    expect(await submit(tenant, store, request)).toStrictEqual(accepted);
  });

  test('two concurrent resubmissions of one request return the same execution', async () => {
    const reference = {
      key: 'inputs/manifest',
      sha256: 'a'.repeat(64),
      bytes: 100,
      revision: 1,
    };
    await admin.execute(
      sql`UPDATE malm.evaluations SET inputs=${JSON.stringify(reference)}::jsonb,config=${JSON.stringify(
        savedConfig({ repetitions: 1, concurrency: 1 }),
      )}::jsonb WHERE id=${evaluation}::uuid`,
    );
    const store: SubmissionRequest['store'] = {
      verify: (input) => Promise.resolve(input),
      readJson: (_ref, schema) =>
        Promise.resolve(
          schema.parse({
            schema_version: 1,
            org_id: org,
            evaluation_id: evaluation,
            revision: 1,
            upload_id: id(9),
            files: [],
          }),
        ),
    };
    const request = {
      evaluation_id: evaluation,
      request_id: id(5),
      expected_revision: 1,
      input_sha256: reference.sha256,
    };
    const [first, second] = await Promise.all([
      submit(tenant, store, request),
      submit(tenant, store, request),
    ]);
    expect(second).toStrictEqual(first);
    expect(
      (
        await admin.execute(
          sql`SELECT count(*)::int AS count FROM malm.executions WHERE org_id=${org}::uuid`,
        )
      ).rows,
    ).toStrictEqual([{ count: 1 }]);
  });

  test('a preview of an eval that uses a connection matches the preview contract', async () => {
    const connection = id(7);
    await admin.insert(connections).values({
      id: connection,
      org_id: org,
      name: 'inventory',
      kind: 'static',
      auth: { type: 'static', fields: ['token'] },
      destinations: ['https://example.invalid'],
      encrypted_token: 'encrypted',
      key_id: 'key',
      check_status: 'authorized',
    });
    await admin.execute(
      sql`UPDATE malm.evaluations SET config=${JSON.stringify({
        ...savedConfig({ repetitions: 1, concurrency: 1 }),
        env: {
          MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' },
          INVENTORY_TOKEN: {
            kind: 'connection',
            name: 'inventory',
            field: 'token',
            id: connection,
            revision: 1,
          },
        },
      })}::jsonb WHERE id=${evaluation}::uuid`,
    );
    const preview = executionPreviewSchema.parse(
      await tenant((client, organization) =>
        previewExecution(client, organization, { body: {}, evaluationId: evaluation }),
      ),
    );
    expect(
      preview.credentials.find((item) => item.reference === 'inventory')?.connection,
    ).toStrictEqual({
      name: 'inventory',
      revision: 1,
      field: 'token',
      check_status: 'authorized',
    });
  });

  test.each([3, 8])('concurrency %i is accepted by preview and submission', async (concurrency) => {
    const reference = {
      key: 'inputs/manifest',
      sha256: 'a'.repeat(64),
      bytes: 100,
      revision: 1,
    };
    await admin.execute(
      sql`UPDATE malm.evaluations SET inputs=${JSON.stringify(reference)}::jsonb,config=${JSON.stringify(
        savedConfig({ repetitions: 10, concurrency }),
      )}::jsonb WHERE id=${evaluation}::uuid`,
    );
    const preview = executionPreviewSchema.parse(
      await tenant((client, organization) =>
        previewExecution(client, organization, { body: {}, evaluationId: evaluation }),
      ),
    );
    expect({
      blockers: preview.blockers,
      concurrency: preview.effective_concurrency,
      profile: preview.task_enforcement?.effective_concurrency,
      resources: preview.resources.concurrency,
    }).toStrictEqual({
      blockers: [],
      concurrency,
      profile: 1,
      resources: concurrency,
    });
    const store: SubmissionRequest['store'] = {
      verify: (input) => Promise.resolve(input),
      readJson: (_reference, schema) =>
        Promise.resolve(
          schema.parse({
            schema_version: 1,
            org_id: org,
            evaluation_id: evaluation,
            revision: 1,
            upload_id: id(3),
            files: [],
          }),
        ),
    };
    const response = await submit(tenant, store, {
      evaluation_id: evaluation,
      request_id: id(4),
      expected_revision: 1,
      input_sha256: reference.sha256,
    });
    expect(response.resources).toStrictEqual(preview.resources);
  });

  test.each([404, 429, 503])(
    'real API and CLI preserve recovery guidance for submission HTTP %i',
    async (status) => {
      const directory = await mkdtemp(join(tmpdir(), 'malm-submission-error-'));
      const store = createObjectStore({
        endpoint: 'http://127.0.0.1:9',
        region: 'test',
        accessKeyId: 'fixture',
        secretAccessKey: 'fixture-only',
      });
      let verifications = 0;
      const servers = await buildServers({
        ...unusedBuiltIn,
        pool: api,
        storage: { store, bucket: 'unused-error-fixture' },
        verifyBuiltInApiKey: () => {
          if (++verifications > 1 && status !== 404) {
            throw status === 429
              ? new ApiError(429, 'RATE_LIMITED', {
                  message: 'Identity verification is busy.',
                  hint: 'Wait for identity verification capacity.',
                })
              : new Error('fixture-private-upstream-secret');
          }
          return Promise.resolve({ actor: { kind: 'api-key', id: 'key_test' }, org_id: org });
        },
      });
      try {
        const origin = await servers.publicApi.listen({ port: 0, host: '127.0.0.1' });
        const request = {
          evaluation_id: id(9),
          request_id: id(4),
          expected_revision: 1,
          input_sha256: 'a'.repeat(64),
        };
        const receiptPath = join(directory, 'receipt.json');
        const receipt = JSON.stringify({
          schema_version: 1,
          origin,
          profile: 'default',
          organization_id: org,
          evaluation_id: id(9),
          request,
          request_sha256: canonicalJson(toJsonValue(request)).hash,
          created_at: new Date().toISOString(),
        });
        await writeFile(receiptPath, receipt, { mode: 0o600 });
        const result = await runCli(
          origin,
          ['eval', 'execute', '--evaluation', id(9), '--resume', receiptPath],
          {
            env: { ...process.env, MALM_API_KEY: 'malm_fixture-only', MALM_HOME: directory },
          },
        );
        expect(result.code).toBe(1);
        expect(result.stderr).toBe('');
        expect(result.stdout + result.stderr).not.toContain('fixture-private-upstream-secret');
        const uncertain = status === 503;
        const { apiCode, apiMessage, apiHint } = expectedApiError(status);
        const resume = `Resume the same request with malm --api-origin ${origin} --profile default --org ${org} --allow-loopback-http eval execute --evaluation ${id(9)} --resume ${receiptPath}.`;
        const output = jsonObjectSchema.parse(parseJson(result.stdout));
        const detail = jsonObjectSchema.parse(jsonObjectSchema.parse(output['error'])['details']);
        const apiDetail = jsonObjectSchema.parse(detail['api_error']);
        const correlation = apiErrorResponseSchema.shape.error.shape.request_id.parse(
          apiDetail['request_id'],
        );
        expect(output).toStrictEqual({
          schema_version: '2.0.0',
          ok: false,
          error: {
            code: uncertain ? 'SUBMISSION_UNCERTAIN' : 'EXECUTION_REJECTED',
            message: uncertain
              ? 'The API may have accepted the execution. Do not create a replacement request.'
              : apiMessage,
            retryable: status !== 404,
            hint: uncertain ? resume : status === 429 ? apiHint + ' ' + resume : apiHint,
            details: {
              request_id: request.request_id,
              receipt_path: receiptPath,
              outcome_uncertain: uncertain,
              status,
              api_error: {
                code: apiCode,
                message: apiMessage,
                hint: apiHint,
                status,
                request_id: correlation,
              },
            },
          },
        });
        expect(await readFile(receiptPath, 'utf8')).toBe(receipt);
        expect(verifications).toBe(2);
        expect(
          (await admin.execute(sql`SELECT count(*)::int AS count FROM malm.executions`)).rows,
        ).toStrictEqual([{ count: 0 }]);
      } finally {
        await servers.publicApi.close();
        await servers.privateApi.close();
        await servers.telemetry.shutdown();
        store.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
