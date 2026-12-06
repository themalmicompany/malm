import { afterAll, beforeAll, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { mtestEvalConfigSchema, type EvalConfig } from '@malm/eval-contracts';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { claimTrialAttempt } from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { executionControllerConfigSchema } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import type { ExecutionControllerConfig } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import { observeBeforeLaunch } from '../../apps/api/src/evals/executions/controller/observation-lifecycle.ts';
import { connectionCipher } from '../../apps/api/src/connections/encryption.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

const facts = vi.hoisted(() => ({ store: new Map<string, string>(), root: '' }));
const host = vi.hoisted(
  (): {
    runBoundedChild: Mock<
      (config: unknown, input: { invocation: { issue_id: string } }) => Promise<unknown>
    >;
    pinnedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
    retainedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
    resolvePublicDestination: Mock<(...args: unknown[]) => Promise<unknown>>;
  } => ({
    runBoundedChild: vi.fn(),
    pinnedControllerRuntime: vi.fn(),
    retainedControllerRuntime: vi.fn(),
    resolvePublicDestination: vi.fn(),
  }),
);

vi.mock('../../apps/api/src/evals/executions/controller/state.ts', () => ({
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = facts.store.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    facts.store.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = facts.store.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = facts.store.get(path);
    if (text === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
}));
vi.mock('../../apps/api/src/evals/executions/controller/runtime/child.ts', () => ({
  runBoundedChild: host.runBoundedChild,
}));
// The fact store is virtual; only the controller state tree is listed from it.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    readdir: (path: string) => {
      if (facts.root && path.startsWith(facts.root)) {
        return Promise.resolve(
          [...facts.store.keys()]
            .filter((entry) => entry.startsWith(path + '/'))
            .map((entry) => entry.slice(path.length + 1))
            .filter((entry) => !entry.includes('/')),
        );
      }
      return actual.readdir(path);
    },
  };
});
vi.mock('../../apps/api/src/evals/executions/controller/release.ts', () => ({
  pinnedControllerRuntime: host.pinnedControllerRuntime,
  retainedControllerRuntime: host.retainedControllerRuntime,
}));
vi.mock('@malm/http-client/public-destination', () => ({
  resolvePublicDestination: host.resolvePublicDestination,
}));

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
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
const issueFor = (index: number) =>
  '08b9022e-c2a9-4777-9673-02fd3179' + (0xca57 + index).toString(16);
const readerConnectionId = '83000000-0000-4000-8000-000000000001';
const readerConnection = {
  kind: 'connection',
  name: 'mtest-linear-reader',
  field: 'read_token',
  id: readerConnectionId,
  revision: 1,
};
const otherOrg = '82000000-0000-4000-8000-000000000009';
const otherReaderConnectionId = '83000000-0000-4000-8000-000000000002';
const otherReaderConnection = {
  kind: 'connection',
  name: 'other-linear-reader',
  field: 'read_token',
  id: otherReaderConnectionId,
  revision: 1,
};
const rotationConnectionId = '83000000-0000-4000-8000-000000000003';
const rotationConnection = {
  kind: 'connection',
  name: 'rotating-linear-reader',
  field: 'read_token',
  id: rotationConnectionId,
  revision: 1,
};
const readerToken = 'fixture-linear-read-token-0123456789';
const cipher = connectionCipher({ active: 'test', keys: { test: 'ab'.repeat(32) } });

const observedConfig = (declaring = true, readConnection = readerConnection): EvalConfig => {
  const allocations = config.agents.flatMap((_agent, coding_agent_index) =>
    Array.from({ length: config.settings.repetitions }, (_repeat, index) => ({
      agent_index: coding_agent_index,
      repetition: index + 1,
      issue_id: issueFor(coding_agent_index * config.settings.repetitions + index),
    })),
  );
  const scenarios = config.scenarios.map((scenario, index) =>
    declaring && index === 0
      ? {
          ...scenario,
          observation: {
            kind: 'linear_mtest_update' as const,
            read_connection: readConnection,
            allocations,
          },
        }
      : scenario,
  );
  return mtestEvalConfigSchema.parse({ ...config, evaluation_id: evaluation, scenarios });
};

