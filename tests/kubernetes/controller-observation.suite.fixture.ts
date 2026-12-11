import { afterAll, beforeAll, beforeEach, expect } from 'vitest';
// Registers the host mocks, so it loads before any controller module.
import { facts, host } from './controller-observation.host.fixture.ts';
import { v4 as randomUUID } from 'uuid';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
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
import { connectionCipher } from '../../apps/api/src/connections/encryption.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import {
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
export const org = '82000000-0000-4000-8000-000000000001';
const evaluation = '82000000-0000-4000-8000-000000000002';
const trialId = 'scenario-0-coding-agent-0-repeat-1';
export const artifact = 'b'.repeat(64);
const resources = {
  concurrency: 1,
  cpu_millis: 1000,
  memory_mib: 3072,
  disk_mib: 16384,
  pids: 256,
  timeout_seconds: 120,
};
const issueFor = (index: number) =>
  '08b9022e-c2a9-4777-9673-02fd3179' + (0xca57 + index).toString(16);
const readerConnectionId = '83000000-0000-4000-8000-000000000001';
export const readerConnection = {
  kind: 'connection',
  name: 'mtest-linear-reader',
  field: 'read_token',
  id: readerConnectionId,
  revision: 1,
};
const otherOrg = '82000000-0000-4000-8000-000000000009';
const otherReaderConnectionId = '83000000-0000-4000-8000-000000000002';
export const otherReaderConnection = {
  kind: 'connection',
  name: 'other-linear-reader',
  field: 'read_token',
  id: otherReaderConnectionId,
  revision: 1,
};
export const rotationConnectionId = '83000000-0000-4000-8000-000000000003';
export const rotationConnection = {
  kind: 'connection',
  name: 'rotating-linear-reader',
  field: 'read_token',
  id: rotationConnectionId,
  revision: 1,
};
export const readerToken = 'fixture-linear-read-token-0123456789';
export const cipher = connectionCipher({ active: 'test', keys: { test: 'ab'.repeat(32) } });

export const observedConfig = (declaring = true, readConnection = readerConnection): EvalConfig => {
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

class ObservationSuite {
  declare admin: Database;
  declare controller: Database;
  declare controllerRuntime: ExecutionControllerConfig;
  declare stateDirectory: string;
}

/**
 * Registers the hooks of an observation suite inside the calling describe block and returns the
 * databases and controller configuration they fill in.
 */
export const useObservationSuite = () => {
  const suite = new ObservationSuite();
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
    await suite.admin.execute(sql`INSERT INTO malm.executions
      (id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,is_materialized,created_by_kind,created_by_id)
      VALUES (${execution}::uuid,${org}::uuid,${evaluation}::uuid,${JSON.stringify(frozen)}::jsonb,
        ${JSON.stringify({ key: 'inputs/fixture', sha256: 'c'.repeat(64), bytes: 100, revision: 1 })}::jsonb,
        ${JSON.stringify({ manifest: null, trials: selection })}::jsonb,'queued',${request}::uuid,true,'api-key','fixture-key')`);
    await suite.admin.execute(sql`INSERT INTO malm.execution_requests
      (id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES (${request}::uuid,${execution}::uuid,${org}::uuid,'submit',
        ${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${'a'.repeat(64)})`);
    await suite.admin.execute(sql`INSERT INTO malm.execution_states(execution_id,org_id,preparation)
      VALUES (${execution}::uuid,${org}::uuid,${toJsonValue(preparedCandidate)}::jsonb)`);
    await suite.admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status) VALUES (${org}::uuid,${execution}::uuid,${trialId},1,${request}::uuid,${'a'.repeat(64)},0,0,1,'queued')`,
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
    suite.admin = openDatabase(url);
    connections.push(suite.admin);
    expect(
      (await suite.admin.execute(sql`SELECT to_regnamespace('malm') AS schema`)).rows,
    ).toStrictEqual([{ schema: null }]);
    await ensureApiRole(suite.admin);
    await migrate(url);
    for (const role of ['malm_controller', 'malm_api']) {
      await suite.admin.execute(
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'observation-integration-fixture'`,
      );
    }
    const target = new URL(url);
    target.username = 'malm_controller';
    target.password = 'observation-integration-fixture';
    suite.controller = openDatabase(target.toString());
    connections.push(suite.controller);
    await enrollOrganization(suite.admin, org);
    const encrypted = cipher.encrypt(
      JSON.stringify({ values: { read_token: readerToken }, history: [] }),
      org,
      readerConnectionId,
      1,
    );
    await suite.admin.execute(
      sql`INSERT INTO malm.connections(org_id,id,revision,name,use,kind,auth,destinations,status,encrypted_token,key_id) VALUES (${org},${readerConnectionId},1,${readerConnection.name},'trial','static',${JSON.stringify({ type: 'static', fields: ['read_token'] })}::jsonb,${JSON.stringify(['https://api.linear.app'])}::jsonb,'active',${encrypted.encrypted_token},${encrypted.key_id})`,
    );
    await enrollOrganization(suite.admin, otherOrg);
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
      await suite.admin.execute(
        sql`INSERT INTO malm.connections(org_id,id,revision,name,use,kind,auth,destinations,status,encrypted_token,key_id) VALUES (${owner},${other.id},${other.revision},${other.name},'trial','static',${JSON.stringify({ type: 'static', fields: ['read_token'] })}::jsonb,${JSON.stringify(['https://api.linear.app'])}::jsonb,'active',${sealed.encrypted_token},${sealed.key_id})`,
      );
    }
    await suite.admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify(observedConfig())}::jsonb,'api-key','fixture-key')`,
    );
    suite.stateDirectory = await mkdtemp(join(tmpdir(), 'malm-observation-state-'));
    facts.root = suite.stateDirectory;
    const keysFile = join(suite.stateDirectory, 'connection-keys.json');
    await writeFile(keysFile, JSON.stringify({ active: 'test', keys: { test: 'ab'.repeat(32) } }), {
      mode: 0o600,
    });
    await chmod(keysFile, 0o600);
    suite.controllerRuntime = executionControllerConfigSchema.parse({
      CONTROLLER_STATE_DIRECTORY: suite.stateDirectory,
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
    host.retainedControllerRuntime.mockResolvedValue(suite.controllerRuntime);
    host.pinnedControllerRuntime.mockResolvedValue({
      runtime: suite.controllerRuntime,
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
    if (suite.stateDirectory) {
      await rm(suite.stateDirectory, { recursive: true, force: true });
    }
  });

  const own = async (declaring = true, frozenOverride?: EvalConfig) => {
    const claim = await seed(declaring, frozenOverride);
    const scope = await claimTrialAttempt(suite.controller, claim);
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

  return { suite, own, workFor };
};
