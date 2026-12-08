import { afterAll, beforeAll, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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
} from '@malm/contracts';
import { hostedEvalConfigSchema } from '@malm/eval-contracts';
import type { executionSubmissionSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { Database } from '../../../apps/api/src/database/connection.ts';
import { buildServers } from '../../../apps/api/src/server.ts';
import { createObjectStore } from '@malm/object-storage';
import { config as baseConfig } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import { submissionReceiptSchema } from '../../../apps/cli/src/api-client/evals/submission/submission.schema.ts';
import { openDisposablePostgres, runCli } from '../../support/disposable-postgres.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../../apps/api/src/auth/built-in/unused.fixture.ts';

export const id = (number: number) => `70000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
export const org = id(1);
const other = id(2);
export const evaluation = id(3);
const plan = id(4);
const bucket = 'submission-inputs';
export const apiKey = 'malm_submission-key';
export const otherKey = 'malm_submission-other-key';
export const config = hostedEvalConfigSchema.parse({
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
export const reference = {
  key: 'inputs/manifest',
  sha256: createHash('sha256').update(manifestBytes).digest('hex'),
  bytes: manifestBytes.byteLength,
  revision: 1,
};

/** Serves one disposable PostgreSQL, the HTTP API and the CLI runner to the calling test file. */
export const useSubmissionServer = (options: { executionModels?: string[] } = {}) => {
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
      ...options,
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

  const required = <T>(value: T | undefined): T => {
    expect.assert(value !== undefined);
    return value;
  };
  return {
    get admin() {
      return required(admin);
    },
    get controller() {
      return required(controller);
    },
    get origin() {
      return required(origin);
    },
    get directory() {
      return required(directory);
    },
    cli,
    failureOf,
    receiptFor,
    writeReceipt,
    otherKey,
  };
};

export type SubmissionServer = ReturnType<typeof useSubmissionServer>;
