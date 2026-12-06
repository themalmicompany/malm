import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  ApiError,
  apiErrorResponseSchema,
  canonicalJson,
  sha256,
  toJsonValue,
} from '@malm/contracts';
import {
  evaluationResultsArtifactSchema,
  hostedEvalConfigSchema,
  publicPublicationSchema,
  publicationBundleSchema,
  publicationListSchema,
  publicationResourceSchema,
  publicationStateSchema,
  publishDefinitionSchema,
  publishReportSchema,
  runRecordSchema,
  workerCheckpointSchema,
} from '@malm/eval-contracts';
import { openDatabase, type Database } from '../../../apps/api/src/database/connection.ts';
import { createObjectStore } from '../../../packages/object-storage/src/objects.ts';
import { migrate } from '../../../apps/api/src/database/migrate.ts';
import { checkRuntimeRole, inOrganization } from '../../../apps/api/src/database/client.ts';
import { buildServers } from '../../../apps/api/src/server.ts';
import { createPublicationReconciler } from '../../../apps/api/src/evals/publication/reconcile.ts';
import { publicationSecretResolver } from '../../../apps/api/src/evals/publication/runtime/secrets.ts';
import { connectionCipher } from '../../../apps/api/src/connections/encryption.ts';
import {
  candidate as fixtureCandidate,
  config as fixtureConfig,
} from '../../../apps/evals/src/execution/rerun.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../../apps/api/src/auth/built-in/unused.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';

/** Publication HTTP bodies, narrowed to the exact fields these routes return. */
const promotionResponseSchema = publicationStateSchema
  .pick({ request_id: true, phase: true })
  .strict();

let databaseUrl = '';
let suiteDatabase: SuiteDatabase | undefined;
const privateBucket = 'private-bucket';
const publicationBucket = 'malm-publication';
const keyId = 'fixture-key';
const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const traceparent = /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/u;
const durable = 'durable-company-credential-fixture';
const trialId = 'scenario-0-coding-agent-0-repeat-1';

/** Fastify's inject body is untyped; parse it through the owning contract. */
const parseBody = <T>(schema: z.ZodType<T>, response: { json: () => unknown }): T =>
  schema.parse(response.json());

/**
 * HTTP-backed fake S3 keyed by `bucket/key`. It accepts PUT/GET so the real
 * object-store client exercises staging, seal and verified reads.
 */
const startFakeS3 = async () => {
  const objects = new Map<string, Buffer>();
  const puts: { bucket: string; key: string; ifNoneMatch: string | undefined }[] = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const [, bucket = '', ...rest] = path.split('/');
    const key = `${bucket}/${decodeURIComponent(rest.join('/'))}`;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'PUT') {
        puts.push({ bucket, key, ifNoneMatch: request.headers['if-none-match'] });
        if (request.headers['if-none-match'] === '*' && objects.has(key)) {
          response.writeHead(412, { 'content-type': 'application/xml' });
          response.end('<Error><Code>PreconditionFailed</Code><Message>exists</Message></Error>');
          return;
        }
        objects.set(key, Buffer.concat(chunks));
        response.writeHead(200);
        response.end();
        return;
      }
      if (request.method === 'GET') {
        const stored = objects.get(key);
        if (!stored) {
          response.writeHead(404, { 'content-type': 'application/xml' });
          response.end('<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>');
          return;
        }
        response.writeHead(200, { 'content-length': String(stored.byteLength) });
        response.end(stored);
        return;
      }
      response.writeHead(405);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Fake S3 did not bind a TCP port.');
  }
  const store = createObjectStore({
    endpoint: `http://127.0.0.1:${String(address.port)}`,
    region: 'test',
    accessKeyId: 'test',
    secretAccessKey: 'test',
  });
  return {
    store,
    puts,
    seed: (bucket: string, key: string, bytes: Buffer) => objects.set(`${bucket}/${key}`, bytes),
    close: async () => {
      store.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        }),
      );
    },
  };
};

const resultsArtifact = (evaluationId: string, executionId: string) =>
  evaluationResultsArtifactSchema.parse({
    schema_version: '0.4.0',
    generated_at: '2026-11-26T00:00:00.000Z',
    evaluation_id: evaluationId,
    execution: {
      execution_id: executionId,
      company: fixtureConfig.company,
      status: 'completed',
      created_at: '2026-11-26T00:00:00.000Z',
      finished_at: '2026-11-26T00:01:00.000Z',
      failure: null,
      finalization_errors: [],
      grading_errors: [],
      interface: 'mcp',
      candidate: { kind: 'mcp-http', name: 'inventory' },
      summary: {
        passed: 1,
        failed: 0,
        ungradable: 0,
        errors: 0,
        not_graded: 0,
        total: 1,
        graded: 1,
        pass_rate: 100,
        coverage: 100,
      },
      coding_agents: [],
      scenarios: [{ id: 'scenario-0', task: 'List items.' }],
      trials: [
        {
          trial_id: trialId,
          attempt: 1,
          scenario_id: 'scenario-0',
          repetition: 1,
          execution_status: 'completed',
          coding_agent: 'codex',
          model: 'model-a',
          auth_method: 'api-key',
          result: 'passed',
          grade_status: 'available',
          trace: { status: 'unavailable' },
          findings: [],
          reviews: [],
          limitations: [],
          feedback: null,
        },
      ],
    },
    report: 'report.html',
  });

