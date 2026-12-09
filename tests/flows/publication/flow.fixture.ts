import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { ApiError, canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  hostedEvalConfigSchema,
  publicationBundleSchema,
  publicationListSchema,
  publicationStateSchema,
  publishDefinitionSchema,
  publishReportSchema,
  runRecordSchema,
  workerCheckpointSchema,
} from '@malm/eval-contracts';
import { openDatabase, type Database } from '../../../apps/api/src/database/connection.ts';
import { migrate } from '../../../apps/api/src/database/migrate.ts';
import { checkRuntimeRole } from '../../../apps/api/src/database/client.ts';
import { buildServers } from '../../../apps/api/src/server.ts';
import { publicationSecretResolver } from '../../../apps/api/src/evals/publication/runtime/secrets.ts';
import { connectionCipher } from '../../../apps/api/src/connections/encryption.ts';
import {
  candidate as fixtureCandidate,
  config as fixtureConfig,
} from '../../../apps/evals/src/execution/rerun.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../../apps/api/src/auth/built-in/unused.fixture.ts';
import {
  createSuiteDatabase,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';
import { startFakeS3 } from './fake-s3.fixture.ts';
import { resultsArtifact, trialId } from './results.fixture.ts';

/** Publication HTTP bodies, narrowed to the exact fields these routes return. */
export const promotionResponseSchema = publicationStateSchema
  .pick({ request_id: true, phase: true })
  .strict();

export const privateBucket = 'private-bucket';
export const publicationBucket = 'malm-publication';
export const keyId = 'fixture-key';
export const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
export const traceparent = /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/u;
export const durable = 'durable-company-credential-fixture';

/** Fastify's inject body is untyped; parse it through the owning contract. */
export const parseBody = <T>(schema: z.ZodType<T>, response: { json: () => unknown }): T =>
  schema.parse(response.json());

type Servers = Awaited<ReturnType<typeof buildServers>>;

/**
 * Close what a partially failed `beforeAll` actually built, so its real error
 * is the one reported instead of a teardown `TypeError`.
 */
const closeServers = async (value: Servers | undefined) => {
  if (!value) {
    return;
  }
  await Promise.all([value.publicApi.close(), value.privateApi.close()]);
  await value.telemetry.shutdown();
};

/** Real PostgreSQL, fake S3 and three API servers shared by the publication flow suites. */
export const usePublicationFlow = () => {
  let databaseUrl = '';
  let suiteDatabase: SuiteDatabase | undefined;
  let admin: Database;
  let api: Database;
  let operator: Database;
  const connections: Database[] = [];
  let fake: Awaited<ReturnType<typeof startFakeS3>> | undefined;
  let servers: Servers;
  let admitOnly: Servers;
  let connected: Servers;
  let cipher: ReturnType<typeof connectionCipher>;
  let orgA: string;
  let orgB: string;
  const secretsByEvaluation = new Map<string, string[]>();
  const resolveSecrets = ({ evaluationId }: { evaluationId: string }) =>
    Promise.resolve(secretsByEvaluation.get(evaluationId) ?? []);
  const s3 = () => {
    expect.assert(fake);
    return fake;
  };

  const publicationsPath = (orgId: string) => `/v1/orgs/${orgId}/publications`;
  const stateOf = (response: Parameters<typeof parseBody>[1], slug: string) => {
    const page = parseBody(publicationListSchema, response);
    const found = page.items.find((item) => item.slug === slug);
    if (!found) {
      throw new Error(`Publication ${slug} not found.`);
    }
    return { public_slug: found.slug, publication: found.state };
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
        resolveSecrets: publicationSecretResolver({
          tenant: api,
          store: s3().store,
          bucket: privateBucket,
          connections: cipher,
        }),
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

  return {
    get admin() {
      return admin;
    },
    get api() {
      return api;
    },
    get operator() {
      return operator;
    },
    get servers(): Servers {
      return servers;
    },
    get admitOnly(): Servers {
      return admitOnly;
    },
    get connected(): Servers {
      return connected;
    },
    get cipher() {
      return cipher;
    },
    get orgA() {
      return orgA;
    },
    get orgB() {
      return orgB;
    },
    s3,
    secretsByEvaluation,
    resolveSecrets,
    publicationsPath,
    stateOf,
    seedEvaluation,
    expectedPublic,
    seedReportExecution,
    definitionApproval,
    reportUrl,
    definitionUrl,
  };
};
