import { afterAll, beforeAll, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import { openDatabase, type Database } from '../../../apps/api/src/database/connection.ts';
import { migrate } from '../../../apps/api/src/database/migrate.ts';
import {
  analysisCheckpointSchema,
  analysisExecutionSchema,
  analysisPreparationSchema,
  type KubernetesControlRequest,
} from '@malm/eval-contracts';
import { analysisRowSchema } from '../../../apps/api/src/evals/analysis/analysis.schema.ts';
import {
  claimAnalysis,
  analysisRestartInterimMessage,
  pendingAnalyses,
} from '../../../apps/api/src/evals/analysis/controller.ts';
import {
  executionControllerConfigSchema,
  type ExecutionControllerConfig,
} from '../../../apps/api/src/evals/executions/controller/config.schema.ts';
import {
  analysisRestartMessage,
  runControllerAnalysis,
} from '../../../apps/api/src/evals/analysis/controller/main.ts';
import { drainControllerAnalysis } from '../../../apps/api/src/evals/analysis/controller/drain.ts';
import { analysisFixture } from './analysis.fixture.ts';
import type * as ReleaseModule from '../../../apps/api/src/evals/executions/controller/release.ts';
import type * as Control from '../../../apps/api/src/evals/executions/controller/control.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';

type AnalysisInvocation = ReturnType<typeof analysisExecutionSchema.parse>;
const state = vi.hoisted(() => ({
  facts: new Map<string, string>(),
  owners: new Map<string, number>(),
  modes: new Map<string, number>(),
  childCalls: 0,
  order: new Array<string>(),
}));
const host = vi.hoisted(
  (): {
    runBoundedChild: Mock<
      (
        config: ExecutionControllerConfig,
        input: { entry: string; invocation: unknown },
        signal: AbortSignal,
      ) => Promise<{ code: number | null; stdout: string; stderr: string }>
    >;
    confirmChildStopped: Mock<(...args: unknown[]) => Promise<unknown>>;
    kubernetesControl: Mock<
      (config: ExecutionControllerConfig, request: KubernetesControlRequest) => Promise<unknown>
    >;
  } => ({
    runBoundedChild: vi.fn(),
    confirmChildStopped: vi.fn(),
    kubernetesControl: vi.fn(),
  }),
);

vi.mock('../../../apps/api/src/evals/executions/controller/state.ts', () => ({
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = state.facts.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    state.facts.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = state.facts.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    state.order.push('read:' + path);
    const text = state.facts.get(path);
    if (text === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
}));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    chown: (path: string, uid: number) => {
      state.owners.set(path, uid);
      return Promise.resolve();
    },
    lchown: (path: string, uid: number) => {
      state.owners.set(path, uid);
      return Promise.resolve();
    },
    chmod: (path: string, mode: number) => {
      state.modes.set(path, mode);
      return Promise.resolve();
    },
    lstat: async (path: string) => {
      const info = await actual.lstat(path);
      const stateRoot = process.env['MALM_FOUND208_STATE_ROOT'] ?? '';
      if (stateRoot && path.startsWith(stateRoot)) {
        Object.defineProperty(info, 'uid', { value: 0 });
        Object.defineProperty(info, 'gid', { value: 2000 });
      }
      return info;
    },
  };
});
vi.mock('../../../apps/api/src/evals/executions/controller/release.ts', async (original) => {
  const release = await original<typeof ReleaseModule>();
  const manifest = {
    files: {
      'dist/controller-analysis.js': { bytes: 1, sha256: 'a'.repeat(64) },
      'dist/controller-analysis-prepare.js': { bytes: 1, sha256: 'a'.repeat(64) },
    },
  };
  return {
    ...release,
    verifyControllerRuntime: () => Promise.resolve(manifest),
    // The real resolver calls the module-internal verifier, so the fixture stubs the pinned lookup;
    // every analysis here uses the installed release, which resolves to the config itself.
    pinnedControllerRuntime: (config: Parameters<typeof release.pinnedControllerRuntime>[0]) =>
      Promise.resolve({ runtime: config, manifest }),
  };
});
vi.mock('../../../apps/api/src/evals/executions/controller/runtime/child.ts', () => ({
  runBoundedChild: (
    config: ExecutionControllerConfig,
    input: { directory: string; entry: string; invocation: unknown },
    signal: AbortSignal,
  ) => host.runBoundedChild(config, input, signal),
}));
vi.mock(
  '../../../apps/api/src/evals/executions/controller/runtime/child-pod.ts',
  async (original) => ({
    ...(await original<object>()),
    childHostProof: (...args: unknown[]) => {
      state.order.push('confirm');
      return host.confirmChildStopped(...args);
    },
  }),
);
vi.mock('../../../apps/api/src/evals/executions/controller/control.ts', async (importOriginal) => ({
  // Keep the real kubeconfig and environment helpers; only cluster calls are fakes.
  ...(await importOriginal<typeof Control>()),
  kubernetesControl: host.kubernetesControl,
  controllerKubectl: vi.fn(),
}));
vi.mock('../../../apps/api/src/evals/executions/controller/capture/files.ts', () => ({
  // The controller test runs on a host without /proc/self/fd; read the same file directly.
  openCaptureFile: async (directory: string, path: string) =>
    (await import('node:fs/promises')).open(join(directory, path), 'r'),
}));
vi.mock('../../../apps/api/src/evals/executions/controller/model.ts', async () => {
  const { bindControllerModelGrant: bind } =
    await import('../../../apps/api/src/evals/executions/controller/model-grant.ts');
  const schema = await import('../../../apps/api/src/evals/model-gateway/gateway.schema.ts').then(
    (module) => module.controllerModelScopeSchema,
  );
  const route = await import('@malm/eval-contracts').then((module) => module.modelRouteForAgent);
  const { createHash } = await import('node:crypto');
  return {
    controllerModelCredential: async (
      _config: unknown,
      pool: Database,
      owner: Record<string, unknown>,
      agent: Parameters<typeof route>[0],
      _directory: string,
      existingOnly = false,
    ) => {
      const scope = schema.parse({ runtime: 'kubernetes_v1', ...owner, ...route(agent) });
      const nonce = createHash('sha256').update(String(owner['request_id'])).digest('base64url');
      const digest = sha256(Buffer.from(nonce));
      await bind(pool, scope, digest, !existingOnly);
      return { base_url: 'http://127.0.0.1:9', nonce, network: {} };
    },
    readControllerCaptureSecrets: vi.fn(),
    groupedRehearsalNonce: vi.fn(),
  };
});

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
const redisUrl = process.env['MALM_ANALYSIS_TEST_REDIS_URL'];

