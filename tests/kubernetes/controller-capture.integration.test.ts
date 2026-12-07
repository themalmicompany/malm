import { afterAll, beforeAll, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { createObjectStore } from '../../packages/object-storage/src/objects.ts';
import { canonicalJson, toJsonValue, ObjectStoreError } from '@malm/contracts';
import {
  controllerComputeWorkspace,
  controllerTrialCheckpointSchema,
  executionSchema,
  nativeCheckpointLimits,
  runRecordSchema,
  trialRecordSchema,
} from '@malm/eval-contracts';
import type { ControllerScope, controllerCaptureInvocationSchema } from '@malm/eval-contracts';
import {
  claimTrialAttempt,
  grantTrialStart,
  holdTrialFinalization,
  pinTrialLaunch,
  recordTrialPod,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import {
  finishTrialCaptureVerification,
  releaseCapturedTrial,
  reserveTrialCaptureVerification,
} from '../../apps/api/src/evals/executions/controller/capture/plans.ts';
import { trialCaptureStateSchema } from '../../apps/api/src/evals/executions/controller/capture/trial-capture.schema.ts';
import { trialCaptureKey } from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import type * as CaptureFiles from '../../apps/api/src/evals/executions/controller/capture/files.ts';
import {
  captureVault,
  takeCaptureCustody,
} from '../../apps/api/src/evals/executions/controller/capture/files.ts';
import { computeName } from '../../apps/api/src/evals/executions/controller/runtime/compute-placement.ts';
import {
  candidate as preparedCandidate,
  config as frozenConfig,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import {
  executionControllerConfigSchema,
  type ExecutionControllerConfig,
} from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import { controllerAttemptDirectory } from '../../apps/api/src/evals/executions/controller/runtime.ts';
import { controllerRuntimeLocation } from '../../apps/api/src/evals/executions/controller/runtime/paths.ts';
import { captureControllerAttempt } from '../../apps/api/src/evals/executions/controller/capture/main.ts';
import { resumeControllerRelease } from '../../apps/api/src/evals/executions/controller/capture/release.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

type CaptureInvocation = ReturnType<typeof controllerCaptureInvocationSchema.parse>;

const host = vi.hoisted(
  (): {
    facts: Map<string, string>;
    stateRoot: string;
    vaultDirectory: string;
    reclaimed: Set<string>;
    tamper: string | undefined;
    storeFailure: string | undefined;
    runDirectory: string;
    computeSpool: string;
    download: Mock<(...args: unknown[]) => Promise<unknown>>;
    releaseCompute: Mock<(...args: unknown[]) => Promise<unknown>>;
    runBoundedChild: Mock<
      (
        config: ExecutionControllerConfig,
        input: { unit: string; directory: string; entry: string; invocation: CaptureInvocation },
        signal: AbortSignal,
      ) => Promise<{ code: number | null; stdout: string; stderr: string }>
    >;
    kubernetesControl: Mock<
      (config: ExecutionControllerConfig, request: Record<string, unknown>) => Promise<unknown>
    >;
    observeAfterRelease: Mock<(...args: unknown[]) => Promise<unknown>>;
  } => ({
    facts: new Map<string, string>(),
    stateRoot: '',
    vaultDirectory: '',
    reclaimed: new Set<string>(),
    tamper: undefined,
    storeFailure: undefined,
    runDirectory: '',
    computeSpool: '',
    download: vi.fn(),
    releaseCompute: vi.fn(),
    runBoundedChild: vi.fn(),
    kubernetesControl: vi.fn(),
    observeAfterRelease: vi.fn(),
  }),
);

vi.mock('../../apps/api/src/evals/executions/controller/state.ts', () => ({
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = host.facts.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    host.facts.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = host.facts.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = host.facts.get(path);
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
    chown: () => Promise.resolve(),
    lchown: (path: string, uid: number) => {
      if (uid === 0) {
        host.reclaimed.add(path);
      } else {
        host.reclaimed.delete(path);
      }
      return Promise.resolve();
    },
    // Linux refuses to rename a directory whose own mode forbids the `..` update, so a
    // non-root host needs temporary owner write permission with the sealed mode restored.
    rename: async (from: string, to: string) => {
      const info = await actual.lstat(from);
      if (process.getuid?.() === 0 || !info.isDirectory()) {
        return actual.rename(from, to);
      }
      const mode = info.mode & 0o7777;
      await actual.chmod(from, mode | 0o200);
      try {
        await actual.rename(from, to);
      } catch (error) {
        await actual.chmod(from, mode);
        throw error;
      }
      await actual.chmod(to, mode);
    },
    lstat: async (path: string) => {
      const info = await actual.lstat(path);
      if (host.stateRoot && path.startsWith(host.stateRoot)) {
        Object.defineProperty(info, 'uid', {
          value: host.reclaimed.has(path) || path === host.vaultDirectory ? 0 : 2000,
        });
      }
      return info;
    },
  };
});
vi.mock('../../apps/api/src/evals/executions/controller/capture/compute-download.ts', () => ({
  downloadComputeCapture: host.download,
}));
vi.mock(
  '../../apps/api/src/evals/executions/controller/runtime/compute-lifecycle.ts',
  async (original) => ({
    ...(await original<object>()),
    releaseSettledComputeGroup: host.releaseCompute,
  }),
);
vi.mock('../../apps/api/src/evals/executions/controller/runtime/child.ts', () => ({
  runBoundedChild: host.runBoundedChild,
}));
vi.mock('../../apps/api/src/evals/executions/controller/control.ts', () => ({
  kubernetesControl: host.kubernetesControl,
  controllerKubectl: vi.fn(),
}));
vi.mock('../../apps/api/src/evals/executions/controller/capture/files.ts', async (original) => {
  const actual = await original<typeof CaptureFiles>();
  const fs = await import('node:fs/promises');
  const { constants } = await import('node:fs');
  const paths = await import('node:path');
  const { inputPathSchema } = await import('@malm/eval-contracts');
  const descriptorRelative = await fs.access('/proc/self/fd').then(
    () => true,
    () => false,
  );
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  return {
    ...actual,
    ...(descriptorRelative
      ? {}
      : {
          // This host has no /proc/self/fd; validate and walk the same path without descriptor-relative lookups.
          openCaptureFile: async (directory: string, path: string, bytes: number) => {
            inputPathSchema.parse(path.startsWith('files/') ? path.slice('files/'.length) : path);
            if (paths.resolve(directory) !== directory) {
              throw new Error('Capture directory must be an absolute normalized path.');
            }
            const parts = [...directory.split('/').filter(Boolean), ...path.split('/')];
            const name = parts.pop();
            if (!name) {
              throw new Error('Capture file name is missing.');
            }
            let parentPath = '/';
            let parent = await fs.open(parentPath, directoryFlags);
            try {
              for (const part of parts) {
                const next = await fs.open(paths.join(parentPath, part), directoryFlags);
                await parent.close();
                parent = next;
                parentPath = paths.join(parentPath, part);
              }
              const file = await fs.open(
                paths.join(parentPath, name),
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
              );
              try {
                const info = await file.stat();
                if (!info.isFile() || info.nlink !== 1 || info.size !== bytes) {
                  throw new Error('Capture file differs from its declared inventory.');
                }
                return file;
              } catch (error) {
                await file.close();
                throw error;
              }
            } finally {
              await parent.close();
            }
          },
        }),
  };
});
vi.mock('../../apps/api/src/evals/executions/controller/model.ts', () => ({
  readControllerCaptureSecrets: () => Promise.resolve({ grant: undefined, durable: [] }),
}));
vi.mock('../../apps/api/src/evals/executions/controller/observation-lifecycle.ts', () => ({
  observeAfterRelease: host.observeAfterRelease,
}));

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
const bucket = 'test';
const org = '82000000-0000-4000-8000-000000000001';
const evaluation = '82000000-0000-4000-8000-000000000002';
const trialId = 'scenario-0-coding-agent-0-repeat-1';
const artifact = 'b'.repeat(64);
const resources = {
  concurrency: 1,
  cpu_millis: 1000,
  memory_mib: 3072,
  disk_mib: 16384,
  pids: 256,
  timeout_seconds: 120,
  model_calls: 16,
  model_tokens: 524288,
};
const frozen = { ...frozenConfig, evaluation_id: evaluation };
const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const recordPath = `trials/${trialId}/attempts/1/trial.json`;
const makeWritable = async (path: string): Promise<void> => {
  await chmod(path, 0o700).catch(() => undefined);
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await makeWritable(join(path, entry.name));
    }
  }
};

describe.skipIf(!dbUrl)('controller capture from files to object storage', () => {
  let admin: Database, controller: Database;
  const connections: Database[] = [];
  let directory: string | undefined;
  let config: ExecutionControllerConfig;
  let store: ReturnType<typeof createObjectStore>;
  let closeServer: (() => Promise<void>) | undefined;

  const startFakeS3 = async () => {
    const objects = new Map<string, Buffer>();
    const server = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      const key = decodeURIComponent(path.slice(bucket.length + 2));
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        if (request.method === 'PUT') {
          if (host.storeFailure && key.includes(host.storeFailure)) {
            host.storeFailure = undefined;
            response.writeHead(500, { 'content-type': 'application/xml' });
            response.end('<Error><Code>InternalError</Code><Message>fixture</Message></Error>');
            return;
          }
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
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Fake S3 did not bind a TCP port.');
    }
    const endpoint = `http://127.0.0.1:${String(address.port)}`;
    const fake = createObjectStore({
      endpoint,
      region: 'test',
      accessKeyId: 'test',
      secretAccessKey: 'test',
    });
    return {
      store: fake,
      endpoint,
      close: async () => {
        fake.close();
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

  beforeAll(async () => {
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('kubernetes-capture');
    url = suiteDatabase.url;
    // The controller bounds its socket path, so the state root must stay short on every host.
    directory = await mkdtemp(join(await realpath('/tmp'), 'malm283-'));
    host.stateRoot = join(directory, 'state');
    const fake = await startFakeS3();
    store = fake.store;
    closeServer = fake.close;
    config = executionControllerConfigSchema.parse({
      CONTROLLER_DATABASE_URL: url,
      CONTROLLER_ID: '82000000-0000-4000-8000-000000000003',
      CONTROLLER_STATE_DIRECTORY: host.stateRoot,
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
      CONTROLLER_ADMISSION_ENABLED: '0',
      S3_ENDPOINT: fake.endpoint,
      S3_REGION: 'test',
      S3_BUCKET: bucket,
      S3_ACCESS_KEY_ID: 'fixture-access-key',
      S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
    });
    admin = openDatabase(url);
    connections.push(admin);
    await ensureApiRole(admin);
    await migrate(url);
    await enrollOrganization(admin, org, 'Capture fixture');
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation},${org},${toJsonValue(frozen)}::jsonb,'api-key','fixture-key') ON CONFLICT (id) DO NOTHING`,
    );
    await admin.execute(
      sql`ALTER ROLE malm_controller LOGIN PASSWORD 'capture-integration-fixture'`,
    );
    const target = new URL(url);
    target.username = 'malm_controller';
    target.password = 'capture-integration-fixture';
    controller = openDatabase(target.toString());
    connections.push(controller);
  }, 60000);

  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.$client.end()));
    await suiteDatabase?.drop();
    if (closeServer) {
      await closeServer();
    }
    if (directory) {
      await makeWritable(directory);
      await rm(directory, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    host.facts.clear();
    host.reclaimed.clear();
    host.vaultDirectory = '';
    host.tamper = undefined;
    host.storeFailure = undefined;
    host.releaseCompute.mockReset().mockResolvedValue(null);
    // Stands in for the kubectl export: move the compute spool into controller custody.
    host.download.mockReset().mockImplementation(async (...args: unknown[]) => {
      const root = String(args[3]);
      const bytes = await readFile(join(host.computeSpool, 'manifest.json')).catch(() => null);
      if (!bytes) {
        return null;
      }
      const manifest = controllerTrialCheckpointSchema.parse(JSON.parse(bytes.toString('utf8')));
      const staged = join(await captureVault(root), 'export');
      await cp(host.computeSpool, staged, { recursive: true });
      await chmod(staged, 0o500);
      host.reclaimed.add(staged);
      return {
        protocol: 'controller_capture_v1',
        directory: await takeCaptureCustody(root, staged, 0),
        manifest,
        sha256: canonicalJson(toJsonValue(manifest)).hash,
      };
    });
    host.kubernetesControl.mockReset().mockImplementation((_config, request) =>
      Promise.resolve({
        identity: request['identity'],
        node_runtime_absent: true,
        observed_at: new Date().toISOString(),
      }),
    );
    host.observeAfterRelease.mockReset().mockResolvedValue(null);
    host.runBoundedChild
      .mockReset()
      .mockImplementation(async (_config, input: { invocation: CaptureInvocation }) => {
        const collection = input.invocation.collection;
        const spool = host.computeSpool;
        const record = `trials/${collection.identity.trial_id}/attempts/${String(collection.identity.attempt)}/trial.json`;
        const files = [];
        for (const path of ['execution.json', record]) {
          const source = await readFile(join(host.runDirectory, path));
          const stored =
            host.tamper === path
              ? Buffer.from(source.map((byte, index) => (index === 0 ? byte ^ 0xff : byte)))
              : source;
          await mkdir(dirname(join(spool, 'files', path)), { recursive: true, mode: 0o700 });
          await writeFile(join(spool, 'files', path), stored);
          files.push({ path, bytes: source.byteLength, sha256: sha256(source) });
        }
        const manifest = controllerTrialCheckpointSchema.parse({
          ...collection.identity,
          attempts: [
            {
              trial_id: collection.identity.trial_id,
              attempt: collection.identity.attempt,
              status: collection.identity.status,
              record,
              grade: null,
              recovery: { status: 'not_started', envelope: null, missing: [] },
            },
          ],
          files,
        });
        const encoded = canonicalJson(toJsonValue(manifest));
        await writeFile(join(spool, 'manifest.json'), encoded.bytes);
        await chmod(spool, 0o500);
        return {
          code: 0,
          stdout: JSON.stringify({
            protocol: 'controller_capture_v1',
            directory: collection.spool_directory,
            manifest,
            sha256: encoded.hash,
          }),
          stderr: '',
        };
      });
  });

  const seed = async (cancelRunning?: (execution: string) => Promise<void>) => {
    const execution = randomUUID();
    const request = randomUUID();
    const work = {
      action: 'execute',
      action_revision: 1,
      request_id: request,
      request_hash: 'a'.repeat(64),
      state: 'queued',
      requested_by: { kind: 'api-key', id: 'fixture-key' },
      requested_at: new Date().toISOString(),
    };
    const selected = [
      {
        trial_id: trialId,
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition: 1,
        attempt: 1,
      },
    ];
    await admin.execute(
      sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,created_by_kind,created_by_id) VALUES (${execution},${org},${evaluation},${toJsonValue(frozen)}::jsonb,${toJsonValue({ key: 'inputs/fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,${JSON.stringify({ manifest: null, trials: selected })}::jsonb,'queued',${request},'api-key','fixture-key')`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${request},${execution},${org},'submit',${toJsonValue(work)}::jsonb,${toJsonValue(resources)}::jsonb,${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_states(execution_id,org_id) VALUES (${execution},${org})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget) VALUES (${org},${execution},${trialId},1,${request},${'a'.repeat(64)},0,0,1,'queued','{"calls":0,"tokens":0}'::jsonb)`,
    );
    const scope = await claimTrialAttempt(controller, {
      org_id: org,
      execution_id: execution,
      trial_id: trialId,
      attempt: 1,
      request_id: request,
      controller_id: config.CONTROLLER_ID,
    });
    expect.assert(scope);
    expect(scope).toStrictEqual({
      org_id: org,
      execution_id: execution,
      trial_id: trialId,
      attempt: 1,
      request_id: request,
      controller_id: config.CONTROLLER_ID,
      controller_epoch: 1,
    });
    await admin.execute(
      sql`UPDATE malm.execution_states SET preparation=${toJsonValue(preparedCandidate)}::jsonb WHERE org_id=${org} AND execution_id=${scope.execution_id}`,
    );
    const launch = {
      protocol: 'kubernetes_attempt_v1' as const,
      intent_id: randomUUID(),
      pod_name: 'trial-' + randomUUID().replaceAll('-', ''),
      namespace: 'malm-rehearsal',
      image: 'registry.invalid/fixture@sha256:' + 'a'.repeat(64),
      artifact_sha256: artifact,
      pod_spec_sha256: 'c'.repeat(64),
      created_at: new Date().toISOString(),
    };
    await pinTrialLaunch(controller, scope, launch);
    const identity = {
      namespace: launch.namespace,
      name: launch.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
      node_name: 'malm-k3s-a',
      node_uid: randomUUID(),
      volume_uid: randomUUID(),
    };
    await recordTrialPod(controller, scope, identity);
    await grantTrialStart(controller, scope, identity);
    await cancelRunning?.(execution);
    const status = cancelRunning ? 'cancelled' : 'failed';
    const proof = {
      identity,
      node_runtime_absent: true as const,
      observed_at: new Date().toISOString(),
    };
    await holdTrialFinalization(controller, scope, proof);

    const root = controllerAttemptDirectory(config, scope);
    const runtime = controllerRuntimeLocation(config.CONTROLLER_STATE_DIRECTORY, scope);
    const run = join(runtime.directory, 'run');
    host.vaultDirectory = join(root, 'capture');
    host.runDirectory = run;
    host.computeSpool = join(runtime.directory, 'compute-spool');
    await mkdir(run, { recursive: true, mode: 0o700 });
    const runRecord = runRecordSchema.parse({
      schema_version: '0.2.0',
      execution_id: scope.execution_id,
      evaluation_id: evaluation,
      status,
      created_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      config: frozen,
      grading_policy: 'independent-v1',
      candidate: preparedCandidate,
      trials: [
        {
          trial_id: trialId,
          scenario_id: 'scenario-0',
          coding_agent_index: 0,
          repetition: 1,
        },
      ],
      selected_trial_ids: [trialId],
      harbor_directory: '/harbor/run',
    });
    const trialRecord = trialRecordSchema.parse({
      trial_id: trialId,
      execution_id: scope.execution_id,
      attempt: 1,
      scenario_id: 'scenario-0',
      coding_agent_index: 0,
      repetition: 1,
      status,
    });
    const executionBytes = canonicalJson(toJsonValue(runRecord)).bytes;
    const recordBytes = canonicalJson(toJsonValue(trialRecord)).bytes;
    await writeFile(join(run, 'execution.json'), executionBytes);
    await mkdir(dirname(join(run, recordPath)), { recursive: true, mode: 0o700 });
    await writeFile(join(run, recordPath), recordBytes);

    host.facts.set(
      join(root, 'launch-intent.json'),
      JSON.stringify({
        scope,
        intent: launch,
        operation: {
          protocol: 'controller_kubernetes_v1',
          operation: 'stop',
          directory: root,
          context_id: randomUUID(),
          environment: {
            kubeconfig: '/private/kubeconfig',
            namespace: 'malm-trials',
            image: launch.image,
            allow_fixture: true,
          },
          scope,
          intent_id: launch.intent_id,
        },
      }),
    );
    host.facts.set(
      join(root, 'outcome.json'),
      JSON.stringify({
        scope,
        result: {
          execution_id: scope.execution_id,
          status,
          resources: {
            memory_max: '1G',
            swap_max: '0',
            pids_max: '64',
            cpu_max: '1',
            memory_peak: '512M',
          },
        },
        proof,
        directory: join(controllerComputeWorkspace, 'run'),
      }),
    );
    host.facts.set(
      join(root, 'runtime-exit.json'),
      JSON.stringify({ scope, code: 1, stdout: '', stderr: '' }),
    );
    host.facts.set(
      join(root, 'runtime-requested.json'),
      JSON.stringify({
        scope,
        unit: runtime.unit,
        artifact_sha256: artifact,
        runtime_directory: runtime.directory,
        compute_name: computeName(config, scope),
      }),
    );
    host.facts.set(
      join(
        config.CONTROLLER_STATE_DIRECTORY,
        'compute',
        computeName(config, scope),
        'placement.json',
      ),
      JSON.stringify({
        name: computeName(config, scope),
        namespace: 'malm-rehearsal',
        image: config.CONTROLLER_COMPUTE_IMAGE,
        intent_id: randomUUID(),
        placement: {
          pod_uid: randomUUID(),
          claim_uid: randomUUID(),
          volume_uid: identity.volume_uid,
          volume_name: 'runtime-volume',
          node_name: identity.node_name,
          node_uid: identity.node_uid,
          artifact_sha256: artifact,
        },
      }),
    );
    return {
      scope,
      launch,
      identity,
      proof,
      root,
      run,
      files: [
        {
          path: 'execution.json',
          bytes: executionBytes.byteLength,
          sha256: sha256(executionBytes),
        },
        { path: recordPath, bytes: recordBytes.byteLength, sha256: sha256(recordBytes) },
      ],
    };
  };

  const capture = (scope: ControllerScope) =>
    captureControllerAttempt(config, controller, store, scope, new AbortController().signal);

  const expectTransfers = (entries: { index: number; transfer_id: string }[]) => {
    expect(entries.map((entry) => entry.index)).toStrictEqual([0, 1]);
    expect(new Set(entries.map((entry) => entry.transfer_id)).size).toBe(2);
    for (const entry of entries) {
      expect(entry.transfer_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      );
    }
  };

  const captureRow = async (scope: ControllerScope) => {
    const row = (
      await admin.execute(
        sql`SELECT capture,status,retention_state,checkpoint FROM malm.attempts WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
      )
    ).rows[0];
    return {
      capture: trialCaptureStateSchema.parse(row?.['capture']),
      status: row?.['status'],
      retention_state: row?.['retention_state'],
      checkpoint: row?.['checkpoint'],
    };
  };

  const expireCaptureTransfer = async (scope: ControllerScope) => {
    const { rows } = await admin.execute(
      sql`UPDATE malm.attempts SET capture=jsonb_set(capture,'{active,expires_at}',to_jsonb(${Date.now() - 1000}::bigint)) WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} RETURNING attempt AS attempt`,
    );
    expect(rows).toStrictEqual([{ attempt: scope.attempt }]);
  };

  type Seeded = Awaited<ReturnType<typeof seed>>;

  const expectedCapture = (seeded: Seeded) => {
    const manifest = controllerTrialCheckpointSchema.parse({
      ...seeded.scope,
      protocol: 'trial_capture_v1',
      owner_epoch: seeded.scope.controller_epoch,
      schema_version: 1,
      evaluation_id: evaluation,
      action_revision: 1,
      sequence: 1,
      status: 'failed',
      config_sha256: canonicalJson(toJsonValue(frozen)).hash,
      preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
      input_sha256: 'a'.repeat(64),
      release_hash: artifact,
      attempts: [
        {
          trial_id: seeded.scope.trial_id,
          attempt: seeded.scope.attempt,
          status: 'failed',
          record: recordPath,
          grade: null,
          recovery: { status: 'not_started', envelope: null, missing: [] },
        },
      ],
      files: seeded.files,
    });
    const hash = canonicalJson(toJsonValue(manifest)).hash;
    return {
      manifest,
      hash,
      reference: {
        key: trialCaptureKey(manifest, hash),
        bytes: canonicalJson(toJsonValue(manifest)).bytes.byteLength,
        sha256: hash,
      },
      outcome: {
        manifest_sha256: hash,
        trial_id: seeded.scope.trial_id,
        attempt: seeded.scope.attempt,
        grade_sha256: null,
        verdict: 'incomplete' as const,
      },
    };
  };

  const uploadingCapture = (
    seeded: Seeded,
    state: {
      completed: { index: number; transfer_id: string }[];
      active: {
        id: string;
        kind: 'file' | 'verify';
        index: number | null;
        expires_at: number;
      } | null;
    },
  ) => {
    const expected = expectedCapture(seeded);
    return {
      protocol: 'trial_capture_state_v1' as const,
      state: 'uploading' as const,
      reserved_bytes: 0,
      reserved_operations: 0,
      manifest: expected.manifest,
      sha256: expected.hash,
      completed: state.completed,
      active: state.active,
      verified: null,
      stop_proof: seeded.proof,
      release_proof: null,
    };
  };

  const appliedCapture = (
    seeded: Seeded,
    state: { completed: { index: number; transfer_id: string }[] },
  ) => {
    const expected = expectedCapture(seeded);
    return {
      protocol: 'trial_capture_state_v1' as const,
      state: 'applied' as const,
      reserved_bytes: 0,
      reserved_operations: 0,
      manifest: expected.manifest,
      sha256: expected.hash,
      completed: state.completed,
      active: null,
      verified: expected.reference,
      outcome: expected.outcome,
      stop_proof: seeded.proof,
      release_proof: null,
    };
  };

  test('collects, verifies, uploads and applies one sealed trial capture', async () => {
    const seeded = await seed();
    const scope = seeded.scope;
    const applied = await capture(scope);
    const expected = appliedCapture(seeded, {
      completed: applied.completed.map(({ index, transfer_id }) => ({ index, transfer_id })),
    });
    expect(applied).toStrictEqual(expected);
    expectTransfers(applied.completed);

    const row = {
      capture: expected,
      status: 'failed',
      retention_state: 'captured',
      checkpoint: expected.verified,
    };
    expect(await captureRow(scope)).toStrictEqual(row);
    const fileBytes = expected.manifest.files.reduce((sum, file) => sum + file.bytes, 0);
    expect(
      (
        await admin.execute(
          sql`SELECT uploaded_bytes AS worker_uploaded_bytes,upload_operations AS worker_upload_operations FROM malm.execution_states WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`,
        )
      ).rows,
    ).toStrictEqual([
      {
        worker_uploaded_bytes: String(fileBytes * 2 + nativeCheckpointLimits.metadata),
        // Each file reservation charges 2 operations, and verification charges 8 per file plus 130.
        worker_upload_operations:
          expected.manifest.files.length * 2 + 8 * expected.manifest.files.length + 130,
      },
    ]);
    expect(
      [...host.facts.keys()]
        // Compute placement facts live outside the attempt tree.
        .filter((path) => !path.startsWith(join(host.stateRoot, 'compute') + '/'))
        .map((path) => path.slice(join(host.stateRoot, 'runs', scope.execution_id).length + 1))
        .sort(),
    ).toStrictEqual([
      `${trialId}/1/capture-acknowledged.json`,
      `${trialId}/1/capture-collected.json`,
      `${trialId}/1/capture-requested.json`,
      `${trialId}/1/capture-verified.json`,
      `${trialId}/1/launch-intent.json`,
      `${trialId}/1/outcome.json`,
      `${trialId}/1/runtime-exit.json`,
      `${trialId}/1/runtime-requested.json`,
    ]);
    expect(host.download).toHaveBeenCalledTimes(1);

    // A retry of an applied capture is idempotent and adds no transfer or object.
    const retried = await capture(scope);
    expect(retried).toStrictEqual(expected);
    expect(await captureRow(scope)).toStrictEqual(row);
    expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  });

  test('one changed byte fails the upload hash without applying or committing the checkpoint', async () => {
    const seeded = await seed();
    const { scope, run } = seeded;
    host.tamper = 'execution.json';

    let failure: unknown;
    try {
      await capture(scope);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ObjectStoreError);
    expect(failure).toMatchObject({ code: 'object_hash_mismatch' });

    expect(await captureRow(scope)).toStrictEqual({
      capture: uploadingCapture(seeded, { completed: [], active: null }),
      status: 'finalizing',
      retention_state: 'held',
      checkpoint: null,
    });

    // The sealed inventory is repaired in place; the retry resumes the same plan.
    const sealed = join(
      host.stateRoot,
      'runs',
      scope.execution_id,
      trialId,
      '1',
      'capture',
      'sealed',
    );
    // Custody preserves the collector's read-only seal; the test reopens it only to tamper.
    expect((await stat(sealed)).mode & 0o777).toBe(0o500);
    await chmod(sealed, 0o700);
    await writeFile(
      join(sealed, 'files', 'execution.json'),
      await readFile(join(run, 'execution.json')),
    );
    host.tamper = undefined;
    const applied = await capture(scope);
    const expected = appliedCapture(seeded, {
      completed: applied.completed.map(({ index, transfer_id }) => ({ index, transfer_id })),
    });
    expect(applied).toStrictEqual(expected);
    expectTransfers(applied.completed);
    expect(await captureRow(scope)).toStrictEqual({
      capture: expected,
      status: 'failed',
      retention_state: 'captured',
      checkpoint: expected.verified,
    });
  });

  test('an expired transfer cannot finish and the capture takes over without a partial apply', async () => {
    const seeded = await seed();
    const { scope } = seeded;
    host.storeFailure = '/trial-checkpoints/';

    await expect(capture(scope)).rejects.toMatchObject({ code: 'object_store_unavailable' });
    const interrupted = await captureRow(scope);
    const completed = interrupted.capture.completed;
    const active = interrupted.capture.active;
    expect.assert(active);
    expect(active.kind).toBe('verify');
    const verifyTransfer = {
      id: active.id,
      kind: 'verify' as const,
      index: null,
      expires_at: active.expires_at,
    };
    expectTransfers(completed);
    expect(interrupted).toStrictEqual({
      capture: uploadingCapture(seeded, { completed, active: verifyTransfer }),
      status: 'finalizing',
      retention_state: 'held',
      checkpoint: null,
    });
    const expected = expectedCapture(seeded);

    await expireCaptureTransfer(scope);
    const takeover = await reserveTrialCaptureVerification(controller, scope, expected.hash);
    expect.assert(takeover);
    expect(takeover.transfer.id).not.toBe(active.id);
    const takeoverTransfer = {
      id: takeover.transfer.id,
      kind: 'verify' as const,
      index: null,
      expires_at: takeover.transfer.expires_at,
    };
    await expect(
      finishTrialCaptureVerification(
        controller,
        scope,
        expected.hash,
        active.id,
        expected.reference,
      ),
    ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
    expect(await captureRow(scope)).toStrictEqual({
      capture: uploadingCapture(seeded, { completed, active: takeoverTransfer }),
      status: 'finalizing',
      retention_state: 'held',
      checkpoint: null,
    });

    await expireCaptureTransfer(scope);
    const applied = await capture(scope);
    // The takeover reuses the transfers that already finished before the interruption.
    const appliedExpected = appliedCapture(seeded, { completed });
    expect(applied).toStrictEqual(appliedExpected);
    expect(await captureRow(scope)).toStrictEqual({
      capture: appliedExpected,
      status: 'failed',
      retention_state: 'captured',
      checkpoint: appliedExpected.verified,
    });
    expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  });

  test('HTTP cancel stops a running trial and exposes the released execution as cancelled', async () => {
    expect.assert(url);
    const apiUrl = new URL(url);
    apiUrl.username = 'malm_api';
    apiUrl.password = 'capture-api-integration-fixture';
    await admin.execute(sql`ALTER ROLE malm_api LOGIN PASSWORD 'capture-api-integration-fixture'`);
    const api = openDatabase(apiUrl.toString());
    connections.push(api);
    const apiKey = 'malm_capture-fixture-key';
    const servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      storage: { store, bucket },
      verifyBuiltInApiKey: (secret) =>
        secret === apiKey
          ? Promise.resolve({ actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org })
          : Promise.reject(new Error('Unknown fixture key.')),
    });
    try {
      const origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
      const request = async (execution: string, method: 'GET' | 'POST' = 'GET') => {
        const path = `/v1/orgs/${org}/executions/${execution}`;
        const response = await fetch(origin + path + (method === 'POST' ? '/cancel' : ''), {
          method,
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5000),
        });
        const body = await response.text();
        expect(response.status, body).toBe(200);
        return executionSchema.parse(JSON.parse(body));
      };
      const { scope, identity } = await seed(async (execution) => {
        const running = await request(execution);
        expect(running.status).toBe('running');
        expect(running.cancel_requested_at).toBeNull();
        expect(running.progress).toMatchObject({ total: 1, running: 1, cancelled: 0 });

        const stopping = await request(execution, 'POST');
        expect(stopping.status).toBe('stopping');
        expect(stopping.cancel_requested_at).toBeTruthy();
      });

      const applied = await capture(scope);
      expect.assert(applied.sha256);
      expect((await request(scope.execution_id)).status).toBe('stopping');
      const released = await releaseCapturedTrial(controller, scope, {
        identity,
        acknowledgement_sha256: applied.sha256,
        workspace_absent: true,
        observed_at: new Date().toISOString(),
      });
      expect(released.capture.release_proof).toMatchObject({ identity, workspace_absent: true });

      const cancelled = await request(scope.execution_id);
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.progress).toMatchObject({ total: 1, running: 0, cancelled: 1, retained: 0 });
      expect(await captureRow(scope)).toStrictEqual({
        capture: released.capture,
        status: 'cancelled',
        retention_state: 'released',
        checkpoint: applied.verified,
      });
    } finally {
      await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
      await servers.telemetry.shutdown();
    }
  });

  test.each([
    { cancelRequested: true, expected: 'cancelled' },
    { cancelRequested: false, expected: 'unknown' },
  ])(
    'a lost runtime ends $expected when cancel requested is $cancelRequested',
    async ({ cancelRequested, expected }) => {
      const { scope, identity } = await seed();
      if (cancelRequested) {
        await admin.execute(
          sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE org_id=${org} AND id=${scope.execution_id}`,
        );
      }
      // The runtime is lost: the attempt is held as interrupted before its capture applies.
      await admin.execute(
        sql`UPDATE malm.attempts SET failure=NULL,status='running' WHERE org_id=${org} AND execution_id=${scope.execution_id}`,
      );
      await holdTrialFinalization(
        controller,
        scope,
        { identity, node_runtime_absent: true, observed_at: new Date().toISOString() },
        true,
      );
      const applied = await capture(scope);
      expect.assert(applied.sha256);
      await releaseCapturedTrial(controller, scope, {
        identity,
        acknowledgement_sha256: applied.sha256,
        workspace_absent: true,
        observed_at: new Date().toISOString(),
      });
      expect((await captureRow(scope)).status).toBe(expected);
    },
  );

  test('release observes only a pending receipt and acknowledges after the observation', async () => {
    const seeded = await seed();
    const { scope, identity, root } = seeded;
    const applied = await capture(scope);
    const expected = appliedCapture(seeded, {
      completed: applied.completed.map(({ index, transfer_id }) => ({ index, transfer_id })),
    });
    expect(applied).toStrictEqual(expected);
    const proof = {
      identity,
      acknowledgement_sha256: expected.sha256,
      workspace_absent: true as const,
      observed_at: new Date().toISOString(),
    };
    await releaseCapturedTrial(controller, scope, proof);
    const released = { ...expected, release_proof: proof, release_receipt_pending: false };
    const pendingRelease = { ...released, release_receipt_pending: true };
    const releaseFacts = (base: string) =>
      [...host.facts.keys()]
        .filter((path) => path.startsWith(base + '/'))
        .map((path) => path.slice(base.length + 1))
        .filter((path) => /^(?:disk|capture)-released\.json$/u.test(path))
        .sort();
    const pending = async () =>
      (
        await admin.execute(
          sql`SELECT capture->>'release_receipt_pending' AS pending,retention_state FROM malm.attempts WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
        )
      ).rows[0];
    expect(await pending()).toStrictEqual({ pending: 'true', retention_state: 'released' });
    expect(releaseFacts(root)).toStrictEqual([]);

    let observedFacts: string[] = [];
    host.observeAfterRelease.mockImplementationOnce(() => {
      // Both local release facts must be durable before the observation can run.
      observedFacts = releaseFacts(root);
      return Promise.reject(new Error('LINEAR_OBSERVATION_UNRESOLVED'));
    });
    const signal = new AbortController().signal;
    await expect(resumeControllerRelease(config, controller, store, scope, signal)).rejects.toThrow(
      'LINEAR_OBSERVATION_UNRESOLVED',
    );
    expect(observedFacts).toStrictEqual(['capture-released.json', 'disk-released.json']);
    expect(host.observeAfterRelease.mock.calls[0]).toStrictEqual([
      config,
      controller,
      scope,
      { capture: pendingRelease, proof, status: 'failed' },
      root,
      signal,
    ]);
    expect(await pending()).toStrictEqual({ pending: 'true', retention_state: 'released' });
    expect(host.observeAfterRelease).toHaveBeenCalledTimes(1);

    expect(
      await resumeControllerRelease(config, controller, store, scope, new AbortController().signal),
    ).toStrictEqual({ capture: released, status: 'failed' });
    expect(await pending()).toStrictEqual({ pending: 'false', retention_state: 'released' });
    expect(host.observeAfterRelease).toHaveBeenCalledTimes(2);

    host.observeAfterRelease.mockClear();
    const factsBefore = [...host.facts.entries()];
    expect(
      await resumeControllerRelease(config, controller, store, scope, new AbortController().signal),
    ).toStrictEqual({ capture: released, status: 'failed' });
    expect(host.observeAfterRelease).not.toHaveBeenCalled();
    expect([...host.facts.entries()]).toStrictEqual(factsBefore);
    expect(await pending()).toStrictEqual({ pending: 'false', retention_state: 'released' });

    host.observeAfterRelease.mockClear();
    const other = await seed();
    expect(
      await resumeControllerRelease(
        config,
        controller,
        store,
        other.scope,
        new AbortController().signal,
      ),
    ).toBeNull();
    expect(host.observeAfterRelease).not.toHaveBeenCalled();
    expect(releaseFacts(other.root)).toStrictEqual([]);
  });
});