describe.skipIf(!dbUrl)('controller observation lifecycle on actual isolated PostgreSQL', () => {
  let admin: Database;
  let controller: Database;
  let controllerRuntime: ExecutionControllerConfig;
  let stateDirectory: string;
  const connections: Database[] = [];

  const seed = async (declaring = true, frozenOverride?: EvalConfig) => {
    const execution = randomUUID();
    const request = randomUUID();
    const frozen = frozenOverride ?? observedConfig(declaring);
    const selection = [
      {
        trial_id: trialId,
        scenario_id: frozen.scenarios[0]?.id ?? 'scenario-0',
        coding_agent_index: 0,
        repetition: 1,
        attempt: 1,
      },
    ];
    const work = {
      action: 'execute',
      action_revision: 1,
      request_id: request,
      request_hash: 'a'.repeat(64),
      state: 'queued',
      requested_by: { kind: 'api-key', id: 'fixture-key' },
      requested_at: new Date().toISOString(),
    };
    await admin.execute(sql`INSERT INTO malm.executions
      (id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,is_materialized,created_by_kind,created_by_id)
      VALUES (${execution}::uuid,${org}::uuid,${evaluation}::uuid,${JSON.stringify(frozen)}::jsonb,
        ${JSON.stringify({ key: 'inputs/fixture', sha256: 'c'.repeat(64), bytes: 100, revision: 1 })}::jsonb,
        ${JSON.stringify({ manifest: null, trials: selection })}::jsonb,'queued',${request}::uuid,true,'api-key','fixture-key')`);
    await admin.execute(sql`INSERT INTO malm.execution_requests
      (id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES (${request}::uuid,${execution}::uuid,${org}::uuid,'submit',
        ${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${'a'.repeat(64)})`);
    await admin.execute(sql`INSERT INTO malm.execution_states(execution_id,org_id,preparation)
      VALUES (${execution}::uuid,${org}::uuid,${toJsonValue(preparedCandidate)}::jsonb)`);
    await admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget) VALUES (${org}::uuid,${execution}::uuid,${trialId},1,${request}::uuid,${'a'.repeat(64)},0,0,1,'queued','{"calls":0,"tokens":0}'::jsonb)`,
    );
    return {
      org_id: org,
      execution_id: execution,
      trial_id: trialId,
      attempt: 1,
      request_id: request,
      controller_id: randomUUID(),
    };
  };

  beforeAll(async () => {
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('kubernetes-observation');
    url = suiteDatabase.url;
    admin = openDatabase(url);
    connections.push(admin);
    expect((await admin.execute(sql`SELECT to_regnamespace('malm') AS schema`)).rows).toStrictEqual(
      [{ schema: null }],
    );
    await ensureApiRole(admin);
    await migrate(url);
    for (const role of ['malm_controller', 'malm_api']) {
      await admin.execute(
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'observation-integration-fixture'`,
      );
    }
    const target = new URL(url);
    target.username = 'malm_controller';
    target.password = 'observation-integration-fixture';
    controller = openDatabase(target.toString());
    connections.push(controller);
    await enrollOrganization(admin, org);
    const encrypted = cipher.encrypt(
      JSON.stringify({ values: { read_token: readerToken }, history: [] }),
      org,
      readerConnectionId,
      1,
    );
    await admin.execute(
      sql`INSERT INTO malm.connections(org_id,id,revision,name,kind,auth,destinations,status,encrypted_token,key_id) VALUES (${org},${readerConnectionId},1,${readerConnection.name},'static',${JSON.stringify({ type: 'static', fields: ['read_token'] })}::jsonb,${JSON.stringify(['https://api.linear.app'])}::jsonb,'active',${encrypted.encrypted_token},${encrypted.key_id})`,
    );
    await enrollOrganization(admin, otherOrg);
    for (const [other, owner] of [
      [otherReaderConnection, otherOrg],
      [rotationConnection, org],
    ] as const) {
      const sealed = cipher.encrypt(
        JSON.stringify({ values: { read_token: readerToken }, history: [] }),
        owner,
        other.id,
        other.revision,
      );
      await admin.execute(
        sql`INSERT INTO malm.connections(org_id,id,revision,name,kind,auth,destinations,status,encrypted_token,key_id) VALUES (${owner},${other.id},${other.revision},${other.name},'static',${JSON.stringify({ type: 'static', fields: ['read_token'] })}::jsonb,${JSON.stringify(['https://api.linear.app'])}::jsonb,'active',${sealed.encrypted_token},${sealed.key_id})`,
      );
    }
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify(observedConfig())}::jsonb,'api-key','fixture-key')`,
    );
    stateDirectory = await mkdtemp(join(tmpdir(), 'malm-observation-state-'));
    facts.root = stateDirectory;
    const keysFile = join(stateDirectory, 'connection-keys.json');
    await writeFile(keysFile, JSON.stringify({ active: 'test', keys: { test: 'ab'.repeat(32) } }), {
      mode: 0o600,
    });
    await chmod(keysFile, 0o600);
    controllerRuntime = executionControllerConfigSchema.parse({
      CONTROLLER_STATE_DIRECTORY: stateDirectory,
      CONTROLLER_ID: '62000000-0000-4000-8000-000000000001',
      CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
      CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
      CONTROLLER_RUNTIME_SHA256: artifact,
      CONTROLLER_PYTHON: '/usr/bin/python3',
      CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
      CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
      CONTROLLER_KUBECONFIG: '/private/kubeconfig',
      CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
      CONTROLLER_CHILD_HOME: '/private/home',
      CONTROLLER_REHEARSAL: '1',
      CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
      CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
      CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
      CONNECTION_KEYS_FILE: keysFile,
      CONTROLLER_ADMISSION_ENABLED: '0',
      S3_ENDPOINT: 'http://127.0.0.1:8333',
      S3_REGION: 'test',
      S3_BUCKET: 'test',
      S3_ACCESS_KEY_ID: 'fixture-access-key',
      S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
    });
    host.retainedControllerRuntime.mockResolvedValue(controllerRuntime);
    host.pinnedControllerRuntime.mockResolvedValue({
      runtime: controllerRuntime,
      manifest: {
        node: '22.23.5',
        files: { 'dist/linear-inspector.js': { sha256: 'b'.repeat(64), bytes: 1 } },
      },
    });
    host.resolvePublicDestination.mockResolvedValue({ address: '1.1.1.1', family: 4 });
    host.runBoundedChild.mockImplementation((_config, input) =>
      Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          protocol: 'linear_mtest_snapshot_v1',
          query_version: 'found62_mtest_snapshot_v1',
          document_sha256: '81bcad570808683178c43955a7c19425cf49cb0899ece2a77d125b74e5640705',
          observed_at: new Date().toISOString(),
          issue: {
            id: input.invocation.issue_id,
            identifier: 'MTEST-1',
            title: 'Synthetic MTEST-1',
            description: null,
            priority: 2,
            archivedAt: null,
            createdAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-01T00:00:00.000Z',
            state: null,
            assignee: null,
            team: { id: '8066a00e-557a-4129-a436-f8ad34403d71', key: 'MTEST' },
            project: {
              id: '41a87a92-1d03-4d04-ba96-1972e9a877e7',
              name: '[TEST ONLY] Malm Evaluation Sandbox',
            },
            labels: [],
          },
        }),
        stderr: '',
      }),
    );
  }, 60000);

  beforeEach(() => {
    host.runBoundedChild.mockClear();
  });

  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.$client.end()));
    await suiteDatabase?.drop();
    if (stateDirectory) {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  const own = async (declaring = true, frozenOverride?: EvalConfig) => {
    const claim = await seed(declaring, frozenOverride);
    const scope = await claimTrialAttempt(controller, claim);
    expect.assert(scope);
    return scope;
  };

  const workFor = (scope: { execution_id: string }, declared = observedConfig()) => ({
    evaluation_id: scope.execution_id,
    input_manifest: {
      key: 'inputs/fixture',
      sha256: 'c'.repeat(64),
      bytes: 100,
      revision: 1,
    },
    config: declared,
    attempt: {
      trial_id: trialId,
      scenario_id: declared.scenarios[0]?.id ?? 'scenario-0',
      coding_agent_index: 0,
      repetition: 1,
      attempt: 1,
      execution_id: scope.execution_id,
      status: 'queued' as const,
    },
  });

  test('the baseline reads the frozen issue before launch and reuses its receipt', async () => {
    const scope = await own();
    const directory = join(stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const frozen = observedConfig();
    const frozenScenario = frozen.scenarios[0];
    const allocation =
      frozenScenario && 'observation' in frozenScenario
        ? frozenScenario.observation?.allocations[0]
        : undefined;
    expect.assert(allocation);

    const first = await observeBeforeLaunch(
      controllerRuntime,
      controller,
      scope,
      directory,
      new AbortController().signal,
    );
    expect(first).toMatchObject({
      phase: 'before',
      generation: 1,
      issue_id: allocation.issue_id,
      source_sha256: 'c'.repeat(64),
      config_sha256: canonicalJson(toJsonValue(frozen)).hash,
      artifact_sha256: artifact,
    });
    expect(host.runBoundedChild).toHaveBeenCalledTimes(1);

    const second = await observeBeforeLaunch(
      controllerRuntime,
      controller,
      scope,
      directory,
      new AbortController().signal,
    );
    expect(second).toStrictEqual(first);
    expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  });

  test('a scenario without the block issues no read and writes no fact', async () => {
    const scope = await own(false);
    const directory = join(stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const before = facts.store.size;

    expect(
      await observeBeforeLaunch(
        controllerRuntime,
        controller,
        scope,
        directory,
        new AbortController().signal,
      ),
    ).toBeNull();
    expect(facts.store.size).toBe(before);
    expect(host.runBoundedChild).not.toHaveBeenCalled();
  });

  test('a stale controller epoch is refused before any Linear read', async () => {
    const scope = await own();
    const directory = join(stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');

    await expect(
      observeBeforeLaunch(
        controllerRuntime,
        controller,
        { ...scope, controller_epoch: scope.controller_epoch + 1 },
        directory,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'TRIAL_SCOPE_STALE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
  });

  test('another org’s connection id is unavailable through the real scoped read', async () => {
    const frozen = observedConfig(true, otherReaderConnection);
    const scope = await own(true, frozen);
    const directory = join(stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const written = facts.store.size;

    await expect(
      observeBeforeLaunch(
        controllerRuntime,
        controller,
        scope,
        directory,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
    expect(facts.store.size).toBe(written);
  });

  test('an attempt whose controller or epoch changed is unavailable before any read', async () => {
    const scope = await own();
    const directory = join(stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const work = workFor(scope);

    for (const stale of [
      { ...scope, controller_id: randomUUID() },
      { ...scope, controller_epoch: scope.controller_epoch + 1 },
    ]) {
      facts.store.clear();
      host.runBoundedChild.mockClear();
      await expect(
        observeBeforeLaunch(
          controllerRuntime,
          controller,
          stale,
          directory,
          new AbortController().signal,
          work,
        ),
      ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
      expect(host.runBoundedChild).not.toHaveBeenCalled();
      expect(facts.store.size).toBe(0);
    }
  });

  test('an observer connection shared with an env reference is unavailable', async () => {
    const declared = observedConfig();
    const shared = mtestEvalConfigSchema.parse({
      ...declared,
      env: {
        ...declared.env,
        OBSERVER_TOKEN: {
          kind: 'connection',
          name: readerConnection.name,
          field: 'read_token',
          id: readerConnection.id,
          revision: readerConnection.revision,
        },
      },
    });
    const scope = await own(true, shared);
    const directory = join(stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const written = facts.store.size;

    await expect(
      observeBeforeLaunch(
        controllerRuntime,
        controller,
        scope,
        directory,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
    expect(facts.store.size).toBe(written);
  });

  test('a pinned observer version rotated out of active is unavailable', async () => {
    const scope = await own(true, observedConfig(true, rotationConnection));
    const directory = join(stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const written = facts.store.size;
    const sealed = cipher.encrypt(
      JSON.stringify({ values: { read_token: readerToken }, history: [] }),
      org,
      rotationConnectionId,
      2,
    );
    // A connection keeps one row; a rotation bumps its revision, so the pinned
    // revision is no longer found.
    await admin.execute(
      sql`UPDATE malm.connections SET revision=2,encrypted_token=${sealed.encrypted_token},key_id=${sealed.key_id} WHERE org_id=${org} AND id=${rotationConnectionId}`,
    );

    await expect(
      observeBeforeLaunch(
        controllerRuntime,
        controller,
        scope,
        directory,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
    expect(facts.store.size).toBe(written);
  });
});