describe.skipIf(!dbUrl || !redisUrl)('a controller restart drains one running analysis', () => {
  let admin: Database, controller: Database, redis: Redis, directory: string;
  const connections: Database[] = [];
  const store = (() => {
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
  })();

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
    state.facts.clear();
    state.owners.clear();
    state.modes.clear();
    state.childCalls = 0;
    state.order.length = 0;
    store.written.length = 0;
    host.runBoundedChild.mockReset();
    host.confirmChildStopped.mockReset().mockResolvedValue({
      kind: 'pod',
      protocol: 'controller_child_pod_v1',
      unit: 'malm-analysis-fixture',
      pods: [],
      node_runtime_absent: true,
      workspace_absent: true,
      observed_at: new Date().toISOString(),
    });
    host.kubernetesControl.mockReset().mockImplementation((_config, request) => {
      const identity = {
        namespace: request.environment.namespace,
        name: 'trial-' + request.context_id.replaceAll('-', ''),
        uid: randomUUID(),
        disk_uid: randomUUID(),
        volume_uid: randomUUID(),
        node_name: 'fixture-node',
        node_uid: randomUUID(),
      };
      switch (request.operation) {
        case 'plan':
          return Promise.resolve({ pod: {}, disk_mib: 1024, egress: [], allow_fixture: true });
        case 'place':
        case 'observe':
          return Promise.resolve({
            state: 'ready',
            identity,
            phase: 'Running',
            image_ids: [request.environment.image],
          });
        case 'stop':
          return Promise.resolve({
            identity: request.identity,
            node_runtime_absent: true,
            observed_at: new Date().toISOString(),
          });
        case 'release':
          return Promise.resolve({
            identity: request.identity,
            acknowledgement_sha256: request.acknowledgement_sha256,
            workspace_absent: true,
            observed_at: new Date().toISOString(),
          });
        case 'capture-reviewer': {
          const captureDirectory = join(request.directory, 'reviewer-capture');
          return mkdir(captureDirectory, { recursive: true }).then(() => ({
            protocol: 'controller_reviewer_capture_v1',
            identity: request.identity,
            directory: captureDirectory,
            files: [],
            reader_stopped: true,
          }));
        }
        case 'confirm-absent':
          return Promise.resolve({ state: 'absent', workspace_absent: true });
        case 'discard-unstarted':
          return Promise.resolve({ workspace_absent: true });
        default:
          return Promise.reject(new Error('Unexpected Kubernetes operation.'));
      }
    });
  });

  const seed = async () => {
    const fixture = await analysisFixture(join(directory, randomUUID()));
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
    const artifact = 'f'.repeat(64);
    const inputSha = 'b'.repeat(64);
    await admin.execute(sql`INSERT INTO malm.analyses(
      id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,model_budget,
      settings_sha256,status,artifact_sha256,input_sha256,anchor,reserved_bytes,reserved_operations)
      VALUES(${analysisId},${fixture.org},${execution},${randomUUID()},${'d'.repeat(64)},
        ${toJsonValue(fixture.source)}::jsonb,0,${toJsonValue(fixture.source.config.agents[0])}::jsonb,false,${toJsonValue({ calls: 16, tokens: 524288 })}::jsonb,
        ${fixture.input.settings_sha256},'queued',${artifact},${inputSha},${toJsonValue(anchor)}::jsonb,4096,16)`);
    const scope = {
      org_id: fixture.org,
      evaluation_id: fixture.evaluation,
      execution_id: execution,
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
    const config = executionControllerConfigSchema.parse({
      CONTROLLER_DATABASE_URL: url,
      CONTROLLER_ID: fixture.controller,
      CONTROLLER_STATE_DIRECTORY: join(directory, 'state'),
      CONTROLLER_RUNTIME_DIRECTORY: join(directory, 'runtime'),
      CONTROLLER_RUNTIME_SHA256: artifact,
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
    return { fixture, analysisId, root, runtimeDirectory, config, artifact, inputSha };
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
  const claim = async (seeded: Seeded) => {
    const claimed = await claimAnalysis(
      controller,
      await readRow(seeded.analysisId),
      seeded.fixture.controller,
      seeded.config.CONTROLLER_RUNTIME_SHA256,
    );
    expect.assert(claimed);
    return claimed;
  };
  const grantCount = async (execution: string) =>
    Number(
      (
        await admin.execute(
          sql`SELECT count(*) AS count FROM malm.model_grants WHERE execution_id=${execution}`,
        )
      ).rows[0]?.['count'],
    );
  const placements = () =>
    host.kubernetesControl.mock.calls.filter(([, request]) => request.operation === 'place').length;
  const writeOutput = async (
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

  test('a shutdown before the analyst launches stops without a model call and resumes later', async () => {
    const seeded = await seed();
    const shutdown = new AbortController();
    host.runBoundedChild.mockImplementation(async (_config, input) => {
      state.childCalls++;
      expect(input.entry).toBe('controller-analysis.js');
      await writeOutput(analysisExecutionSchema.parse(input.invocation), 'output', 'completed');
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });

    const claimed = await claim(seeded);
    shutdown.abort();
    await expect(
      runControllerAnalysis(
        seeded.config,
        controller,
        store.object,
        claimed,
        shutdown.signal,
        shutdown.signal,
      ),
    ).resolves.toBeUndefined();

    const pending = await readRow(seeded.analysisId);
    expect({
      status: pending.status,
      message: pending.message,
      output: pending.output,
      child_calls: state.childCalls,
      stops: host.kubernetesControl.mock.calls.filter(([, request]) => request.operation === 'stop')
        .length,
      grants: await grantCount(seeded.fixture.execution),
    }).toStrictEqual({
      status: 'preparing',
      message: null,
      output: null,
      child_calls: 0,
      stops: 0,
      grants: 0,
    });

    // The next controller claims the same preparing row and finishes it normally.
    const again = await claim(seeded);
    const live = new AbortController();
    await expect(
      runControllerAnalysis(
        seeded.config,
        controller,
        store.object,
        again,
        live.signal,
        live.signal,
      ),
    ).resolves.toBeUndefined();
    const resumed = await readRow(seeded.analysisId);
    expect({
      status: resumed.status,
      message: resumed.message,
      output: resumed.output === null ? null : 'set',
      child_calls: state.childCalls,
      grants: await grantCount(seeded.fixture.execution),
      placements: placements(),
    }).toStrictEqual({
      status: 'completed',
      message: null,
      output: 'set',
      child_calls: 1,
      grants: 1,
      placements: 1,
    });
  });

  test('a shutdown before the deadline lets the analyst finish with its original launch', async () => {
    const seeded = await seed();
    const shutdown = new AbortController();
    const drain = drainControllerAnalysis(shutdown.signal, 5000);
    let announce!: () => void;
    const began = new Promise<void>((resolve) => {
      announce = resolve;
    });
    host.runBoundedChild.mockImplementation(async (_config, input, signal) => {
      state.childCalls++;
      expect(input.entry).toBe('controller-analysis.js');
      const invocation = analysisExecutionSchema.parse(input.invocation);
      expect(invocation.recovery).toBeUndefined();
      expect(signal.aborted).toBe(false);
      announce();
      // The analyst beats the drain window. The real child would only receive TERM at the
      // deadline, after which it would record an unfinished output instead.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(signal.aborted).toBe(false);
      await writeOutput(invocation, 'output', 'completed');
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });

    const claimed = await claim(seeded);
    const job = runControllerAnalysis(
      seeded.config,
      controller,
      store.object,
      claimed,
      drain.signal,
      shutdown.signal,
    );
    await began;
    shutdown.abort();
    await expect(job).resolves.toBeUndefined();
    drain.dispose();

    const row = await readRow(seeded.analysisId);
    expect({
      status: row.status,
      message: row.message,
      output: row.output === null ? null : 'set',
      released: row.released_at !== null,
      launch_requested: row.reviewer?.launch_requested,
      launch_granted: row.launch_granted_at !== null,
      child_calls: state.childCalls,
      grants: await grantCount(seeded.fixture.execution),
      placements: placements(),
    }).toStrictEqual({
      status: 'completed',
      message: null,
      output: 'set',
      released: true,
      launch_requested: true,
      launch_granted: true,
      child_calls: 1,
      grants: 1,
      placements: 1,
    });
  });

  test('the drain deadline settles without replay and keeps the restart message', async () => {
    const seeded = await seed();
    const shutdown = new AbortController();
    const drain = drainControllerAnalysis(shutdown.signal, 50);
    let announce!: () => void;
    const began = new Promise<void>((resolve) => {
      announce = resolve;
    });
    host.runBoundedChild.mockImplementation(async (_config, input, signal) => {
      state.childCalls++;
      expect(input.entry).toBe('controller-analysis.js');
      const invocation = analysisExecutionSchema.parse(input.invocation);
      expect(signal.aborted).toBe(false);
      announce();
      await new Promise<void>((resolve) => {
        const stop = () => {
          signal.removeEventListener('abort', stop);
          void writeOutput(invocation, 'output', 'cancelled').then(resolve);
        };
        if (signal.aborted) {
          stop();
        } else {
          signal.addEventListener('abort', stop, { once: true });
        }
      });
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });

    const claimed = await claim(seeded);
    const job = runControllerAnalysis(
      seeded.config,
      controller,
      store.object,
      claimed,
      drain.signal,
      shutdown.signal,
    );
    await began;
    shutdown.abort();
    await expect(job).rejects.toThrow();
    drain.dispose();

    // FOUND-208: the catch path confirms the child stopped before it reads launch.json.
    const confirmed = state.order.lastIndexOf('confirm');
    const launchRead = state.order.lastIndexOf('read:' + join(seeded.root, 'launch.json'));
    expect(confirmed).toBeGreaterThan(-1);
    expect(launchRead).toBeGreaterThan(confirmed);

    const interrupted = await readRow(seeded.analysisId);
    expect({
      status: interrupted.status,
      output: interrupted.output,
      message: interrupted.message,
      child_calls: state.childCalls,
      grants: await grantCount(seeded.fixture.execution),
    }).toStrictEqual({
      status: 'recovery_required',
      output: null,
      message: analysisRestartInterimMessage,
      child_calls: 1,
      grants: 1,
    });

    // The next controller republishes the already-recorded unfinished output; no new analyst.
    // The child recorded `cancelled` on TERM, but nobody cancelled, so it settles `error`.
    const again = await claim(seeded);
    const live = new AbortController();
    await expect(
      runControllerAnalysis(
        seeded.config,
        controller,
        store.object,
        again,
        live.signal,
        live.signal,
      ),
    ).resolves.toBeUndefined();
    const settled = await readRow(seeded.analysisId);
    expect({
      status: settled.status,
      message: settled.message,
      output: settled.output === null ? null : 'set',
      child_calls: state.childCalls,
      grants: await grantCount(seeded.fixture.execution),
    }).toStrictEqual({
      status: 'error',
      message: analysisRestartMessage(again),
      output: 'set',
      child_calls: 1,
      grants: 1,
    });
    expect(settled.message).toBe(
      'Interrupted by a platform restart before the analyst finished. Resubmitting is safe: ' +
        `malm analysis start --evaluation ${again.evaluation_id} --execution ${again.execution_id}` +
        `${'kind' in again.source ? ' --source ready' : ''} --yes (use --dry-run instead of --yes to preview first).`,
    );
  });

  test('a normal analyst failure recovers without the restart message', async () => {
    const seeded = await seed();
    host.runBoundedChild.mockImplementation(() => {
      state.childCalls++;
      // The analyst failed before writing output; the first controller's catch settles
      // `recovery_required` on the same row.
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    });

    const live = new AbortController();
    const claimed = await claim(seeded);
    await expect(
      runControllerAnalysis(
        seeded.config,
        controller,
        store.object,
        claimed,
        live.signal,
        live.signal,
      ),
    ).rejects.toThrow();
    const failed = await readRow(seeded.analysisId);
    expect({
      status: failed.status,
      output: failed.output,
      message: failed.message,
      grants: await grantCount(seeded.fixture.execution),
    }).toStrictEqual({
      status: 'recovery_required',
      output: null,
      message: 'Original reviewer output needs recovery; no model replay is authorized.',
      grants: 1,
    });
    // The scheduler must keep offering this ordinary recovery row; a direct claim would hide
    // the queue filter that previously dropped it.
    const pending = await pendingAnalyses(controller, seeded.fixture.controller);
    expect(pending.map((row) => row.id)).toContain(seeded.analysisId);

    host.runBoundedChild.mockImplementation(async (_config, input) => {
      state.childCalls++;
      const invocation = analysisExecutionSchema.parse(input.invocation);
      expect(invocation.recovery).toBeDefined();
      await writeOutput(invocation, 'recovered-fixture/report', 'error');
      // The same exit record as the failed attempt: the controller fact stays immutable.
      return { code: 0, stdout: '', stderr: '' };
    });
    const again = await claim(seeded);
    await expect(
      runControllerAnalysis(
        seeded.config,
        controller,
        store.object,
        again,
        live.signal,
        live.signal,
      ),
    ).resolves.toBeUndefined();
    const settled = await readRow(seeded.analysisId);
    expect({
      status: settled.status,
      message: settled.message,
      child_calls: state.childCalls,
      grants: await grantCount(seeded.fixture.execution),
    }).toStrictEqual({
      status: 'error',
      message: null,
      child_calls: 2,
      grants: 1,
    });
  });

  test('a controller cut off from its analyst recovers with the restart message', async () => {
    const seeded = await seed();
    host.runBoundedChild.mockImplementation(() => {
      state.childCalls++;
      // The analyst failed before writing output, and the process never ran its catch.
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    });

    const live = new AbortController();
    const claimed = await claim(seeded);
    await expect(
      runControllerAnalysis(
        seeded.config,
        controller,
        store.object,
        claimed,
        live.signal,
        live.signal,
      ),
    ).rejects.toThrow();
    // A SIGKILL, OOM or crash leaves the row `running` with its reviewer launched; the
    // previous process never settled it. Model that durable state for the next controller.
    await admin.execute(
      sql`UPDATE malm.analyses SET status='running', message=NULL, finished_at=NULL WHERE id=${seeded.analysisId}`,
    );
    state.facts.delete(join(seeded.root, 'runtime-exit.json'));

    host.runBoundedChild.mockImplementation(async (_config, input) => {
      state.childCalls++;
      const invocation = analysisExecutionSchema.parse(input.invocation);
      expect(invocation.recovery).toBeDefined();
      await writeOutput(invocation, 'recovered-fixture/report', 'error');
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });
    const again = await claim(seeded);
    await expect(
      runControllerAnalysis(
        seeded.config,
        controller,
        store.object,
        again,
        live.signal,
        live.signal,
      ),
    ).resolves.toBeUndefined();
    const settled = await readRow(seeded.analysisId);
    expect({
      status: settled.status,
      message: settled.message,
      child_calls: state.childCalls,
      grants: await grantCount(seeded.fixture.execution),
    }).toStrictEqual({
      status: 'error',
      message: analysisRestartMessage(again),
      child_calls: 2,
      grants: 1,
    });
  });

  test('a cut-off controller that already recorded its output keeps the restart message', async () => {
    const seeded = await seed();
    const shutdown = new AbortController();
    const drain = drainControllerAnalysis(shutdown.signal, 50);
    let announce!: () => void;
    const began = new Promise<void>((resolve) => {
      announce = resolve;
    });
    host.runBoundedChild.mockImplementation(async (_config, input, signal) => {
      state.childCalls++;
      const invocation = analysisExecutionSchema.parse(input.invocation);
      announce();
      await new Promise<void>((resolve) => {
        const stop = () => {
          signal.removeEventListener('abort', stop);
          void writeOutput(invocation, 'output', 'cancelled').then(resolve);
        };
        if (signal.aborted) {
          stop();
        } else {
          signal.addEventListener('abort', stop, { once: true });
        }
      });
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });

    const claimed = await claim(seeded);
    const job = runControllerAnalysis(
      seeded.config,
      controller,
      store.object,
      claimed,
      drain.signal,
      shutdown.signal,
    );
    await began;
    shutdown.abort();
    await expect(job).rejects.toThrow();
    drain.dispose();
    // The analyst recorded its unfinished output on TERM, but the controller died before its
    // catch: the row is still `running` and no second child exists.
    await admin.execute(
      sql`UPDATE malm.analyses SET status='running', message=NULL, finished_at=NULL WHERE id=${seeded.analysisId}`,
    );
    state.facts.delete(join(seeded.root, 'runtime-exit.json'));

    const again = await claim(seeded);
    const live = new AbortController();
    await expect(
      runControllerAnalysis(
        seeded.config,
        controller,
        store.object,
        again,
        live.signal,
        live.signal,
      ),
    ).resolves.toBeUndefined();
    const settled = await readRow(seeded.analysisId);
    expect({
      status: settled.status,
      message: settled.message,
      output: settled.output === null ? null : 'set',
      child_calls: state.childCalls,
      grants: await grantCount(seeded.fixture.execution),
    }).toStrictEqual({
      status: 'error',
      message: analysisRestartMessage(again),
      output: 'set',
      child_calls: 1,
      grants: 1,
    });
  });

  test('cancellation during the drain stops the analyst and settles cancelled', async () => {
    const seeded = await seed();
    const shutdown = new AbortController();
    const drain = drainControllerAnalysis(shutdown.signal, 60_000);
    let announce!: () => void;
    const began = new Promise<void>((resolve) => {
      announce = resolve;
    });
    host.runBoundedChild.mockImplementation(async (_config, input, signal) => {
      state.childCalls++;
      expect(input.entry).toBe('controller-analysis.js');
      const invocation = analysisExecutionSchema.parse(input.invocation);
      announce();
      await new Promise<void>((resolve) => {
        const stop = () => {
          signal.removeEventListener('abort', stop);
          void writeOutput(invocation, 'output', 'cancelled').then(resolve);
        };
        if (signal.aborted) {
          stop();
        } else {
          signal.addEventListener('abort', stop, { once: true });
        }
      });
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });

    const claimed = await claim(seeded);
    const startedAt = Date.now();
    const job = runControllerAnalysis(
      seeded.config,
      controller,
      store.object,
      claimed,
      drain.signal,
      shutdown.signal,
    );
    await began;
    shutdown.abort();
    await admin.execute(
      sql`UPDATE malm.analyses SET cancel_requested_at=clock_timestamp() WHERE id=${seeded.analysisId}`,
    );
    await expect(job).resolves.toBeUndefined();
    drain.dispose();

    const row = await readRow(seeded.analysisId);
    expect({
      status: row.status,
      message: row.message,
      child_calls: state.childCalls,
      grants: await grantCount(seeded.fixture.execution),
      stopped_before_deadline: Date.now() - startedAt < 30_000,
    }).toStrictEqual({
      status: 'cancelled',
      message: null,
      child_calls: 1,
      grants: 1,
      stopped_before_deadline: true,
    });
  });
});