/**
 * Close what a partially failed `beforeAll` actually built, so its real error
 * is the one reported instead of a teardown `TypeError`.
 */
const closeServers = async (value: Awaited<ReturnType<typeof buildServers>> | undefined) => {
  if (!value) {
    return;
  }
  await Promise.all([value.publicApi.close(), value.privateApi.close()]);
  await value.telemetry.shutdown();
};

describe.skipIf(!dbUrl)('publication flow over real PostgreSQL and object storage', () => {
  let admin: Database;
  let api: Database;
  let operator: Database;
  const connections: Database[] = [];
  let fake: Awaited<ReturnType<typeof startFakeS3>> | undefined;
  let servers: Awaited<ReturnType<typeof buildServers>>;
  let admitOnly: Awaited<ReturnType<typeof buildServers>>;
  let connected: Awaited<ReturnType<typeof buildServers>>;
  let cipher: ReturnType<typeof connectionCipher>;
  let orgA: string;
  let orgB: string;
  const secretsByEvaluation = new Map<string, string[]>();
  const resolveSecrets = (_orgId: string, evaluation: string) =>
    Promise.resolve(secretsByEvaluation.get(evaluation) ?? []);
  const s3 = () => {
    expect.assert(fake);
    return fake;
  };

  const publicationsPath = (orgId: string) => `/v1/orgs/${orgId}/publications`;
  const withdrawPublication = async (orgId: string, token: string, slug: string) => {
    const id = await publicationId(orgId, token, slug);
    return servers.publicApi.inject({
      method: 'DELETE',
      url: `${publicationsPath(orgId)}/${id}`,
      headers: { authorization: `Bearer ${token}` },
    });
  };
  const stateOf = (response: Parameters<typeof parseBody>[1], slug: string) => {
    const page = parseBody(publicationListSchema, response);
    const found = page.items.find((item) => item.slug === slug);
    if (!found) {
      throw new Error(`Publication ${slug} not found.`);
    }
    return { public_slug: found.slug, publication: found.state };
  };
  const publicationId = async (orgId: string, token: string, slug: string) => {
    const response = await servers.publicApi.inject({
      method: 'GET',
      url: `${publicationsPath(orgId)}?limit=100`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    const page = parseBody(publicationListSchema, response);
    const found = page.items.find((item) => item.slug === slug);
    if (!found) {
      throw new Error(`Publication ${slug} not found.`);
    }
    return found.id;
  };

  beforeAll(async () => {
    suiteDatabase = await createSuiteDatabase('publication');
    databaseUrl = suiteDatabase.url;
    admin = openDatabase(databaseUrl);
    connections.push(admin);
    await admin.execute(
      sql`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
    );
    await migrate(databaseUrl);
    await migrate(databaseUrl);
    const connect = async (role: string) => {
      await admin.execute(
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'publication-local-fixture'`,
      );
      const target = new URL(databaseUrl);
      target.username = role;
      target.password = 'publication-local-fixture';
      const pool = openDatabase(target.toString());
      connections.push(pool);
      return pool;
    };
    api = await connect('malm_api');
    operator = await connect('malm_operator');
    await checkRuntimeRole(api);
    // A repeated local run must not leave admitted rows for the reconciler to pick up.
    await admin.execute(
      sql`DELETE FROM malm.publications WHERE state->>'phase' IN ('pending','purge_pending')`,
    );
    orgA = randomUUID();
    orgB = randomUUID();
    await enrollOrganization(admin, orgA, 'Publication A');
    await enrollOrganization(admin, orgB, 'Publication B');
    fake = await startFakeS3();
    const verify = (secret: string) => {
      if (secret === 'malm_test-a') {
        return Promise.resolve({ actor: { kind: 'api-key' as const, id: keyId }, org_id: orgA });
      }
      if (secret === 'malm_test-b') {
        return Promise.resolve({ actor: { kind: 'api-key' as const, id: keyId }, org_id: orgB });
      }
      return Promise.reject(new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid test credential.'));
    };
    servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      verifyBuiltInApiKey: verify,
      storage: { store: s3().store, bucket: privateBucket },
      publication: {
        bucket: publicationBucket,
        resolveSecrets,
      },
    });
    admitOnly = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      verifyBuiltInApiKey: verify,
      storage: { store: s3().store, bucket: privateBucket },
      publication: { bucket: publicationBucket },
    });
    cipher = connectionCipher({ active: 'fixture-key', keys: { 'fixture-key': 'f'.repeat(64) } });
    connected = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      verifyBuiltInApiKey: verify,
      storage: { store: s3().store, bucket: privateBucket },
      publication: {
        bucket: publicationBucket,
        resolveSecrets: publicationSecretResolver(api, s3().store, privateBucket, cipher),
      },
    });
  }, 60000);

  afterAll(async () => {
    // Settle every close so one failure cannot leave the later resources open.
    const settled = await Promise.allSettled([
      closeServers(servers),
      closeServers(admitOnly),
      closeServers(connected),
    ]);
    settled.push(...(await Promise.allSettled([fake?.close()])));
    settled.push(...(await Promise.allSettled(connections.map((pool) => pool.$client.end()))));
    settled.push(...(await Promise.allSettled([suiteDatabase?.drop()])));
    expect(settled.filter((result) => result.status === 'rejected')).toStrictEqual([]);
  });

  const tenantConfig = (evaluationId: string) =>
    hostedEvalConfigSchema.parse({ ...fixtureConfig, evaluation_id: evaluationId });

  const seedEvaluation = async () => {
    const evaluationId = randomUUID();
    const evaluationConfig = tenantConfig(evaluationId);
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,revision,created_by_kind,created_by_id) VALUES(${evaluationId},${orgA},${toJsonValue(evaluationConfig)}::jsonb,1,'api-key',${keyId})`,
    );
    return { evaluationId, evaluationConfig };
  };

  /** The public projection a published report must serve: exactly its approved files. */
  const expectedPublic = (report: Awaited<ReturnType<typeof seedReportExecution>>) => ({
    kind: 'report' as const,
    slug: report.slug,
    revision: report.approval.approved_content_sha256,
    projection: report.projection,
    files: report.approval.files.map(({ name, bytes, sha256: digest }) => ({
      name,
      bytes,
      sha256: digest,
    })),
  });
  const seedReportExecution = async (
    evaluationId: string,
    evaluationConfig: ReturnType<typeof tenantConfig>,
    options: {
      unsafeReport?: boolean;
      connection?: { id: string; name: string; revision: number; value: string };
    } = {},
  ) => {
    const executionId = randomUUID();
    const executionRequestId = randomUUID();
    const workerId = randomUUID();
    const slug = `report-${evaluationId.slice(0, 8)}`;
    const prefix = `orgs/${orgA}/evaluations/${evaluationId}/executions/${executionId}`;
    const frozenConfig = options.connection
      ? hostedEvalConfigSchema.parse({
          ...evaluationConfig,
          env: {
            ...evaluationConfig.env,
            FROZEN_CONNECTION: {
              kind: 'connection',
              name: options.connection.name,
              field: 'value',
              id: options.connection.id,
              revision: options.connection.revision,
            },
          },
        })
      : evaluationConfig;
    const record = runRecordSchema.parse({
      execution_id: executionId,
      evaluation_id: evaluationId,
      status: 'completed',
      created_at: '2026-11-26T00:00:00.000Z',
      config: frozenConfig,
      grading_policy: 'independent-v1',
      candidate: fixtureCandidate,
      harbor_directory: '/retained/evidence',
      redaction_sha256: options.connection ? [sha256(Buffer.from(options.connection.value))] : [],
    });
    const recordBytes = Buffer.from(canonicalJson(toJsonValue(record)).bytes);
    const recordSha = sha256(recordBytes);
    const results = resultsArtifact(evaluationId, executionId);
    const resultsBytes = Buffer.from(JSON.stringify(results));
    const resultsSha = sha256(resultsBytes);
    const reportBytes = Buffer.from(
      options.unsafeReport
        ? `<!doctype html><title>Inventory results</title><p>${durable}</p>`
        : '<!doctype html><title>Inventory results</title><p>All checks passed.</p>',
    );
    const reportSha = sha256(reportBytes);
    const resultsPath = 'results/revisions/r1/results.json';
    const reportPath = 'results/revisions/r1/report.html';
    const trialRecord = `trials/${trialId}/attempts/1/trial.json`;
    const emptySha = sha256(Buffer.from('{}'));
    const manifest = workerCheckpointSchema.parse({
      execution_id: executionId,
      request_id: executionRequestId,
      owner_epoch: 1,
      worker_id: workerId,
      schema_version: 1,
      org_id: orgA,
      evaluation_id: evaluationId,
      action_revision: 1,
      sequence: 1,
      status: 'completed',
      config_sha256: canonicalJson(toJsonValue(frozenConfig)).hash,
      input_sha256: 'b'.repeat(64),
      preparation_sha256: 'c'.repeat(64),
      release_hash: 'd'.repeat(64),
      redaction_checked: true,
      attempts: [
        {
          trial_id: trialId,
          attempt: 1,
          status: 'completed',
          record: trialRecord,
          grade: null,
        },
      ],
      files: [
        { path: 'execution.json', bytes: recordBytes.length, sha256: recordSha },
        { path: trialRecord, bytes: 2, sha256: emptySha },
        { path: resultsPath, bytes: resultsBytes.length, sha256: resultsSha },
        { path: reportPath, bytes: reportBytes.length, sha256: reportSha },
      ],
    });
    const manifestBytes = canonicalJson(toJsonValue(manifest)).bytes;
    const manifestSha = sha256(manifestBytes);
    const manifestRef = {
      key: `${prefix}/checkpoints/${manifestSha}/manifest.json`,
      bytes: manifestBytes.length,
      sha256: manifestSha,
    };
    const resultHead = {
      protocol: 'controller_execution_results_v1',
      org_id: orgA,
      evaluation_id: evaluationId,
      execution_id: executionId,
      request_id: executionRequestId,
      controller_id: workerId,
      action_revision: 1,
      status: 'completed',
      manifest_sha256: manifestSha,
      checkpoint: manifestRef,
    };
    await admin.execute(
      sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,created_by_kind,created_by_id)
        VALUES(${executionId},${orgA},${evaluationId},${toJsonValue(frozenConfig)}::jsonb,
          ${toJsonValue({ key: `fixture/${executionId}/input`, sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,
          '{"manifest":null,"trials":[]}'::jsonb,'completed',${executionRequestId},'api-key',${keyId})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
        VALUES(${executionRequestId},${executionId},${orgA},'submit','{}'::jsonb,'{}'::jsonb,${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_states(execution_id,org_id,result_head)
        VALUES(${executionId},${orgA},${toJsonValue(resultHead)}::jsonb)`,
    );
    s3().seed(privateBucket, manifestRef.key, Buffer.from(manifestBytes));
    s3().seed(privateBucket, `${prefix}/objects/${recordSha}`, recordBytes);
    s3().seed(privateBucket, `${prefix}/objects/${resultsSha}`, resultsBytes);
    s3().seed(privateBucket, `${prefix}/objects/${reportSha}`, reportBytes);
    const projection = {
      title: 'Inventory evaluation',
      summary: 'A reviewed evaluation report.',
      results,
    };
    const files = [
      { name: 'results.json', path: resultsPath, bytes: resultsBytes.length, sha256: resultsSha },
      { name: 'report.html', path: reportPath, bytes: reportBytes.length, sha256: reportSha },
    ];
    const requestId = randomUUID();
    const approval = publishReportSchema.parse({
      request_id: requestId,
      expected_publication_request_id: null,
      public_slug: slug,
      source_sha256: manifestSha,
      approved_content_sha256: canonicalJson(toJsonValue({ projection, files })).hash,
      is_reviewed: true,
      projection,
      files,
    });
    const bundle = publicationBundleSchema.parse({
      kind: 'report',
      slug,
      revision: approval.approved_content_sha256,
      projection: approval.projection,
      files: approval.files,
    });
    const publicationManifestBytes = Buffer.from(JSON.stringify(toJsonValue(bundle)));
    const expectedApproved = {
      key: `publications/report/${slug}/${approval.approved_content_sha256}/manifest.json`,
      bytes: publicationManifestBytes.length,
      sha256: sha256(publicationManifestBytes),
    };
    return {
      evaluationId,
      executionId,
      approval,
      projection,
      manifestRef,
      expectedApproved,
      slug,
      reportBytes,
    };
  };

  const definitionApproval = (
    evaluationId: string,
    evaluationConfig: ReturnType<typeof tenantConfig>,
  ) => {
    const slug = `definition-${evaluationId.slice(0, 8)}`;
    const projection = {
      schema_version: 1 as const,
      title: 'Inventory definition',
      summary: 'A reviewed definition.',
      scenarios: [{ name: 'List items', description: 'The agent lists every item.' }],
    };
    const approval = publishDefinitionSchema.parse({
      request_id: randomUUID(),
      expected_publication_request_id: null,
      public_slug: slug,
      source_sha256: canonicalJson(toJsonValue(evaluationConfig)).hash,
      approved_content_sha256: canonicalJson(toJsonValue({ projection, files: [] })).hash,
      is_reviewed: true,
      revision: 1,
      projection,
    });
    const bundle = publicationBundleSchema.parse({
      kind: 'definition',
      slug,
      revision: approval.approved_content_sha256,
      projection: approval.projection,
      files: [],
    });
    const bytes = Buffer.from(JSON.stringify(toJsonValue(bundle)));
    const expectedApproved = {
      key: `publications/definition/${slug}/${approval.approved_content_sha256}/manifest.json`,
      bytes: bytes.length,
      sha256: sha256(bytes),
    };
    return { approval, projection, slug, expectedApproved };
  };

  const reportUrl = (orgId: string, suffix: string) =>
    suffix === 'publication' ? `${publicationsPath(orgId)}?limit=100` : publicationsPath(orgId);
  const definitionUrl = (orgId: string) => publicationsPath(orgId);

  test('publishes a report and a definition for org A and serves both publicly', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const definition = definitionApproval(evaluationId, evaluationConfig);

    const reportResponse = await servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(reportResponse.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, reportResponse)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'published',
    });

    const definitionResponse = await servers.publicApi.inject({
      method: 'POST',
      url: definitionUrl(orgA),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'evaluation', subject_id: evaluationId, ...definition.approval },
    });
    expect(definitionResponse.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, definitionResponse)).toStrictEqual({
      request_id: definition.approval.request_id,
      phase: 'published',
    });

    const publicReport = await servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicReport)).toStrictEqual(expectedPublic(report));

    // The copied report is the exact reviewed byte sequence, not a re-render.
    const publicReportFile = await servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}/files/report.html`,
    });
    expect(publicReportFile.statusCode).toBe(200);
    expect(publicReportFile.rawPayload).toStrictEqual(report.reportBytes);

    const publicDefinition = await servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${definition.slug}`,
    });
    expect(publicDefinition.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicDefinition)).toStrictEqual({
      kind: 'definition' as const,
      slug: definition.slug,
      revision: definition.approval.approved_content_sha256,
      projection: definition.projection,
      files: [],
    });

    const reportState = await servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(reportState.statusCode).toBe(200);
    const reportBody = stateOf(reportState, report.slug);
    expect(reportBody).toStrictEqual({
      public_slug: report.slug,
      publication: {
        request_id: report.approval.request_id,
        phase: 'published',
        approval: report.approval,
        approved: report.expectedApproved,
        source: report.manifestRef,
        traceparent: reportBody.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: reportBody.publication.requested_at,
        published_at: reportBody.publication.published_at,
      },
    });
    expect(reportBody.publication.requested_at).toMatch(iso);
    expect(reportBody.publication.published_at).toMatch(iso);
    expect(reportBody.publication.traceparent).toMatch(traceparent);

    const definitionState = await servers.publicApi.inject({
      method: 'GET',
      url: definitionUrl(orgA),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(definitionState.statusCode).toBe(200);
    const definitionBody = stateOf(definitionState, definition.slug);
    expect(definitionBody).toStrictEqual({
      public_slug: definition.slug,
      publication: {
        request_id: definition.approval.request_id,
        phase: 'published',
        approval: definition.approval,
        approved: definition.expectedApproved,
        source: null,
        traceparent: definitionBody.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: definitionBody.publication.requested_at,
        published_at: definitionBody.publication.published_at,
      },
    });
    expect(definitionBody.publication.requested_at).toMatch(iso);
    expect(definitionBody.publication.published_at).toMatch(iso);
    expect(definitionBody.publication.traceparent).toMatch(traceparent);
  });

  test('org A reads publications by id before and after withdrawal', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const definition = definitionApproval(evaluationId, evaluationConfig);
    const publications = [
      {
        kind: 'execution',
        subject: report.executionId,
        slug: report.slug,
        url: reportUrl(orgA, 'publish'),
        approval: report.approval,
        approved: report.expectedApproved,
        source: report.manifestRef,
      },
      {
        kind: 'evaluation',
        subject: evaluationId,
        slug: definition.slug,
        url: definitionUrl(orgA),
        approval: definition.approval,
        approved: definition.expectedApproved,
        source: null,
      },
    ] as const;

    for (const publication of publications) {
      // Publishing is covered by the report-and-definition test; this only seeds a row.
      const created = await servers.publicApi.inject({
        method: 'POST',
        url: publication.url,
        headers: { authorization: 'Bearer malm_test-a' },
        payload: {
          subject_kind: publication.kind,
          subject_id: publication.subject,
          ...publication.approval,
        },
      });
      expect(created.statusCode).toBe(200);

      const publicationIdForOrg = await publicationId(orgA, 'malm_test-a', publication.slug);
      const read = await servers.publicApi.inject({
        method: 'GET',
        url: `${publicationsPath(orgA)}/${publicationIdForOrg}`,
        headers: { authorization: 'Bearer malm_test-a' },
      });
      expect(read.statusCode).toBe(200);
      const before = parseBody(publicationResourceSchema, read);
      expect(before).toStrictEqual({
        id: publicationIdForOrg,
        org_id: orgA,
        subject_kind: publication.kind,
        subject_id: publication.subject,
        visibility: 'public',
        slug: publication.slug,
        state: {
          request_id: publication.approval.request_id,
          phase: 'published',
          traceparent: before.state.traceparent,
          approval: publication.approval,
          approved: publication.approved,
          source: publication.source,
          published_by: { kind: 'api-key', id: keyId },
          requested_at: before.state.requested_at,
          published_at: before.state.published_at,
        },
        published_by: { kind: 'api-key', id: keyId },
        published_at: before.published_at,
        withdrawn_at: null,
      });
      expect(before.state.traceparent).toMatch(traceparent);
      expect(before.state.requested_at).toMatch(iso);

      const withdrawn = await withdrawPublication(orgA, 'malm_test-a', publication.slug);
      expect(withdrawn.statusCode).toBe(200);
      const withdrawal = parseBody(promotionResponseSchema, withdrawn);

      const readAfterWithdrawal = await servers.publicApi.inject({
        method: 'GET',
        url: `${publicationsPath(orgA)}/${publicationIdForOrg}`,
        headers: { authorization: 'Bearer malm_test-a' },
      });
      expect(readAfterWithdrawal.statusCode).toBe(200);
      const after = parseBody(publicationResourceSchema, readAfterWithdrawal);
      expect(after).toStrictEqual({
        id: publicationIdForOrg,
        org_id: orgA,
        subject_kind: publication.kind,
        subject_id: publication.subject,
        visibility: 'private',
        slug: publication.slug,
        state: {
          request_id: withdrawal.request_id,
          phase: 'withdrawn',
          traceparent: after.state.traceparent,
          approval: null,
          approved: before.state.approved,
          source: null,
          published_by: { kind: 'api-key', id: keyId },
          requested_at: after.state.requested_at,
          published_at: before.state.published_at,
        },
        published_by: { kind: 'api-key', id: keyId },
        published_at: before.published_at,
        withdrawn_at: after.withdrawn_at,
      });
      expect(after.state.traceparent).toMatch(traceparent);
      expect(after.state.requested_at).toMatch(iso);
      expect(after.withdrawn_at).toMatch(iso);
    }
  });

  test('denies org B reading and withdrawing a publication owned by org A', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const published = await servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(published.statusCode).toBe(200);

    const readDenied = await servers.publicApi.inject({
      method: 'GET',
      url: publicationsPath(orgA),
      headers: { authorization: 'Bearer malm_test-b' },
    });
    expect(readDenied.statusCode).toBe(404);
    const readBody = parseBody(apiErrorResponseSchema, readDenied);
    expect(readBody).toStrictEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Resource not found.',
        retryable: false,
        request_id: readBody.error.request_id,
        hint: 'Check the resource ID within the selected organization.',
      },
    });

    // Org B's token cannot address org A's path even when it names org A's IDs.
    const pathMismatch = await servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-b' },
    });
    expect(pathMismatch.statusCode).toBe(404);
    const pathBody = parseBody(apiErrorResponseSchema, pathMismatch);
    expect(pathBody).toStrictEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Resource not found.',
        retryable: false,
        request_id: pathBody.error.request_id,
        hint: 'Check the resource ID within the selected organization.',
      },
    });

    // Org A's real publication id is not addressable under org B's path.
    const publicationIdA = await publicationId(orgA, 'malm_test-a', report.slug);
    const readByIdDenied = await servers.publicApi.inject({
      method: 'GET',
      url: `${publicationsPath(orgB)}/${publicationIdA}`,
      headers: { authorization: 'Bearer malm_test-b' },
    });
    expect(readByIdDenied.statusCode).toBe(404);
    expect(parseBody(apiErrorResponseSchema, readByIdDenied).error.code).toBe('NOT_FOUND');

    const withdrawDenied = await servers.publicApi.inject({
      method: 'DELETE',
      url: `${publicationsPath(orgB)}/${publicationIdA}`,
      headers: { authorization: 'Bearer malm_test-b' },
    });
    expect(withdrawDenied.statusCode).toBe(404);
    const withdrawBody = parseBody(apiErrorResponseSchema, withdrawDenied);
    expect(withdrawBody).toStrictEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Publication resource not found.',
        retryable: false,
        request_id: withdrawBody.error.request_id,
        hint: 'Check the resource ID within the selected organization.',
      },
    });

    // Row-level security, not only the service's explicit org filter, must hide the row.
    const orgBProbe = await inOrganization(
      api,
      { actor: { kind: 'api-key', id: keyId }, org_id: orgB },
      async (client) => ({
        selected: (
          await client.execute(sql`SELECT id FROM malm.executions WHERE id = ${report.executionId}`)
        ).rows.length,
        updated: (
          await client.execute(
            sql`UPDATE malm.executions SET status = 'failed' WHERE id = ${report.executionId} RETURNING id`,
          )
        ).rows.length,
      }),
      true,
    );
    expect(orgBProbe).toStrictEqual({ selected: 0, updated: 0 });

    // Org A still owns a published, publicly readable report.
    const stillPublished = await servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(stillPublished.statusCode).toBe(200);
    const stillBody = stateOf(stillPublished, report.slug);
    expect(stillBody).toStrictEqual({
      public_slug: report.slug,
      publication: {
        request_id: report.approval.request_id,
        phase: 'published',
        approval: report.approval,
        approved: report.expectedApproved,
        source: report.manifestRef,
        traceparent: stillBody.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: stillBody.publication.requested_at,
        published_at: stillBody.publication.published_at,
      },
    });
    expect(stillBody.publication.traceparent).toMatch(traceparent);
    expect(stillBody.publication.requested_at).toMatch(iso);
    expect(stillBody.publication.published_at).toMatch(iso);

    const publicReport = await servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicReport)).toStrictEqual(expectedPublic(report));
  });

  test('withdraws a published report and then denies public re-reads', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const published = await servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(published.statusCode).toBe(200);
    const before = await servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    const publishedAt = stateOf(before, report.slug).publication.published_at;
    expect(publishedAt).not.toBeNull();

    const withdrawn = await withdrawPublication(orgA, 'malm_test-a', report.slug);
    expect(withdrawn.statusCode).toBe(200);
    const withdrawal = parseBody(promotionResponseSchema, withdrawn);
    // Withdrawal is its own request: a fresh v7 UUID, never the publish request's id.
    expect(withdrawal.request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(withdrawal.request_id).not.toBe(report.approval.request_id);
    expect(withdrawal).toStrictEqual({ request_id: withdrawal.request_id, phase: 'withdrawn' });

    const publicReport = await servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(404);
    const publicBody = parseBody(apiErrorResponseSchema, publicReport);
    expect(publicBody).toStrictEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Public report not found.',
        retryable: false,
        request_id: publicBody.error.request_id,
        hint: 'Check the resource ID within the selected organization.',
      },
    });

    const state = await servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(state.statusCode).toBe(200);
    const body = stateOf(state, report.slug);
    expect(body).toStrictEqual({
      public_slug: report.slug,
      publication: {
        // The stored state carries the id the withdrawal response returned.
        request_id: withdrawal.request_id,
        phase: 'withdrawn',
        approval: null,
        approved: report.expectedApproved,
        source: null,
        traceparent: body.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: body.publication.requested_at,
        published_at: publishedAt,
      },
    });
    expect(body.publication.requested_at).toMatch(iso);
    expect(body.publication.traceparent).toMatch(traceparent);
  });

  test('replays an admitted publication without rewriting objects', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const first = await servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(first.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, first)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'published',
    });
    const writes = s3().puts.map((put) => ({ ...put }));

    const replayed = await servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(replayed.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, replayed)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'published',
    });
    expect(s3().puts).toStrictEqual(writes);
  });

  test('resumes an interrupted promotion through the reconciler', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    // Without a secret resolver the route admits the publication and stops.
    const admitted = await admitOnly.publicApi.inject({
      method: 'POST',
      url: reportUrl(orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(admitted.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, admitted)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'pending',
    });

    const pendingResponse = await servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    const pendingState = stateOf(pendingResponse, report.slug);
    expect(pendingState).toStrictEqual({
      public_slug: report.slug,
      publication: {
        request_id: report.approval.request_id,
        phase: 'pending',
        approval: report.approval,
        approved: null,
        source: report.manifestRef,
        traceparent: pendingState.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: pendingState.publication.requested_at,
        published_at: null,
      },
    });
    expect(pendingState.publication.traceparent).toMatch(traceparent);
    expect(pendingState.publication.requested_at).toMatch(iso);

    // Replaying the admitted request must not admit it again.
    const pendingReplay = await admitOnly.publicApi.inject({
      method: 'POST',
      url: reportUrl(orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(pendingReplay.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, pendingReplay)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'pending',
    });
    const replayedState = await servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(stateOf(replayedState, report.slug)).toStrictEqual(pendingState);

    const reconcile = createPublicationReconciler(
      operator,
      api,
      s3().store,
      privateBucket,
      publicationBucket,
      {
        resolveSecrets,
        purge: () => Promise.resolve(),
      },
    );
    await expect(reconcile()).resolves.toStrictEqual({ completed: 1, pending: 0 });

    const publishedState = await servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(publishedState.statusCode).toBe(200);
    const publishedBody = stateOf(publishedState, report.slug);
    expect(publishedBody).toStrictEqual({
      public_slug: report.slug,
      publication: {
        request_id: report.approval.request_id,
        phase: 'published',
        approval: report.approval,
        approved: report.expectedApproved,
        source: report.manifestRef,
        traceparent: publishedBody.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: pendingState.publication.requested_at,
        published_at: publishedBody.publication.published_at,
      },
    });
    expect(publishedBody.publication.traceparent).toMatch(traceparent);
    expect(publishedBody.publication.published_at).toMatch(iso);

    const publicReport = await servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicReport)).toStrictEqual(expectedPublic(report));
  });

  test('blocks content that carries a durable secret', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig, {
      unsafeReport: true,
    });
    secretsByEvaluation.set(evaluationId, [durable]);
    try {
      const blocked = await servers.publicApi.inject({
        method: 'POST',
        url: reportUrl(orgA, 'publish'),
        headers: { authorization: 'Bearer malm_test-a' },
        payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
      });
      expect(blocked.statusCode).toBe(409);
      const body = parseBody(apiErrorResponseSchema, blocked);
      expect(body).toStrictEqual({
        error: {
          code: 'PUBLICATION_UNSAFE',
          message: 'Publication content must be reviewed and secret checked.',
          retryable: false,
          request_id: body.error.request_id,
          hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
        },
      });

      const publicReport = await servers.publicApi.inject({
        method: 'GET',
        url: `/v1/public/publications/${report.slug}`,
      });
      expect(publicReport.statusCode).toBe(404);
      const publicBody = parseBody(apiErrorResponseSchema, publicReport);
      expect(publicBody).toStrictEqual({
        error: {
          code: 'NOT_FOUND',
          message: 'Public report not found.',
          retryable: false,
          request_id: publicBody.error.request_id,
          hint: 'Check the resource ID within the selected organization.',
        },
      });

      // The block leaves the admitted request pending, still owned by org A.
      const pending = await servers.publicApi.inject({
        method: 'GET',
        url: reportUrl(orgA, 'publication'),
        headers: { authorization: 'Bearer malm_test-a' },
      });
      expect(pending.statusCode).toBe(200);
      const pendingBody = stateOf(pending, report.slug);
      expect(pendingBody).toStrictEqual({
        public_slug: report.slug,
        publication: {
          request_id: report.approval.request_id,
          phase: 'pending',
          approval: report.approval,
          approved: null,
          source: report.manifestRef,
          traceparent: pendingBody.publication.traceparent,
          published_by: { kind: 'api-key', id: keyId },
          requested_at: pendingBody.publication.requested_at,
          published_at: null,
        },
      });
      expect(pendingBody.publication.traceparent).toMatch(traceparent);
      expect(pendingBody.publication.requested_at).toMatch(iso);
    } finally {
      // Leave no admitted row for a later test or the reconciler to pick up.
      secretsByEvaluation.delete(evaluationId);
      await admin.execute(
        sql`DELETE FROM malm.publications WHERE org_id=${orgA} AND subject_kind='execution' AND subject_id=${report.executionId}`,
      );
    }
  });

  test('publishes an execution whose frozen connection supplies the redaction value', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const connectionId = randomUUID();
    const connectionName = `frozen-${connectionId.slice(0, 8)}`;
    const value = `connection-value-${randomUUID()}`;
    const sealed = cipher.encrypt(
      JSON.stringify({ values: { value }, history: [] }),
      orgA,
      connectionId,
      1,
    );
    // The publisher's operator role cannot read connection rows; the resolver
    // reads this one through the organization's API role.
    await admin.execute(sql`INSERT INTO malm.connections
      (id, org_id, name, kind, auth, destinations, encrypted_token, key_id)
      VALUES (${connectionId}, ${orgA}::uuid, ${connectionName}, 'static',
        '{"type":"static","fields":["value"]}'::jsonb, '["https://example.invalid"]'::jsonb,
        ${sealed.encrypted_token}, ${sealed.key_id})`);
    const report = await seedReportExecution(evaluationId, evaluationConfig, {
      connection: { id: connectionId, name: connectionName, revision: 1, value },
    });

    const published = await connected.publicApi.inject({
      method: 'POST',
      url: reportUrl(orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(published.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, published)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'published',
    });

    const publicReport = await connected.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicReport)).toStrictEqual(expectedPublic(report));
  });
});
