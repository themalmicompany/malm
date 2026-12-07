import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { v4 as randomUUID } from 'uuid';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { openDatabase, type Database } from '../../../apps/api/src/database/connection.ts';
import { migrate } from '../../../apps/api/src/database/migrate.ts';
import { inOrganization, checkRuntimeRole } from '../../../apps/api/src/database/client.ts';
import { toJsonValue, canonicalJson, sha256, ApiError } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  analysisSourceIdentity,
  analysisStatusSchema,
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
  controllerSavedReviewerSchema,
  kubernetesReviewerResources,
  modelRouteForAgent,
} from '@malm/eval-contracts';
import {
  admitAnalysis,
  analysisOverview,
  cancelAnalysis,
  newerAnalysisStatuses,
  previewAnalysis,
  previewReadyAnalysis,
  publicAnalysis,
  readAnalysis,
  readAnalysisByRequest,
  readAnalysisStatus,
} from '../../../apps/api/src/evals/analysis/admission.ts';
import { selectAnalysisInventory } from '../../../apps/api/src/evals/analysis/selection.ts';
import {
  selectReadyAnalysis,
  storedReadySource,
} from '../../../apps/api/src/evals/analysis/ready.ts';
import { executionRowProjection } from '../../../apps/api/src/evals/executions/records.ts';
import { readControllerExecutionResultRow } from '../../../apps/api/src/evals/results/controller-execution.ts';
import {
  finalizedReportExists,
  readySourceError,
} from '../../../apps/api/src/evals/analysis/submit.ts';
import {
  analysisControllerScope,
  analysisReaderUnsupportedMessage,
  analysisRestartInterimMessage,
  analysisOutputRecoveryMessage,
  analysisReviewerContext,
  claimAnalysis,
  freezeAnalysisInput,
  finishAnalysis,
  grantAnalysisTransfer,
  pendingAnalyses,
  refuseUnsupportedReadyAnalysis,
  reserveAnalysisPublication,
} from '../../../apps/api/src/evals/analysis/controller.ts';
import {
  pinAnalysisReviewer,
  requestAnalysisPlacement,
  recordAnalysisPod,
  launchAnalysisReviewer,
  stopAnalysisReviewer,
  releaseAnalysisReviewer,
} from '../../../apps/api/src/evals/analysis/reviewer.ts';
import { bindControllerModelGrant } from '../../../apps/api/src/evals/executions/controller/model-grant.ts';
import { createModelGateway } from '../../../apps/api/src/evals/model-gateway/gateway.ts';
import { analysisFixture, readySourceAround } from './analysis.fixture.ts';
import { stageAnalysisInputs } from '../../../apps/api/src/evals/analysis/controller/inputs.ts';
import { stageCapturedFiles } from '../../../apps/api/src/evals/executions/controller/capture/transfers.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';

