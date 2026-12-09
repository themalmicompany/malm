import './drain-mocks.fixture.ts';
import { afterAll, beforeAll, beforeEach, expect } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  analysisCheckpointSchema,
  analysisExecutionSchema,
  analysisPreparationSchema,
} from '@malm/eval-contracts';
import { openDatabase, type Database } from '../../../apps/api/src/database/connection.ts';
import { migrate } from '../../../apps/api/src/database/migrate.ts';
import { analysisRowSchema } from '../../../apps/api/src/evals/analysis/analysis.schema.ts';
import { claimAnalysis, pendingAnalyses } from '../../../apps/api/src/evals/analysis/controller.ts';
import {
  executionControllerConfigSchema,
  type ExecutionControllerConfig,
} from '../../../apps/api/src/evals/executions/controller/config.schema.ts';
import { runControllerAnalysis } from '../../../apps/api/src/evals/analysis/controller/main.ts';
import { analysisFixture } from './analysis.fixture.ts';
import { resetDrainHost, state } from './drain-host.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';

type AnalysisInvocation = z.infer<typeof analysisExecutionSchema>;
type AnalysisRow = z.infer<typeof analysisRowSchema>;

const redisUrl = process.env['MALM_ANALYSIS_TEST_REDIS_URL'];

/** The drain suites need the loopback PostgreSQL cluster and a Redis instance. */
export const drainServicesMissing = !dbUrl || !redisUrl;

const createStore = () => {
  const written: Array<{ key: string; sha256: string; bytes: number }> = [];
  return {
    written,
    object: {
      writeStaging: async (input, source, signal) => {
        const chunks = source[Symbol.asyncIterator]();
        while (!(await chunks.next()).done) {
          signal?.throwIfAborted();
        }
        return input;
      },
      verify: (input) => Promise.resolve(input),
      seal: (input) => Promise.resolve(input),
      deleteStaging: () => Promise.resolve(),
      putJson: (reference, value) => {
        const bytes = Buffer.from(canonicalJson(toJsonValue(value)).bytes);
        const verified = {
          bucket: reference.bucket,
          key: reference.key,
          sha256: canonicalJson(toJsonValue(value)).hash,
          bytes: bytes.length,
        };
        written.push(verified);
        return Promise.resolve(verified);
      },
      readJson: () => Promise.reject(new Error('Unused object store read.')),
      readVerified: () => Promise.reject(new Error('Unused object store read.')),
      close: () => undefined,
    } satisfies ObjectStore,
  };
};

const controllerConfig = (directory: string, controllerId: string, url: string) =>
  executionControllerConfigSchema.parse({
    CONTROLLER_DATABASE_URL: url,
    CONTROLLER_ID: controllerId,
    CONTROLLER_STATE_DIRECTORY: join(directory, 'state'),
    CONTROLLER_RUNTIME_DIRECTORY: join(directory, 'runtime'),
    CONTROLLER_RUNTIME_SHA256: 'f'.repeat(64),
    CONTROLLER_PYTHON: '/usr/bin/python3',
    CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
    CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
    CONTROLLER_KUBECONFIG: '/private/kubeconfig',
    CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
    CONTROLLER_CHILD_HOME: join(directory, 'home'),
    CONTROLLER_REHEARSAL: '1',
    CONTROLLER_REHEARSAL_INPUTS: join(directory, 'inputs'),
    CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
    CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password-1234',
    CONTROLLER_REVIEWER_IMAGE: 'fixture@sha256:' + 'f'.repeat(64),
    CONTROLLER_ADMISSION_ENABLED: '0',
    S3_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'test',
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'fixture-access-key',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
  });

/** Write the analyst's report and output record the way the analysis child does. */
export const writeOutput = async (
  invocation: AnalysisInvocation,
  name: string,
  outputStatus: 'completed' | 'error' | 'cancelled',
) => {
  const body = Buffer.from('<html>analysis</html>');
  const source = 'kind' in invocation.source ? invocation.source.scope : invocation.source;
  const manifest = analysisCheckpointSchema.parse({
    protocol: 'evaluation_analysis_v1',
    org_id: source.org_id,
    evaluation_id: invocation.config.evaluation_id,
    execution_id: source.execution_id,
    analysis_id: invocation.analysis_id,
    source_request_id: source.request_id,
    source_sha256: invocation.source_sha256,
    input_sha256: invocation.input_sha256,
    settings_sha256: invocation.settings_sha256,
    status: outputStatus,
    files: [{ path: 'report.html', bytes: body.length, sha256: sha256(body) }],
  });
  const destination = join(invocation.directory, name);
  await mkdir(destination, { recursive: true });
  await writeFile(join(destination, 'report.html'), body);
  await writeFile(
    join(invocation.directory, 'analysis-output.json'),
    JSON.stringify({ directory: destination, manifest }),
  );
};

const aborted = (signal: AbortSignal) => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  if (signal.aborted) {
    resolve(undefined);
  } else {
    signal.addEventListener(
      'abort',
      () => {
        resolve(undefined);
      },
      { once: true },
    );
  }
  return promise;
};

/** An analyst that runs until TERM, then records an unfinished `cancelled` output. */
export const analystUntilTerm =
  (began: () => void) =>
  async (
    _config: ExecutionControllerConfig,
    input: { entry: string; invocation: unknown },
    signal: AbortSignal,
  ) => {
    state.childCalls++;
    expect(input.entry).toBe('controller-analysis.js');
    const invocation = analysisExecutionSchema.parse(input.invocation);
    expect(signal.aborted).toBe(false);
    began();
    await aborted(signal);
    await writeOutput(invocation, 'output', 'cancelled');
    return { code: 0, stdout: '{"ok":true}', stderr: '' };
  };

/** Register one disposable database, Redis and state root, and return the suite's flow steps. */
export const drainSuite = () => {
  let url = '';
  let suiteDatabase: SuiteDatabase | undefined;
  let admin: Database, controller: Database, redis: Redis, directory: string;
  const connections: Database[] = [];
  const store = createStore();

  beforeAll(async () => {
    expect.assert(redisUrl);
    // A short, symlink-free base keeps controller socket paths under 100 bytes on macOS and Linux.
    directory = await mkdtemp(join(await realpath('/tmp'), 'malm208-'));
    process.env['MALM_FOUND208_STATE_ROOT'] = join(directory, 'state');
    suiteDatabase = await createSuiteDatabase('drain');
    url = suiteDatabase.url;
    admin = openDatabase(url);
    connections.push(admin);
    await admin.execute(
      sql`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
    );
    await migrate(url);
    await admin.execute(sql`ALTER ROLE malm_controller LOGIN PASSWORD 'analysis-local-fixture'`);
    const target = new URL(url);
    target.username = 'malm_controller';
    target.password = 'analysis-local-fixture';
    controller = openDatabase(target.toString());
    connections.push(controller);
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
  }, 60000);
  afterAll(async () => {
    redis.disconnect();
    await Promise.all(connections.map((pool) => pool.$client.end()));
    await suiteDatabase?.drop();
    if (directory) {
      await rm(directory, { recursive: true });
    }
  });
  beforeEach(() => {
    resetDrainHost();
    store.written.length = 0;
  });

  const insertSourceExecution = async (fixture: Awaited<ReturnType<typeof analysisFixture>>) => {
    const execution = fixture.execution;
    await enrollOrganization(admin, fixture.org, 'Drain fixture');
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES(${fixture.evaluation},${fixture.org},${toJsonValue(fixture.source.config)}::jsonb,'api-key','fixture')`,
    );
    const resources = {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 3072,
      disk_mib: 4096,
      pids: 256,
      timeout_seconds: 120,
      model_calls: 16,
      model_tokens: 524288,
    };
    const work = {
      action: 'execute',
      action_revision: 1,
      request_id: fixture.source.manifest.request_id,
      request_hash: 'a'.repeat(64),
      state: 'finished',
      requested_by: { kind: 'api-key', id: 'fixture' },
      requested_at: new Date().toISOString(),
    };
    await admin.execute(sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,created_by_kind,created_by_id)
      VALUES(${execution},${fixture.org},${fixture.evaluation},${toJsonValue(fixture.source.config)}::jsonb,
        ${toJsonValue({ key: 'fixture/input', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,
        ${JSON.stringify({ manifest: null, trials: [fixture.input.trials[0]?.entry] })}::jsonb,'completed',
        ${fixture.source.manifest.request_id},'api-key','fixture')`);
    await admin.execute(sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES(${fixture.source.manifest.request_id},${execution},${fixture.org},'submit',
        ${toJsonValue(work)}::jsonb,${toJsonValue(resources)}::jsonb,${'a'.repeat(64)})`);
    await admin.execute(sql`INSERT INTO malm.execution_states(execution_id,org_id,result_head)
      VALUES(${execution},${fixture.org},${toJsonValue({ manifest_sha256: fixture.source.checkpoint.sha256 })}::jsonb)`);
  };

  /** Seed one queued analysis with its input already prepared and frozen. */
  const seed = async () => {
    const fixture = await analysisFixture(join(directory, randomUUID()));
    await insertSourceExecution(fixture);
    const analysisId = randomUUID();
    const entry = fixture.input.trials[0]?.entry;
    expect.assert(entry);
    const anchor = {
      trial_id: entry.trial_id,
      attempt: entry.attempt,
      scenario_id: entry.scenario_id,
      coding_agent_index: entry.coding_agent_index,
      repetition: entry.repetition,
    };
    const config = controllerConfig(directory, fixture.controller, url);
    const artifact = config.CONTROLLER_RUNTIME_SHA256;
    await admin.execute(sql`INSERT INTO malm.analyses(
      id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,model_budget,
      settings_sha256,status,artifact_sha256,input_sha256,anchor,reserved_bytes,reserved_operations)
      VALUES(${analysisId},${fixture.org},${fixture.execution},${randomUUID()},${'d'.repeat(64)},
        ${toJsonValue(fixture.source)}::jsonb,0,${toJsonValue(fixture.source.config.agents[0])}::jsonb,false,${toJsonValue({ calls: 16, tokens: 524288 })}::jsonb,
        ${fixture.input.settings_sha256},'queued',${artifact},${'b'.repeat(64)},${toJsonValue(anchor)}::jsonb,4096,16)`);
    const scope = {
      org_id: fixture.org,
      evaluation_id: fixture.evaluation,
      execution_id: fixture.execution,
      request_id: analysisId,
      controller_id: fixture.controller,
      action_revision: 1,
    };
    const hash = canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
    const root = join(directory, 'state', 'analyses', hash);
    const runtimeDirectory = join(root, 'runtime');
    await mkdir(join(directory, 'state', 'analyses'), { recursive: true, mode: 0o750 });
    await mkdir(root, { recursive: true, mode: 0o750 });
    await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
    const invocation = analysisPreparationSchema.parse({
      ...fixture.input,
      analysis_id: analysisId,
      directory: runtimeDirectory,
    });
    state.facts.set(
      join(root, 'input.json'),
      JSON.stringify({ invocation, artifact_sha256: artifact }),
    );
    return { fixture, analysisId, root, config };
  };

  type Seeded = Awaited<ReturnType<typeof seed>>;

  const readRow = async (analysisId: string) =>
    analysisRowSchema.parse(
      (
        await admin.execute(
          sql`SELECT to_jsonb(a) AS row FROM malm.analyses a WHERE id=${analysisId}`,
        )
      ).rows[0]?.['row'],
    );

  return {
    seed,
    readRow,
    claim: async (seeded: Seeded) => {
      const claimed = await claimAnalysis(
        controller,
        await readRow(seeded.analysisId),
        seeded.fixture.controller,
        seeded.config.CONTROLLER_RUNTIME_SHA256,
      );
      expect.assert(claimed);
      return claimed;
    },
    run: (
      seeded: Seeded,
      row: AnalysisRow,
      { signal, shutdown = signal }: { signal: AbortSignal; shutdown?: AbortSignal },
    ) =>
      runControllerAnalysis({
        config: seeded.config,
        pool: controller,
        store: store.object,
        row,
        signal,
        shutdown,
      }),
    /** Make the source a plan execution, analysed by its Claude agent as admission picks. */
    /** A plan execution on a local server, analysed by its Claude agent. */
    usePlan: async (seeded: Seeded) => {
      seeded.config.LOCAL_PLAN_SECRETS = '1';
      const claude = seeded.fixture.source.config.agents.find((agent) => agent.kind === 'claude');
      expect.assert(claude);
      await admin.execute(
        sql`UPDATE malm.executions SET uses_plan_auth=true WHERE id=${seeded.fixture.execution}`,
      );
      await admin.execute(
        sql`UPDATE malm.analyses SET reviewer_agent=${toJsonValue(claude)}::jsonb WHERE id=${seeded.analysisId}`,
      );
    },
    grantPlanAuth: async (seeded: Seeded) =>
      (
        await admin.execute(
          sql`SELECT scope->'plan_auth' AS plan_auth FROM malm.model_grants WHERE execution_id=${seeded.fixture.execution}`,
        )
      ).rows.map((row) => row['plan_auth']),
    grantCount: async (seeded: Seeded) =>
      Number(
        (
          await admin.execute(
            sql`SELECT count(*) AS count FROM malm.model_grants WHERE execution_id=${seeded.fixture.execution}`,
          )
        ).rows[0]?.['count'],
      ),
    /**
     * A SIGKILL, OOM or crash leaves the row `running` with its reviewer launched; the previous
     * process never settled it. Model that durable state for the next controller.
     */
    crashBeforeCatch: async (seeded: Seeded) => {
      await admin.execute(
        sql`UPDATE malm.analyses SET status='running', message=NULL, finished_at=NULL WHERE id=${seeded.analysisId}`,
      );
      state.facts.delete(join(seeded.root, 'runtime-exit.json'));
    },
    requestCancel: (seeded: Seeded) =>
      admin.execute(
        sql`UPDATE malm.analyses SET cancel_requested_at=clock_timestamp() WHERE id=${seeded.analysisId}`,
      ),
    pendingIds: async (seeded: Seeded) =>
      (await pendingAnalyses(controller, seeded.fixture.controller)).map((row) => row.id),
  };
};