vi.mock('../../../apps/api/src/evals/executions/controller/capture/transfers.ts', () => ({
  stageCapturedFiles: vi.fn<typeof stageCapturedFiles>(
    async (_store, _bucket, _transfer, target) => {
      // The production helper creates its own directory but requires the parent to exist.
      expect((await stat(dirname(target))).mode & 0o777).toBe(0o700);
    },
  ),
}));

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
const redisUrl = process.env['MALM_ANALYSIS_TEST_REDIS_URL'];
describe.skipIf(!dbUrl || !redisUrl)(
  'analysis with actual PostgreSQL roles, Redis and finite model HTTP',
  () => {
    let admin: Database,
      api: Database,
      controller: Database,
      model: Database,
      redis: Redis,
      directory: string;
    const connections: Database[] = [];
    let forwarded = 0;
    const provider = createServer((request, response) => {
      void (async () => {
        expect(request.headers.authorization).toBe('Bearer finite-fixture');
        await finished(request.resume());
        forwarded++;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"id":"finite-fixture","output":[]}');
      })().catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : new Error('Finite fixture failed.'));
      });
    });
    beforeAll(async () => {
      expect.assert(redisUrl);
      suiteDatabase = await createSuiteDatabase('analysis');
      url = suiteDatabase.url;
      directory = await mkdtemp(join(tmpdir(), 'malm-analysis-sql-'));
      admin = openDatabase(url);
      connections.push(admin);
      const initialized = (await admin.execute(sql`SELECT to_regnamespace('malm') AS schema`))
        .rows[0]?.['schema'];
      expect([null, 'malm']).toContain(initialized);
      await admin.execute(
        sql`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
      );
      await migrate(url);
      await migrate(url);
      const connect = async (role: string) => {
        await admin.execute(
          sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'analysis-local-fixture'`,
        );
        const target = new URL(url);
        target.username = role;
        target.password = 'analysis-local-fixture';
        const pool = openDatabase(target.toString());
        connections.push(pool);
        return pool;
      };
      api = await connect('malm_api');
      controller = await connect('malm_controller');
      model = await connect('malm_gateway');
      await checkRuntimeRole(api);
      redis = new Redis(redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 0,
        enableOfflineQueue: false,
        commandTimeout: 1000,
        connectTimeout: 1000,
      });
      await redis.connect();
      await redis.config('SET', 'appendonly', 'yes');
      await redis.config('SET', 'appendfsync', 'always');
      await redis.config('SET', 'maxmemory', '256mb');
      await redis.config('SET', 'maxmemory-policy', 'noeviction');
      await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    }, 60000);
    afterAll(async () => {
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
    const objectStore = (fixture: Awaited<ReturnType<typeof analysisFixture>>) =>
      ({
        readVerified: (reference) => {
          const body = reference.sha256 === fixture.page.hash ? fixture.page : fixture.native;
          expect(reference.sha256).toBe(body.hash);
          return Promise.resolve(Readable.from([body.bytes]));
        },
        writeStaging: vi.fn(),
        verify: vi.fn(),
        seal: vi.fn(),
        deleteStaging: vi.fn(),
        putJson: vi.fn(),
        readJson: vi.fn(),
        close: vi.fn(),
      }) satisfies ObjectStore;
    const executionResources = {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 3072,
      disk_mib: 4096,
      pids: 256,
      timeout_seconds: 120,
      model_calls: 16,
      model_tokens: 524288,
    };
    const seed = async (options: { ready?: boolean; actionRevision?: number } = {}) => {
      const fixture = await analysisFixture(join(directory, randomUUID()));
      const source = fixture.source,
        parent = source.manifest;
      const actionRevision = options.actionRevision ?? 1;
      await enrollOrganization(admin, fixture.org, 'Analysis fixture');
      await admin.execute(
        sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES(${fixture.evaluation},${fixture.org},${toJsonValue(source.config)}::jsonb,'api-key','fixture')`,
      );
      const work = {
        action: 'execute',
        action_revision: actionRevision,
        request_id: parent.request_id,
        request_hash: 'a'.repeat(64),
        state: 'finished',
        requested_by: { kind: 'api-key', id: 'fixture' },
        requested_at: new Date().toISOString(),
      };
      const controllerAction = options.ready
        ? controllerExecutionActionSchema.parse({
            protocol: 'controller_execution_action_v1',
            scope: {
              ...controllerActionClaimSchema.strip().parse(parent),
              action_revision: actionRevision,
            },
            phase: 'trials',
            state: 'finished',
            artifact_sha256: 'f'.repeat(64),
            resources: executionResources,
            lease_expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
          })
        : null;
      // A ready source reads its live selection; only an unmaterialized execution keeps
      // selected slots that never started visible as `no_attempt` rows.
      await admin.execute(sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,is_materialized,created_by_kind,created_by_id)
      VALUES(${fixture.execution},${fixture.org},${fixture.evaluation},${toJsonValue(source.config)}::jsonb,
        ${toJsonValue({ key: 'fixture/input', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,
        ${JSON.stringify({ manifest: null, trials: [fixture.input.trials[0]?.entry] })}::jsonb,
        ${options.ready ? 'preparing' : 'completed'},${parent.request_id},${!options.ready},'api-key','fixture')`);
      await admin.execute(sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES(${parent.request_id},${fixture.execution},${fixture.org},'submit',${toJsonValue(work)}::jsonb,
        ${toJsonValue(executionResources)}::jsonb,${'a'.repeat(64)})`);
      await admin.execute(sql`INSERT INTO malm.execution_states(execution_id,org_id,action,result_head)
      VALUES(${fixture.execution},${fixture.org},${controllerAction ? toJsonValue(controllerAction) : null}::jsonb,
        ${toJsonValue({ manifest_sha256: source.checkpoint.sha256 })}::jsonb)`);
      const tenant = <T>(work: Parameters<typeof inOrganization<T>>[2]) =>
        inOrganization(
          api,
          { actor: { kind: 'api-key', id: 'fixture' }, org_id: fixture.org },
          work,
          true,
        );
      const store = objectStore(fixture);
      const selection = await selectAnalysisInventory(
        store,
        'fixture',
        source,
        new AbortController().signal,
      );
      const preview = previewAnalysis(source, 0, selection.inventory);
      const request = {
        request_id: randomUUID(),
        baseline_sha256: preview.baseline_sha256,
        settings_sha256: preview.settings_sha256,
        reviewer_index: 0,
        replaces_existing: false,
      };
      return { ...fixture, tenant, request, store, selection, preview };
    };
    type Seeded = Awaited<ReturnType<typeof seed>>;
    const insertAttempt = async (
      fixture: Seeded,
      value: {
        trial_id: string;
        attempt: number;
        status?: string;
        capture?: 'none' | 'applied' | 'verified';
        redaction_checked?: boolean;
        released?: boolean;
        retention_state?: string;
        scenario_index?: number;
        agent_index?: number;
        repetition?: number;
        request_id?: string;
        checkpoint_sha256?: string;
        task_may_have_started?: boolean;
      },
    ) => {
      const sha =
        value.checkpoint_sha256 ??
        canonicalJson(toJsonValue({ trial_id: value.trial_id, attempt: value.attempt })).hash;
      const captureState = value.capture ?? 'applied';
      const capture =
        captureState === 'none'
          ? null
          : {
              protocol: 'trial_capture_state_v1',
              state: captureState,
              reserved_bytes: 0,
              reserved_operations: 0,
              manifest: {
                protocol: 'trial_capture_v1',
                schema_version: 1,
                trial_id: value.trial_id,
                attempt: value.attempt,
                redaction_checked: value.redaction_checked ?? true,
              },
              sha256: sha,
              completed: [],
              active: null,
              verified: { key: `fixture/${sha}`, bytes: 128, sha256: sha },
              stop_proof: null,
              release_receipt_pending: false,
            };
      const released = value.released ?? false;
      await admin.execute(sql`INSERT INTO malm.attempts(
        org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,
        status,may_have_started,controller_id,controller_epoch,lease_expires_at,
        retention_state,model_budget,checkpoint,capture,released_at)
        VALUES(${fixture.org},${fixture.execution},${value.trial_id},${value.attempt},
          ${value.request_id ?? fixture.source.manifest.request_id},${'a'.repeat(64)},
          ${value.scenario_index ?? 0},${value.agent_index ?? 0},${value.repetition ?? 1},
          ${value.status ?? 'completed'},${value.task_may_have_started ?? true},
          ${fixture.controller},1,clock_timestamp()+interval '5 minutes',
          ${value.retention_state ?? (released ? 'released' : 'captured')},
          ${toJsonValue({ calls: 0, tokens: 0 })}::jsonb,
          ${capture ? toJsonValue(capture.verified) : null}::jsonb,
          ${capture ? toJsonValue(capture) : null}::jsonb,
          CASE WHEN ${released}::boolean THEN clock_timestamp() ELSE NULL END)`);
      return sha;
    };
    const gradeFields = (
      fixture: Seeded,
      requestId: string,
      value: {
        trial_id: string;
        attempt: number;
        source_sha256: string;
        checkpoint_sha256: string;
        action_revision?: number;
      },
    ) => {
      const checkpoint = {
        key: `fixture/saved/${value.checkpoint_sha256}`,
        bytes: 128,
        sha256: value.checkpoint_sha256,
      };
      const actionRevision = value.action_revision ?? 1;
      const outcome = {
        protocol: 'controller_saved_trial_head_v1',
        grade_id: randomUUID(),
        org_id: fixture.org,
        execution_id: fixture.execution,
        request_id: requestId,
        trial_id: value.trial_id,
        attempt: String(value.attempt),
        action_revision: String(actionRevision),
        checkpoint,
        source_sha256: value.source_sha256,
        verdict: 'passed',
      };
      return { checkpoint, outcome, actionRevision };
    };
    /** Each saved grade is its own request; the saved-head read joins back to its action revision. */
    const insertGradeRequest = async (
      fixture: Seeded,
      requestId: string,
      actionRevision: number,
    ) => {
      const request = {
        action: 'grade',
        action_revision: actionRevision,
        request_id: requestId,
        request_sha256: 'a'.repeat(64),
        state: 'finished',
        requested_by: { kind: 'api-key', id: 'fixture' },
        requested_at: new Date().toISOString(),
      };
      await admin.execute(sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
        VALUES(${requestId},${fixture.execution},${fixture.org},'grade',${toJsonValue(request)}::jsonb,
          ${toJsonValue(executionResources)}::jsonb,${'a'.repeat(64)})`);
    };
    const insertGrade = async (
      fixture: Seeded,
      value: {
        trial_id: string;
        attempt: number;
        source_sha256: string;
        checkpoint_sha256: string;
        action_revision?: number;
      },
    ) => {
      const requestId = randomUUID();
      const { checkpoint, outcome, actionRevision } = gradeFields(fixture, requestId, value);
      await insertGradeRequest(fixture, requestId, actionRevision);
      await admin.execute(sql`INSERT INTO malm.trial_actions(
        org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,
        native_checkpoint,state,checkpoint,outcome,model_budget)
        VALUES(${fixture.org},${fixture.execution},${requestId},${value.trial_id},${value.attempt},'grade',
          ${randomUUID()},${toJsonValue({ sha256: value.source_sha256 })}::jsonb,'verified',
          ${toJsonValue(checkpoint)}::jsonb,${toJsonValue(outcome)}::jsonb,'{"calls":0,"tokens":0}'::jsonb)`);
      return requestId;
    };
    /**
     * A saved head that satisfies the strict saved-head contract. Ready submits freeze the exact
     * revision, so unlike the lenient preview fixtures these rows must parse strictly.
     */
    const insertReadyGrade = async (
      fixture: Seeded,
      value: {
        trial_id: string;
        attempt: number;
        source_sha256: string;
        checkpoint_sha256: string;
        action_revision?: number;
      },
    ) => {
      const requestId = randomUUID();
      const checkpoint = {
        key: `fixture/saved/${value.checkpoint_sha256}`,
        bytes: 128,
        sha256: value.checkpoint_sha256,
      };
      const actionRevision = value.action_revision ?? 1;
      const outcome = {
        protocol: 'controller_saved_trial_head_v1',
        grade_id: randomUUID(),
        org_id: fixture.org,
        evaluation_id: fixture.evaluation,
        execution_id: fixture.execution,
        request_id: requestId,
        controller_id: fixture.controller,
        trial_id: value.trial_id,
        attempt: value.attempt,
        action_revision: actionRevision,
        source_sha256: value.source_sha256,
        checkpoint,
        grade_sha256: 'a'.repeat(64),
        verdict: 'passed',
      };
      await insertGradeRequest(fixture, requestId, actionRevision);
      await admin.execute(sql`INSERT INTO malm.trial_actions(
        org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,
        native_checkpoint,state,checkpoint,outcome,model_budget)
        VALUES(${fixture.org},${fixture.execution},${requestId},${value.trial_id},${value.attempt},'grade',
          ${randomUUID()},${toJsonValue({ sha256: value.source_sha256 })}::jsonb,'verified',
          ${toJsonValue(checkpoint)}::jsonb,${toJsonValue(outcome)}::jsonb,'{"calls":0,"tokens":0}'::jsonb)`);
      return requestId;
    };
    const insertReady = async (fixture: Seeded, source = fixture.readySource) => {
      const id = randomUUID();
      await admin.execute(sql`INSERT INTO malm.analyses(
        id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,model_budget,
        settings_sha256,status,artifact_sha256)
        VALUES(${id},${fixture.org},${fixture.execution},${randomUUID()},${'b'.repeat(64)},
          ${toJsonValue(source)}::jsonb,0,${toJsonValue(source.config.agents[0])}::jsonb,false,${toJsonValue({ calls: 16, tokens: 524288 })}::jsonb,
          ${fixture.input.settings_sha256},'queued',${'f'.repeat(64)})`);
      return fixture.tenant((client) => readAnalysis(client, fixture.org, id));
    };
    test('pending analyses give waiting recoveries and queued work a turn', async ({
      onTestFinished,
    }) => {
      const fixture = await seed();
      onTestFinished(async () => {
        await admin.execute(sql`DELETE FROM malm.analyses WHERE org_id=${fixture.org}`);
      });
      const insertAnalysis = async (value: {
        message?: string;
        createdAt: Date;
        updatedAt: Date;
      }) => {
        const id = randomUUID();
        await admin.execute(sql`INSERT INTO malm.analyses(
          id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,model_budget,
          settings_sha256,status,artifact_sha256,controller_id,message,created_at,updated_at)
          VALUES(${id},${fixture.org},${fixture.execution},${randomUUID()},${'b'.repeat(64)},
            ${toJsonValue(fixture.readySource)}::jsonb,0,${toJsonValue(fixture.readySource.config.agents[0])}::jsonb,false,
            ${toJsonValue({ calls: 16, tokens: 524288 })}::jsonb,${fixture.input.settings_sha256},
            ${value.message ? 'recovery_required' : 'queued'},${'f'.repeat(64)},
            ${value.message ? fixture.controller : null},${value.message ?? null},
            ${value.createdAt},${value.updatedAt})`);
        return id;
      };
      // Recently attempted recoveries would fill a creation-ordered page and block new work.
      for (let index = 0; index < 8; index++) {
        await insertAnalysis({
          message: analysisOutputRecoveryMessage,
          createdAt: new Date('1997-01-01T00:00:00Z'),
          updatedAt: new Date('2000-01-01T00:00:00Z'),
        });
      }
      await insertAnalysis({
        message: 'Retain the original reviewer; no model replay is authorized.',
        createdAt: new Date('1996-01-01T00:00:00Z'),
        updatedAt: new Date('1996-01-01T00:00:00Z'),
      });
      const ordinary = await insertAnalysis({
        message: analysisOutputRecoveryMessage,
        createdAt: new Date('1997-03-01T00:00:00Z'),
        updatedAt: new Date('1998-01-01T00:00:00Z'),
      });
      const interim = await insertAnalysis({
        message: analysisRestartInterimMessage,
        createdAt: new Date('1997-02-01T00:00:00Z'),
        updatedAt: new Date('1998-02-01T00:00:00Z'),
      });
      // A full page of arrivals must still leave room for both long-waiting recoveries.
      const queued = [];
      for (let index = 0; index < 8; index++) {
        queued.push(
          await insertAnalysis({
            createdAt: new Date(Date.UTC(1999, 0, 1, 0, 0, index)),
            updatedAt: new Date('2001-01-01T00:00:00Z'),
          }),
        );
      }
      const pending = await pendingAnalyses(controller, fixture.controller);
      expect(pending.map((row) => row.id)).toStrictEqual([
        ordinary,
        interim,
        ...queued.slice(0, 6),
      ]);
    });
    const readyOf = (fixture: Seeded) =>
      fixture.tenant((client) =>
        selectReadyAnalysis(client, fixture.org, fixture.evaluation, fixture.execution),
      );
    const readyPrepared = async (fixture: Seeded) => {
      const ready = await readyOf(fixture);
      const preview = previewReadyAnalysis(ready.config, 0, ready);
      return {
        ready,
        preview,
        request: {
          request_id: randomUUID(),
          baseline_sha256: preview.baseline_sha256,
          settings_sha256: preview.settings_sha256,
          reviewer_index: 0,
          replaces_existing: false,
        },
        source: storedReadySource(ready.config, ready.selection, ready.rows, ready.scope),
      };
    };
    const executionRows = async (fixture: Seeded) =>
      (
        await admin.execute(
          sql`SELECT ${executionRowProjection},s.result_head,s.checkpoint
          FROM malm.executions e
          JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
          LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
          WHERE e.id=${fixture.execution}`,
        )
      ).rows;
    const analysisCount = async (fixture: Seeded) =>
      Number(
        (
          await admin.execute(
            sql`SELECT count(*) AS count FROM malm.analyses WHERE execution_id=${fixture.execution}`,
          )
        ).rows[0]?.['count'],
      );
    const grantCount = async (fixture: Seeded) =>
      Number(
        (
          await admin.execute(
            sql`SELECT count(*) AS count FROM malm.model_grants WHERE execution_id=${fixture.execution}`,
          )
        ).rows[0]?.['count'],
      );
    test('status and cancel still work on a row whose controller columns no longer parse', async () => {
      const fixture = await seed();
      const id = randomUUID();
      // An older release wrote a key this release does not know into a controller-only column.
      await admin.execute(sql`INSERT INTO malm.analyses(
        id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,model_budget,
        settings_sha256,status,artifact_sha256)
        VALUES(${id},${fixture.org},${fixture.execution},${randomUUID()},${'b'.repeat(64)},
          ${toJsonValue(fixture.readySource)}::jsonb,0,${toJsonValue(fixture.readySource.config.agents[0])}::jsonb,false,${toJsonValue({ calls: 16, tokens: 524288, legacy: true })}::jsonb,
          ${fixture.input.settings_sha256},'queued',${'f'.repeat(64)})`);
      await expect(
        fixture.tenant((client) => readAnalysis(client, fixture.org, id)),
      ).rejects.toThrow(/unrecognized_keys|Unrecognized key/u);
      const before = await fixture.tenant(async (client) =>
        publicAnalysis(client, await readAnalysisStatus(client, fixture.org, id)),
      );
      expect(before.id).toBe(id);
      const status = await fixture.tenant(async (client) =>
        cancelAnalysis(client, await readAnalysisStatus(client, fixture.org, id)),
      );
      expect(status.cancel_requested_at).not.toBeNull();
      expect(status).toStrictEqual({
        ...before,
        cancel_requested_at: status.cancel_requested_at,
        updated_at: status.updated_at,
      });
      expect(
        (
          await admin.execute(
            sql`SELECT cancel_requested_at IS NOT NULL AS cancelled FROM malm.analyses WHERE id=${id}`,
          )
        ).rows,
      ).toStrictEqual([{ cancelled: true }]);
    });
    test('idempotency, tenant isolation, stale previews and cancellation leave source rows unchanged', async () => {
      const fixture = await seed();
      const original = await executionRows(fixture);
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
      );
      const replayed = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
      );
      expect(replayed).toStrictEqual(accepted);
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(
            client,
            fixture.org,
            fixture.source,
            { ...fixture.request, replaces_existing: true },
            fixture.selection,
          ),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_REQUEST_CONFLICT' });
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(
            client,
            fixture.org,
            fixture.source,
            {
              ...fixture.request,
              request_id: randomUUID(),
              settings_sha256: '0'.repeat(64),
            },
            fixture.selection,
          ),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
      expect(
        (
          await api.transaction(async (tx) => {
            await tx.execute(sql`SELECT set_config('malm.org_id', ${randomUUID()}, true)`);
            return tx.execute(sql`SELECT id FROM malm.analyses`);
          })
        ).rows,
      ).toStrictEqual([]);
      await expect(
        model.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          await tx.execute(sql`UPDATE malm.analyses SET status='running'`);
        }),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      await fixture.tenant((client) => cancelAnalysis(client, row));
      const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      const scope = analysisControllerScope(claimed, fixture.controller);
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await expect(
        freezeAnalysisInput(
          controller,
          { ...scope, controller_id: randomUUID() },
          'b'.repeat(64),
          entry,
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_OWNER_LOST' });
      await finishAnalysis(controller, scope, { status: 'cancelled', released: true });
      expect(await executionRows(fixture)).toStrictEqual(original);
    });
    test('organization status alone gates admission without a watcher freshness write', async () => {
      const fixture = await seed();
      await admin.execute(
        sql`UPDATE malm.organizations SET status='suspended' WHERE id=${fixture.org}`,
      );
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
        ),
      ).rejects.toMatchObject({ code: 'ORG_SUSPENDED' });
      await expect(
        model.transaction(async (client) => {
          await client.execute(sql`SELECT set_config('malm.org_id', ${randomUUID()}, true)`);
          return admitAnalysis(
            client,
            fixture.org,
            fixture.source,
            fixture.request,
            fixture.selection,
          );
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(
        (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.analyses WHERE org_id=${fixture.org}`,
          )
        ).rows,
      ).toStrictEqual([{ count: 0 }]);
      await admin.execute(
        sql`UPDATE malm.organizations SET status='active' WHERE id=${fixture.org}`,
      );
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
      );
      expect(accepted.id).not.toBe(fixture.request.request_id);
      expect(
        (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.analyses WHERE org_id=${fixture.org}`,
          )
        ).rows,
      ).toStrictEqual([{ count: 1 }]);
    });
    test('a retry after uncertain recovery keeps the same request and leaves source rows intact', async () => {
      const fixture = await seed();
      const trial = fixture.input.trials[0];
      expect.assert(trial);
      await admin.execute(
        sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget)
        VALUES(${fixture.org},${fixture.execution},${trial.entry.trial_id},${trial.entry.attempt},${randomUUID()},${'a'.repeat(64)},0,${trial.entry.coding_agent_index},${trial.entry.repetition},'completed',${toJsonValue({ calls: 0, tokens: 0 })}::jsonb)`,
      );
      const original = await executionRows(fixture);
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
      );
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      const requested = async () =>
        (
          await admin.execute(
            sql`SELECT request_sha256,settings_sha256,source FROM malm.analyses WHERE id=${accepted.id}`,
          )
        ).rows;
      const attempts = async () => ({
        count: (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.attempts WHERE execution_id=${fixture.execution}`,
          )
        ).rows[0]?.['count'],
        rows: (
          await admin.execute(
            sql`SELECT to_jsonb(t) AS attempt FROM malm.attempts t WHERE execution_id=${fixture.execution} ORDER BY trial_id,attempt`,
          )
        ).rows,
      });
      const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      await finishAnalysis(controller, analysisControllerScope(claimed, fixture.controller), {
        status: 'recovery_required',
      });
      const requestBeforeReplay = await requested();
      const attemptsBeforeReplay = await attempts();
      expect(attemptsBeforeReplay.count).toBe(1);
      const retried = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
      );
      expect({
        id: retried.id,
        status: retried.status,
        source: retried.source_sha256,
      }).toStrictEqual({
        id: accepted.id,
        status: 'recovery_required',
        source: accepted.source_sha256,
      });
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(
            client,
            fixture.org,
            fixture.source,
            { ...fixture.request, request_id: randomUUID() },
            fixture.selection,
          ),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_ACTIVE' });
      expect(
        (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.analyses WHERE execution_id=${fixture.execution}`,
          )
        ).rows,
      ).toStrictEqual([{ count: 1 }]);
      expect(await requested()).toStrictEqual(requestBeforeReplay);
      expect(await attempts()).toStrictEqual(attemptsBeforeReplay);
      expect(await executionRows(fixture)).toStrictEqual(original);
    });
    test('analyst nonce has its own model budget, one launch and acknowledged stop-before-release', async () => {
      const fixture = await seed();
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
      );
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      const timing = async () => {
        const result = await controller.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          return tx.execute(
            sql`SELECT claimed_at,launch_granted_at FROM malm.analyses WHERE id=${row.id}`,
          );
        });
        return result.rows[0];
      };
      const claimedTiming = await timing();
      expect(claimedTiming?.['claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(claimedTiming).toStrictEqual({
        claimed_at: claimedTiming?.['claimed_at'],
        launch_granted_at: null,
      });
      expect.assert(await claimAnalysis(controller, claimed, fixture.controller, 'f'.repeat(64)));
      expect(await timing()).toStrictEqual(claimedTiming);
      const runtimeDirectory = join(dirname(fixture.root), 'runtime');
      await expect(stat(runtimeDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
      const staged = await stageAnalysisInputs(
        controller,
        fixture.store,
        'fixture',
        claimed,
        runtimeDirectory,
        new AbortController().signal,
      );
      expect(staged.trials).toStrictEqual(fixture.input.trials);
      expect(staged.inventory).toStrictEqual(fixture.selection.inventory);
      expect(fixture.preview.inventory).toStrictEqual(staged.inventory);
      expect(stageCapturedFiles).toHaveBeenCalledOnce();
      const scope = analysisControllerScope(claimed, fixture.controller),
        entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const anchor = {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_id: entry.scenario_id,
        coding_agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
      };
      // Rows frozen before FOUND-197 hold the whole trial record. They stay readable,
      // and a repeated freeze of the same selection is a no-op the caller accepts.
      const record = { ...anchor, execution_id: fixture.execution, status: 'queued' as const };
      await admin.execute(
        sql`UPDATE malm.analyses SET input_sha256=${'b'.repeat(64)}, anchor=${JSON.stringify(record)}::jsonb WHERE id=${claimed.id}`,
      );
      await freezeAnalysisInput(controller, scope, 'b'.repeat(64), record);
      await expect(freezeAnalysisInput(controller, scope, 'c'.repeat(64), record)).rejects.toThrow(
        'Frozen analysis input changed. Preserve the original capture.',
      );
      await expect(
        freezeAnalysisInput(controller, scope, 'b'.repeat(64), { ...record, repetition: 99 }),
      ).rejects.toThrow('Frozen analysis input changed. Preserve the original capture.');
      expect(
        (await fixture.tenant((client) => readAnalysis(client, fixture.org, claimed.id))).anchor,
      ).toStrictEqual(anchor);
      expect(analysisReviewerContext(scope)).not.toBe(
        analysisReviewerContext({ ...scope, org_id: randomUUID() }),
      );
      const intentId = randomUUID();
      const reviewer = controllerSavedReviewerSchema.parse({
        protocol: 'controller_saved_reviewer_v1',
        operation: {
          protocol: 'controller_kubernetes_v1',
          operation: 'place',
          directory: '/fixture/control',
          context_id: analysisReviewerContext(scope),
          scope: {
            org_id: row.org_id,
            execution_id: row.execution_id,
            request_id: row.id,
            controller_id: fixture.controller,
            controller_epoch: 1,
            trial_id: entry.trial_id,
            attempt: entry.attempt,
          },
          intent_id: intentId,
          environment: {
            kubeconfig: '/fixture/kubeconfig',
            namespace: 'malm-rehearsal',
            purpose: 'reviewer',
            controller_managed: true,
            image: 'fixture@sha256:' + 'f'.repeat(64),
            disk_mib: 1024,
            resources: kubernetesReviewerResources,
            allow_fixture: true,
          },
        },
        intent: {
          protocol: 'kubernetes_attempt_v1',
          intent_id: intentId,
          pod_name: 'trial-' + analysisReviewerContext(scope).replaceAll('-', ''),
          namespace: 'malm-rehearsal',
          image: 'fixture@sha256:' + 'f'.repeat(64),
          artifact_sha256: 'f'.repeat(64),
          pod_spec_sha256: 'e'.repeat(64),
          created_at: new Date().toISOString(),
        },
        identity: null,
        placement_requested: false,
        launch_requested: false,
        stop_proof: null,
        release_proof: null,
      });
      await pinAnalysisReviewer(controller, scope, entry.trial_id, reviewer);
      expect(await requestAnalysisPlacement(controller, scope, entry.trial_id)).toBe(true);
      const identity = {
        name: reviewer.intent.pod_name,
        namespace: reviewer.intent.namespace,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'fixture',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      await recordAnalysisPod(controller, scope, entry.trial_id, identity);
      const nonce = randomBytes(32).toString('base64url');
      const agent = fixture.source.config.agents[0];
      expect.assert(agent);
      const route = {
        runtime: 'kubernetes_v1' as const,
        purpose: 'analysis' as const,
        org_id: fixture.org,
        execution_id: fixture.execution,
        request_id: row.id,
        controller_id: fixture.controller,
        controller_epoch: 1,
        trial_id: entry.trial_id,
        attempt: 2,
        ...modelRouteForAgent(agent),
      };
      await bindControllerModelGrant(controller, route, sha256(Buffer.from(nonce)), true);
      await expect(launchAnalysisReviewer(controller, scope)).rejects.toThrow(/unavailable/u);
      await reserveAnalysisPublication(controller, scope, 4096, 16);
      await launchAnalysisReviewer(controller, scope);
      const launchedTiming = await timing();
      expect(launchedTiming?.['launch_granted_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(launchedTiming).toStrictEqual({
        claimed_at: claimedTiming?.['claimed_at'],
        launch_granted_at: launchedTiming?.['launch_granted_at'],
      });
      await expect(launchAnalysisReviewer(controller, scope)).rejects.toThrow(/may already/u);
      expect(await timing()).toStrictEqual(launchedTiming);
      const endpoint = provider.address();
      expect.assert(endpoint && typeof endpoint !== 'string');
      const gateway = createModelGateway(
        model,
        redis,
        {
          signingKey: 's'.repeat(32),
          providers: [
            {
              provider: 'openai',
              operation: 'responses',
              providerUrl: `http://127.0.0.1:${String(endpoint.port)}/v1/responses`,
              providerKey: 'finite-fixture',
              allowedModels: ['model-a'],
            },
          ],
        },
        undefined,
        model,
      );
      const payload = JSON.stringify({
        model: 'model-a',
        input: 'Analyze saved evidence',
        max_output_tokens: 32,
      });
      const response = await gateway.forward(
        nonce,
        Readable.from([Buffer.from(payload)]),
        undefined,
        'responses',
      );
      let body = '';
      for await (const chunk of response.body) {
        body += String(chunk);
      }
      await response.settle?.(true);
      expect({ body, requests: forwarded }).toStrictEqual({
        body: '{"id":"finite-fixture","output":[]}',
        requests: 1,
      });
      await expect(
        gateway.forward(nonce, Readable.from([Buffer.from(payload)]), undefined, 'responses'),
      ).rejects.toMatchObject({ code: 'MODEL_SCOPE_INVALID' });
      const pendingResponse = await gateway.forward(
        nonce,
        Readable.from([Buffer.from(payload.replace('evidence', 'other evidence'))]),
        undefined,
        'responses',
      );
      await finished(pendingResponse.body.resume());
      const cancellation = await fixture.tenant(async (client) =>
        cancelAnalysis(client, await readAnalysis(client, fixture.org, row.id)),
      );
      expect(cancellation.cancel_requested_at).not.toBeNull();
      await pendingResponse.settle?.(false);
      await expect(
        gateway.forward(
          nonce,
          Readable.from([Buffer.from(payload.replace('evidence', 'new evidence'))]),
          undefined,
          'responses',
        ),
      ).rejects.toMatchObject({ code: 'MODEL_SCOPE_INVALID' });
      const proof = {
        identity,
        workspace_absent: true as const,
        observed_at: new Date().toISOString(),
        acknowledgement_sha256: 'a'.repeat(64),
      };
      await expect(
        releaseAnalysisReviewer(controller, scope, entry.trial_id, proof),
      ).rejects.toThrow(/Retain analysis storage/u);
      const output = {
        key: `orgs/${fixture.org}/evaluations/${fixture.evaluation}/executions/${fixture.execution}/analyses/${row.id}/manifests/${'a'.repeat(64)}`,
        sha256: 'a'.repeat(64),
        bytes: 100,
      };
      await stopAnalysisReviewer(controller, scope, entry.trial_id, {
        identity,
        node_runtime_absent: true,
        observed_at: new Date().toISOString(),
      });
      await finishAnalysis(controller, scope, { status: 'cancelled', output });
      const committedTiming = async () => {
        const result = await controller.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          return tx.execute(sql`SELECT output_committed_at FROM malm.analyses WHERE id=${row.id}`);
        });
        return result.rows[0];
      };
      const committed = await committedTiming();
      expect(committed?.['output_committed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      await releaseAnalysisReviewer(controller, scope, entry.trial_id, proof);
      expect(await committedTiming()).toStrictEqual(committed);
      expect(await timing()).toStrictEqual(launchedTiming);
      const reused = await fixture.tenant(async (client) =>
        readAnalysis(client, fixture.org, row.id),
      );
      expect({
        released: Boolean(reused.released_at),
        calls: reused.model_budget.calls,
        source: analysisSourceIdentity(reused.source).sha256,
        usage: (
          await admin.execute(
            sql`SELECT purpose,count(*)::int AS count FROM malm.model_calls WHERE execution_id=${fixture.execution} GROUP BY purpose`,
          )
        ).rows,
      }).toStrictEqual({
        released: true,
        calls: 16,
        source: fixture.source.checkpoint.sha256,
        usage: [{ purpose: 'analysis', count: 2 }],
      });
    });
    test('an absence proof settles only an analysis reviewer that never launched', async () => {
      const prepareRequestedReviewer = async () => {
        const fixture = await seed();
        const accepted = await fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
        );
        const row = await fixture.tenant((client) =>
          readAnalysis(client, fixture.org, accepted.id),
        );
        const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
        expect.assert(claimed);
        const scope = analysisControllerScope(claimed, fixture.controller),
          entry = fixture.input.trials[0]?.entry;
        expect.assert(entry);
        await freezeAnalysisInput(controller, scope, 'b'.repeat(64), entry);
        const intentId = randomUUID();
        const image = 'fixture@sha256:' + 'f'.repeat(64);
        const reviewer = controllerSavedReviewerSchema.parse({
          protocol: 'controller_saved_reviewer_v1',
          operation: {
            protocol: 'controller_kubernetes_v1',
            operation: 'place',
            directory: '/fixture/control',
            context_id: analysisReviewerContext(scope),
            scope: {
              org_id: row.org_id,
              execution_id: row.execution_id,
              request_id: row.id,
              controller_id: fixture.controller,
              controller_epoch: 1,
              trial_id: entry.trial_id,
              attempt: entry.attempt,
            },
            intent_id: intentId,
            environment: {
              kubeconfig: '/fixture/kubeconfig',
              namespace: 'malm-rehearsal',
              purpose: 'reviewer',
              controller_managed: true,
              image,
              disk_mib: 1024,
              resources: kubernetesReviewerResources,
              allow_fixture: true,
            },
          },
          intent: {
            protocol: 'kubernetes_attempt_v1',
            intent_id: intentId,
            pod_name: 'trial-' + analysisReviewerContext(scope).replaceAll('-', ''),
            namespace: 'malm-rehearsal',
            image,
            artifact_sha256: 'f'.repeat(64),
            pod_spec_sha256: 'e'.repeat(64),
            created_at: new Date().toISOString(),
          },
          identity: null,
          placement_requested: false,
          launch_requested: false,
          stop_proof: null,
          release_proof: null,
        });
        await pinAnalysisReviewer(controller, scope, entry.trial_id, reviewer);
        expect(await requestAnalysisPlacement(controller, scope, entry.trial_id)).toBe(true);
        return { accepted, scope, entry, reviewer };
      };
      const proof = {
        placement: 'absent' as const,
        identity: null,
        workspace_absent: true as const,
        observed_at: new Date().toISOString(),
      };
      // A recorded node identity, or a launched reviewer, is never settled by absence.
      const launched = await prepareRequestedReviewer();
      const podIdentity = {
        namespace: launched.reviewer.intent.namespace,
        name: launched.reviewer.intent.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'fixture',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      await recordAnalysisPod(controller, launched.scope, launched.entry.trial_id, podIdentity);
      await expect(
        releaseAnalysisReviewer(controller, launched.scope, launched.entry.trial_id, {
          ...proof,
          identity: podIdentity,
        }),
      ).rejects.toThrow(/Retain analysis storage/u);
      await reserveAnalysisPublication(controller, launched.scope, 4096, 16);
      await launchAnalysisReviewer(controller, launched.scope);
      await expect(
        releaseAnalysisReviewer(controller, launched.scope, launched.entry.trial_id, proof),
      ).rejects.toThrow(/Retain analysis storage/u);

      const { accepted, scope, entry, reviewer } = await prepareRequestedReviewer();
      // Another identity keeps the original refusal.
      await expect(
        releaseAnalysisReviewer(controller, scope, entry.trial_id, {
          ...proof,
          identity: {
            namespace: reviewer.intent.namespace,
            name: reviewer.intent.pod_name,
            uid: randomUUID(),
            disk_uid: randomUUID(),
          },
        }),
      ).rejects.toThrow(/Retain analysis storage/u);
      expect(await releaseAnalysisReviewer(controller, scope, entry.trial_id, proof)).toStrictEqual(
        proof,
      );
      expect(
        (
          await admin.execute(
            sql`SELECT released_at IS NOT NULL AS released,reviewer->'release_proof' AS proof FROM malm.analyses WHERE id=${accepted.id}`,
          )
        ).rows,
      ).toStrictEqual([{ released: true, proof }]);
      // The idempotent retry returns the recorded proof.
      expect(await releaseAnalysisReviewer(controller, scope, entry.trial_id, proof)).toStrictEqual(
        proof,
      );
    });
    test('matching success is reused and remains visible after a failed replacement; changed heads become stale', async () => {
      const fixture = await seed();
      const replies = await Promise.all(
        [1, 2].map(() =>
          fixture.tenant((client) =>
            admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
          ),
        ),
      );
      expect(replies[0]).toStrictEqual(replies[1]);
      const original = await fixture.tenant((client) =>
        readAnalysisByRequest(
          client,
          fixture.org,
          fixture.evaluation,
          fixture.execution,
          fixture.request.request_id,
        ),
      );
      const claimed = await claimAnalysis(controller, original, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      const scope = analysisControllerScope(claimed, fixture.controller);
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await grantAnalysisTransfer(controller, scope, 1024, 1);
      const transferUsage = async () => {
        const result = await controller.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          return tx.execute(
            sql`SELECT bytes::int AS bytes,operations::int AS operations,reserved_bytes::int AS reserved_bytes,reserved_operations::int AS reserved_operations FROM malm.analyses WHERE id=${original.id}`,
          );
        });
        return result.rows[0];
      };
      expect(await transferUsage()).toStrictEqual({
        bytes: 1024,
        operations: 1,
        reserved_bytes: 0,
        reserved_operations: 0,
      });
      await expect(grantAnalysisTransfer(controller, scope, 2 * 1024 ** 3, 1)).rejects.toThrow(
        'Analysis transfer allowance exhausted.',
      );
      await reserveAnalysisPublication(controller, scope, 4096, 16);
      await reserveAnalysisPublication(controller, scope, 4096, 16);
      await grantAnalysisTransfer(controller, scope, 512, 2, true);
      expect(await transferUsage()).toStrictEqual({
        bytes: 1536,
        operations: 3,
        reserved_bytes: 3584,
        reserved_operations: 14,
      });
      const selection = {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_id: entry.scenario_id,
        coding_agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
      };
      // The controller passes a whole trial record; only the selection is stored.
      const trialRecord = {
        ...selection,
        execution_id: fixture.execution,
        status: 'queued' as const,
      };
      await freezeAnalysisInput(controller, scope, 'b'.repeat(64), trialRecord);
      expect(
        (
          await controller.transaction(async (tx) => {
            await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
            return tx.execute(sql`SELECT anchor FROM malm.analyses WHERE id=${original.id}`);
          })
        ).rows,
      ).toStrictEqual([{ anchor: selection }]);
      const output = {
        key: `orgs/${fixture.org}/evaluations/${fixture.evaluation}/executions/${fixture.execution}/analyses/${original.id}/manifests/${'a'.repeat(64)}`,
        sha256: 'a'.repeat(64),
        bytes: 100,
      };
      // The baseline drops the old analysis trigger; its output-prefix rule is rejected here.
      await expect(
        finishAnalysis(controller, scope, {
          status: 'completed',
          output: {
            ...output,
            key: `orgs/${fixture.org}/evaluations/${fixture.evaluation}/manifests/x`,
          },
        }),
      ).rejects.toThrow(/ANALYSIS_OUTPUT_INVALID/u);
      await finishAnalysis(controller, scope, { status: 'completed', output });
      const committedTiming = async () => {
        const result = await controller.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          return tx.execute(
            sql`SELECT output_committed_at FROM malm.analyses WHERE id=${original.id}`,
          );
        });
        return result.rows[0];
      };
      const committed = await committedTiming();
      expect(committed?.['output_committed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      await finishAnalysis(controller, scope, { status: 'completed', output, released: true });
      expect(await committedTiming()).toStrictEqual(committed);
      expect(await transferUsage()).toStrictEqual({
        bytes: 1536,
        operations: 3,
        reserved_bytes: 0,
        reserved_operations: 0,
      });
      const reused = await fixture.tenant((client) =>
        admitAnalysis(
          client,
          fixture.org,
          fixture.source,
          {
            ...fixture.request,
            request_id: randomUUID(),
          },
          fixture.selection,
        ),
      );
      expect(reused.released_at).not.toBeNull();
      expect({
        reused: reused.reused_analysis_id,
        output: reused.output,
      }).toStrictEqual({ reused: original.id, output });
      const reusedRow = await fixture.tenant((client) =>
        readAnalysis(client, fixture.org, reused.id),
      );
      expect({
        claimed_at: reusedRow.claimed_at,
        launch_granted_at: reusedRow.launch_granted_at,
        output_committed_at: reusedRow.output_committed_at,
      }).toStrictEqual({ claimed_at: null, launch_granted_at: null, output_committed_at: null });
      const fresh = await fixture.tenant((client) =>
        admitAnalysis(
          client,
          fixture.org,
          fixture.source,
          {
            ...fixture.request,
            request_id: randomUUID(),
            replaces_existing: true,
          },
          fixture.selection,
        ),
      );
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, fresh.id));
      const failed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(failed);
      await finishAnalysis(controller, analysisControllerScope(failed, fixture.controller), {
        status: 'error',
        released: true,
      });
      const failedRow = await fixture.tenant((client) =>
        readAnalysis(client, fixture.org, fresh.id),
      );
      expect({
        claimed: failedRow.claimed_at !== null,
        launch_granted_at: failedRow.launch_granted_at,
        output_committed_at: failedRow.output_committed_at,
      }).toStrictEqual({ claimed: true, launch_granted_at: null, output_committed_at: null });
      const overview = await fixture.tenant((client) =>
        analysisOverview(client, fixture.org, fixture.evaluation, fixture.execution),
      );
      expect({
        latest: overview.latest?.id,
        success: overview.matching_success?.id,
      }).toStrictEqual({ latest: fresh.id, success: reused.id });
      // The browser view labels the earlier success from later work by the same reviewer only.
      expect(
        await fixture.tenant(async (client) => ({
          reused: await newerAnalysisStatuses(
            client,
            await readAnalysis(client, fixture.org, reused.id),
          ),
          failed: await newerAnalysisStatuses(client, failedRow),
        })),
      ).toStrictEqual({ reused: ['error'], failed: [] });
      await admin.execute(
        sql`UPDATE malm.execution_states SET result_head=jsonb_build_object('manifest_sha256',${'0'.repeat(64)}::text) WHERE org_id=${fixture.org} AND execution_id=${fixture.execution}`,
      );
      const stale = await fixture.tenant((client) =>
        analysisOverview(client, fixture.org, fixture.evaluation, fixture.execution),
      );
      expect({
        sourceCurrent: stale.latest?.is_source_current,
        success: stale.matching_success,
      }).toStrictEqual({ sourceCurrent: false, success: null });
    });
    test('admission rejects an inventory from another source and staging rejects a replaced source', async () => {
      const fixture = await seed();
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, fixture.source, fixture.request, {
            ...fixture.selection,
            inventory: {
              ...fixture.selection.inventory,
              source_sha256: '0'.repeat(64),
            },
          }),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SELECTION_INVALID' });
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
      );
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      await admin.execute(
        sql`UPDATE malm.execution_states SET result_head=jsonb_build_object('manifest_sha256',${'0'.repeat(64)}::text) WHERE org_id=${fixture.org} AND execution_id=${fixture.execution}`,
      );
      await expect(
        stageAnalysisInputs(
          controller,
          fixture.store,
          'fixture',
          claimed,
          join(dirname(fixture.root), 'stale-runtime'),
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
    });
    test('a stored ready source stages an exact partial preparation and stays current across a finalized result', async () => {
      const fixture = await seed();
      const entry = fixture.readyInput.trials[0];
      expect.assert(entry);
      const stored = await insertReady(fixture);
      const claimed = await claimAnalysis(controller, stored, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      // A later finalized report does not stale an intentionally partial frozen source.
      await admin.execute(
        sql`UPDATE malm.execution_states SET result_head=jsonb_build_object('manifest_sha256',${'0'.repeat(64)}::text) WHERE org_id=${fixture.org} AND execution_id=${fixture.execution}`,
      );
      const execution = await executionRows(fixture);
      const directory = join(dirname(fixture.root), 'ready-runtime');
      const selection = await selectAnalysisInventory(
        fixture.store,
        'fixture',
        fixture.readySource,
        new AbortController().signal,
      );
      const preparation = await stageAnalysisInputs(
        controller,
        fixture.store,
        'fixture',
        claimed,
        directory,
        new AbortController().signal,
      );
      expect(preparation).toStrictEqual({
        protocol: 'analysis_prepare_v1',
        directory,
        analysis_id: claimed.id,
        source_sha256: fixture.readySelection.sha256,
        settings_sha256: fixture.input.settings_sha256,
        reviewer_index: 0,
        reviewer: fixture.readySource.config.agents[0],
        source: {
          kind: 'ready',
          scope: fixture.readySource.scope,
          selection: fixture.readySelection,
          entries: [entry.entry],
        },
        config: fixture.readySource.config,
        trials: [
          {
            directory: 'source-0',
            entry: entry.entry,
            source: entry.source,
            baseline: null,
          },
        ],
        unavailable: [],
        inventory: selection.inventory,
      });
      expect(selection.inventory.source_sha256).toBe(fixture.readySelection.sha256);
      expect(selection.inventory.unavailable).toStrictEqual([]);
      const status = await fixture.tenant((client) => publicAnalysis(client, claimed));
      expect({
        source_request_id: status.source_request_id,
        source_sha256: status.source_sha256,
        source_current: status.is_source_current,
        settings_current: status.is_settings_current,
        keys: Object.keys(status).toSorted(),
      }).toStrictEqual({
        source_request_id: fixture.readySource.scope.request_id,
        source_sha256: fixture.readySelection.sha256,
        source_current: true,
        settings_current: true,
        keys: Object.keys(analysisStatusSchema.shape).toSorted(),
      });
      expect(await executionRows(fixture)).toStrictEqual(execution);
    });
    test('a staged ready source rejects a changed request, a missing capture and a wrong-lineage checkpoint', async () => {
      const fixture = await seed();
      const stored = await insertReady(fixture);
      const claimed = await claimAnalysis(controller, stored, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      const directory = join(dirname(fixture.root), 'ready-runtime');
      const signal = new AbortController().signal;
      const staged = await stageAnalysisInputs(
        controller,
        fixture.store,
        'fixture',
        claimed,
        directory,
        signal,
      );
      const restaged = await stageAnalysisInputs(
        controller,
        fixture.store,
        'fixture',
        claimed,
        directory,
        signal,
      );
      expect(restaged).toStrictEqual(staged);
      expect(await analysisCount(fixture)).toBe(1);
      expect(await grantCount(fixture)).toBe(0);
      await admin.execute(
        sql`UPDATE malm.execution_requests SET request=jsonb_set(request,'{request_id}',to_jsonb(${randomUUID()}::text)) WHERE org_id=${fixture.org} AND id=${fixture.source.manifest.request_id}`,
      );
      await expect(
        stageAnalysisInputs(controller, fixture.store, 'fixture', claimed, directory, signal),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
      await admin.execute(
        sql`UPDATE malm.execution_requests SET request=jsonb_set(request,'{request_id}',to_jsonb(${fixture.readySource.scope.request_id}::text)) WHERE org_id=${fixture.org} AND id=${fixture.source.manifest.request_id}`,
      );
      const missing = {
        ...fixture.store,
        readVerified: () => Promise.reject(new Error('missing capture')),
      } satisfies ObjectStore;
      await expect(
        stageAnalysisInputs(controller, missing, 'fixture', claimed, directory, signal),
      ).rejects.toThrow('missing capture');

      const changed = readySourceAround(fixture, (native) => {
        native.execution_id = randomUUID();
      });
      const checkpointSha = changed.source.entries[0]?.checkpoint?.sha256;
      expect.assert(checkpointSha);
      const lineage = await insertReady(fixture, changed.source);
      const lineageClaim = await claimAnalysis(
        controller,
        lineage,
        fixture.controller,
        'f'.repeat(64),
      );
      expect.assert(lineageClaim);
      const lineageStore = {
        ...fixture.store,
        readVerified: (reference: { sha256: string }) => {
          expect(reference.sha256).toBe(checkpointSha);
          return Promise.resolve(Readable.from([Buffer.from(changed.bytes)]));
        },
      } satisfies ObjectStore;
      await expect(
        stageAnalysisInputs(controller, lineageStore, 'fixture', lineageClaim, directory, signal),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SELECTION_INVALID' });
    });
    test('a stored ready source is tenant scoped', async () => {
      const first = await seed();
      const second = await seed();
      const stored = await insertReady(first);
      await expect(
        second.tenant((client) => readAnalysis(client, first.org, stored.id)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    test('ready preview selects N of M released sanitized attempts with an exact digest and no side effects', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const sha = await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        released: true,
      });
      await insertGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'f'.repeat(64),
      });
      const trials = [
        {
          trial_id: entry.trial_id,
          attempt: entry.attempt,
          checkpoint_sha256: sha,
          grading_checkpoint_sha256: 'f'.repeat(64),
        },
      ];
      const digest = canonicalJson(toJsonValue(trials)).hash;
      const counts = (
        await admin.execute(
          sql`SELECT count(*)::int AS count FROM malm.analyses WHERE execution_id=${fixture.execution}`,
        )
      ).rows;
      const calls = forwarded;
      const ready = await readyOf(fixture);
      const preview = previewReadyAnalysis(ready.config, 0, ready);
      expect(preview.ready_selection).toStrictEqual({
        source: 'ready',
        selected: 1,
        total: 1,
        sha256: digest,
        trials,
        unavailable: [],
      });
      expect({ baseline: preview.baseline_sha256, trial_count: preview.trial_count }).toStrictEqual(
        {
          baseline: digest,
          trial_count: 1,
        },
      );
      expect(
        (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.analyses WHERE execution_id=${fixture.execution}`,
          )
        ).rows,
      ).toStrictEqual(counts);
      expect(forwarded).toBe(calls);
    });
    test('ready preview reports running, unreleased and unsanitized slots and rejects cancellation', async () => {
      const fixture = await seed({ ready: true });
      const slot = (index: number) => ({
        trial_id: `scenario-0-coding-agent-0-repeat-${String(index + 1)}`,
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition: index + 1,
        attempt: 1,
      });
      await admin.execute(
        sql`UPDATE malm.executions
        SET selection=jsonb_set(selection,'{trials}',${JSON.stringify([slot(0), slot(1), slot(2), slot(3)])}::jsonb)
        WHERE org_id=${fixture.org} AND id=${fixture.execution}`,
      );
      const sha = await insertAttempt(fixture, {
        ...slot(0),
        released: true,
      });
      await insertAttempt(fixture, {
        ...slot(1),
        status: 'running',
        capture: 'none',
        retention_state: 'none',
      });
      await insertAttempt(fixture, {
        ...slot(2),
        released: false,
        retention_state: 'captured',
      });
      await insertAttempt(fixture, {
        ...slot(3),
        redaction_checked: false,
        released: false,
      });
      const trials = [
        {
          trial_id: slot(0).trial_id,
          attempt: 1,
          checkpoint_sha256: sha,
          grading_checkpoint_sha256: null,
        },
      ];
      expect((await readyOf(fixture)).selection).toStrictEqual({
        source: 'ready',
        selected: 1,
        total: 4,
        sha256: canonicalJson(toJsonValue(trials)).hash,
        trials,
        unavailable: [
          { trial_id: slot(1).trial_id, reason: 'running' },
          { trial_id: slot(2).trial_id, reason: 'not_released' },
          { trial_id: slot(3).trial_id, reason: 'not_sanitized' },
        ],
      });
      await admin.execute(
        sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE id=${fixture.execution}`,
      );
      await expect(readyOf(fixture)).rejects.toMatchObject({
        status: 409,
        code: 'ANALYSIS_READY_SOURCE_CANCELLED',
      });
    });
    test('ready preview is tenant scoped', async () => {
      const first = await seed({ ready: true });
      const second = await seed({ ready: true });
      const firstEntry = first.input.trials[0]?.entry;
      const secondEntry = second.input.trials[0]?.entry;
      expect.assert(firstEntry);
      expect.assert(secondEntry);
      await insertAttempt(second, {
        trial_id: secondEntry.trial_id,
        attempt: secondEntry.attempt,
        released: true,
      });
      await expect(
        first.tenant((client) =>
          selectReadyAnalysis(client, second.org, second.evaluation, second.execution),
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await readyOf(second)).selection.selected).toBe(1);
      expect((await readyOf(first)).selection).toStrictEqual({
        source: 'ready',
        selected: 0,
        total: 1,
        sha256: canonicalJson(toJsonValue([])).hash,
        trials: [],
        unavailable: [{ trial_id: firstEntry.trial_id, reason: 'no_attempt' }],
      });
    });
    test('a changed grading reference changes the ready digest', async () => {
      const fixture = await seed({ ready: true, actionRevision: 2 });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const sha = await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        released: true,
      });
      await insertGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'f'.repeat(64),
      });
      const before = await readyOf(fixture);
      const first = previewReadyAnalysis(before.config, 0, before);
      await insertGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'e'.repeat(64),
        action_revision: 2,
      });
      const after = await readyOf(fixture);
      const second = previewReadyAnalysis(after.config, 0, after);
      expect(first.ready_selection?.trials[0]?.grading_checkpoint_sha256).toBe('f'.repeat(64));
      expect(second.ready_selection?.trials[0]?.grading_checkpoint_sha256).toBe('e'.repeat(64));
      expect(second.ready_selection?.sha256).not.toBe(first.ready_selection?.sha256);
    });
    test('a ready submit writes one exact frozen row and leaves the execution untouched', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      const original = await executionRows(fixture);
      const prepared = await readyPrepared(fixture);
      expect(prepared.ready.selection).toStrictEqual({
        source: 'ready',
        selected: 1,
        total: 1,
        sha256: canonicalJson(
          toJsonValue([
            {
              trial_id: entry.trial_id,
              attempt: entry.attempt,
              checkpoint_sha256: fixture.native.hash,
              grading_checkpoint_sha256: null,
            },
          ]),
        ).hash,
        trials: [
          {
            trial_id: entry.trial_id,
            attempt: entry.attempt,
            checkpoint_sha256: fixture.native.hash,
            grading_checkpoint_sha256: null,
          },
        ],
        unavailable: [],
      });
      expect(prepared.source.entries).toStrictEqual([
        {
          trial_id: entry.trial_id,
          scenario_id: entry.scenario_id,
          coding_agent_index: entry.coding_agent_index,
          repetition: entry.repetition,
          attempt: entry.attempt,
          ordinal: entry.ordinal,
          status: 'completed',
          task_may_have_started: true,
          checkpoint: {
            key: `fixture/${fixture.native.hash}`,
            bytes: 128,
            sha256: fixture.native.hash,
          },
        },
      ]);
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, prepared.source, prepared.request),
      );
      expect({
        status: accepted.status,
        source_sha256: accepted.source_sha256,
        source_request_id: accepted.source_request_id,
      }).toStrictEqual({
        status: 'queued',
        source_sha256: prepared.ready.selection.sha256,
        source_request_id: prepared.ready.scope.request_id,
      });
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      expect(row.source).toStrictEqual(prepared.source);
      expect(await analysisCount(fixture)).toBe(1);
      expect(await executionRows(fixture)).toStrictEqual(original);
    });
    test('a replayed ready submit returns the same row and creates no model grant', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      const prepared = await readyPrepared(fixture);
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, prepared.source, prepared.request),
      );
      const replayed = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, prepared.source, prepared.request),
      );
      expect(replayed).toStrictEqual(accepted);
      expect({
        rows: await analysisCount(fixture),
        grants: await grantCount(fixture),
      }).toStrictEqual({ rows: 1, grants: 0 });
    });
    test('a changed ready digest on a running execution is stale, not an unavailable checkpoint', async () => {
      const fixture = await seed({ ready: true });
      await admin.execute(
        sql`UPDATE malm.executions SET status='running' WHERE id=${fixture.execution}`,
      );
      const ready = await readyOf(fixture);
      const changed = 'd'.repeat(64);
      expect(changed).not.toBe(ready.selection.sha256);
      const read = (baseline?: string) =>
        fixture.tenant((client) =>
          readControllerExecutionResultRow(
            client,
            fixture.org,
            fixture.evaluation,
            fixture.execution,
            baseline,
          ),
        );
      let unavailable: ApiError | undefined;
      try {
        await read(changed);
      } catch (error) {
        if (!(error instanceof ApiError)) {
          throw error;
        }
        unavailable = error;
      }
      // The stored result head is not a finalized controller results row yet, so the row parse
      // refuses the read with 409 instead of returning null. The finalized probe must treat that
      // refusal as "no report" rather than propagating it.
      expect(unavailable && { status: unavailable.status, code: unavailable.code }).toStrictEqual({
        status: 409,
        code: 'TRIAL_CHECKPOINT_UNAVAILABLE',
      });
      const error = await readySourceError(
        ready.selection.sha256,
        changed,
        () => finalizedReportExists(() => read(undefined)),
        unavailable,
      );
      expect(
        error && { status: error.status, code: error.code, message: error.message },
      ).toStrictEqual({
        status: 409,
        code: 'ANALYSIS_SOURCE_STALE',
        message: 'Evidence changed. Preview again; no analysis was submitted.',
      });
    });
    test('a sibling released between preview and submit makes the ready source stale with no row', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const sibling = {
        trial_id: 'scenario-0-coding-agent-0-repeat-2',
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition: 2,
        attempt: 1,
      };
      await admin.execute(
        sql`UPDATE malm.executions SET selection=jsonb_set(selection,'{trials}',${JSON.stringify([entry, sibling])}::jsonb) WHERE id=${fixture.execution}`,
      );
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      const prepared = await readyPrepared(fixture);
      expect(prepared.ready.selection.selected).toBe(1);
      await insertAttempt(fixture, {
        trial_id: sibling.trial_id,
        attempt: sibling.attempt,
        scenario_index: 0,
        agent_index: sibling.coding_agent_index,
        repetition: sibling.repetition,
        released: true,
        checkpoint_sha256: 'b'.repeat(64),
      });
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, prepared.source, prepared.request),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
      expect(await analysisCount(fixture)).toBe(0);
    });
    test('a changed saved grading reference makes the ready source stale with no row', async () => {
      const fixture = await seed({ ready: true, actionRevision: 2 });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const sha = await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      await insertReadyGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'f'.repeat(64),
      });
      const prepared = await readyPrepared(fixture);
      expect(prepared.ready.selection.trials[0]?.grading_checkpoint_sha256).toBe('f'.repeat(64));
      await insertReadyGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'e'.repeat(64),
        action_revision: 2,
      });
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, prepared.source, prepared.request),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
      expect(await analysisCount(fixture)).toBe(0);
    });
    test('a wrong tenant cannot admit a ready source and writes no row', async () => {
      const first = await seed({ ready: true });
      const second = await seed();
      const entry = first.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(first, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: first.native.hash,
      });
      const prepared = await readyPrepared(first);
      await expect(
        second.tenant((client) =>
          admitAnalysis(client, first.org, prepared.source, prepared.request),
        ),
      ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expect(await analysisCount(first)).toBe(0);
      expect(await analysisCount(second)).toBe(0);
    });
    test('parent cancellation rejects a ready submit before any row exists', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      const prepared = await readyPrepared(fixture);
      await admin.execute(
        sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE id=${fixture.execution}`,
      );
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, prepared.source, prepared.request),
        ),
      ).rejects.toMatchObject({
        status: 409,
        code: 'ANALYSIS_READY_SOURCE_CANCELLED',
      });
      expect(await analysisCount(fixture)).toBe(0);
    });
    test('a queued ready row settles once when the runtime lacks the ready reader', async () => {
      const fixture = await seed();
      const stored = await insertReady(fixture);
      expect(await refuseUnsupportedReadyAnalysis(controller, stored)).toBe(true);
      expect(await refuseUnsupportedReadyAnalysis(controller, stored)).toBe(false);
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, stored.id));
      expect({
        status: row.status,
        controller_id: row.controller_id,
        released: row.released_at !== null,
        message: row.message,
        grants: await grantCount(fixture),
      }).toStrictEqual({
        status: 'error',
        controller_id: null,
        released: true,
        message: analysisReaderUnsupportedMessage,
        grants: 0,
      });
    });
    test('an earlier-request released attempt is not selected as ready evidence', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        request_id: randomUUID(),
        checkpoint_sha256: fixture.native.hash,
      });
      const earlier = await readyOf(fixture);
      expect({
        selected: earlier.selection.selected,
        unavailable: earlier.selection.unavailable,
      }).toStrictEqual({
        selected: 0,
        unavailable: [{ trial_id: entry.trial_id, reason: 'no_attempt' }],
      });
    });
  },
);
