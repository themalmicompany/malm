import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { mtestEvalConfigSchema, type EvalConfig } from '@malm/eval-contracts';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { readControllerSavedWork } from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import { enqueueAutomaticTrialAction } from '../../apps/api/src/evals/executions/controller/capture/receipts.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
const org = '83000000-0000-4000-8000-000000000001';
const evaluation = '83000000-0000-4000-8000-000000000002';
const controller = '83000000-0000-4000-8000-000000000003';
const trialId = 'scenario-0-coding-agent-0-repeat-1';
const artifact = 'b'.repeat(64);
const source = 'c'.repeat(64);
const checkpoint = { key: 'captures/fixture/manifest.json', sha256: 'e'.repeat(64), bytes: 10 };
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

const observedConfig = (declaring = true): EvalConfig => {
  const allocations = config.agents.flatMap((_agent, coding_agent_index) =>
    Array.from({ length: config.settings.repetitions }, (_repeat, index) => ({
      agent_index: coding_agent_index,
      repetition: index + 1,
      issue_id: issueFor(coding_agent_index * config.settings.repetitions + index),
    })),
  );
  const scenarios = config.scenarios.map((scenario, index) =>
    index === 0
      ? {
          ...scenario,
          observation: {
            kind: 'linear_mtest_update' as const,
            read_connection: {
              kind: 'connection',
              name: 'mtest-linear-read',
              field: 'read_token',
              id: '70000000-0000-4000-8000-000000000001',
              revision: 1,
            },
            allocations,
          },
          requirements: declaring
            ? [
                ...(scenario.requirements ?? []),
                { id: 'protected-fields', kind: 'linear-observation' as const },
              ]
            : (scenario.requirements ?? []),
        }
      : scenario,
  );
  return mtestEvalConfigSchema.parse({ ...config, evaluation_id: evaluation, scenarios });
};

const captureFor = (pending: boolean) => ({
  protocol: 'trial_capture_state_v1',
  state: 'applied',
  reserved_bytes: 0,
  reserved_operations: 0,
  manifest: {
    release_hash: artifact,
    config_sha256: 'd'.repeat(64),
    input_sha256: source,
    redaction_checked: true,
    attempts: [
      {
        judge_state: { path: 'judgments/fixture/state.json', sha256: 'f'.repeat(64) },
      },
    ],
  },
  sha256: checkpoint.sha256,
  completed: [],
  active: null,
  verified: checkpoint,
  release_receipt_pending: pending,
  stop_proof: {
    identity: podIdentity(),
    node_runtime_absent: true,
    observed_at: new Date(Date.now() - 2000).toISOString(),
  },
  release_proof: {
    identity: podIdentity(),
    acknowledgement_sha256: checkpoint.sha256,
    workspace_absent: true,
    observed_at: new Date(Date.now() - 1000).toISOString(),
  },
});

const podIdentity = () => ({
  namespace: 'malm-trials',
  name: 'trial-' + 'f'.repeat(32),
  uid: 'pod-uid',
  disk_uid: 'disk-uid',
});

describe.skipIf(!dbUrl)('observation grading admission on actual isolated PostgreSQL', () => {
  let admin: Database;
  let controllerDb: Database;
  const connections: Database[] = [];

  const seed = async (input: { declaring?: boolean; pending?: boolean }) => {
    const execution = randomUUID();
    const request = randomUUID();
    const frozen = observedConfig(input.declaring !== false);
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
      request_hash: source,
      state: 'started',
      requested_by: { kind: 'api-key', id: 'fixture-key' },
      requested_at: new Date().toISOString(),
    };
    await admin.execute(sql`INSERT INTO malm.executions
      (id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,is_materialized,created_by_kind,created_by_id)
      VALUES (${execution}::uuid,${org}::uuid,${evaluation}::uuid,${JSON.stringify(frozen)}::jsonb,
        ${JSON.stringify({ key: 'inputs/fixture', sha256: source, bytes: 100, revision: 1 })}::jsonb,
        ${JSON.stringify({ manifest: null, trials: selection })}::jsonb,'finalizing',${request}::uuid,true,'api-key','fixture-key')`);
    await admin.execute(sql`INSERT INTO malm.execution_requests
      (id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES (${request}::uuid,${execution}::uuid,${org}::uuid,'submit',
        ${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${source})`);
    await admin.execute(sql`INSERT INTO malm.execution_states(execution_id,org_id,preparation)
      VALUES (${execution}::uuid,${org}::uuid,${toJsonValue(preparedCandidate)}::jsonb)`);
    await admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget,controller_id,controller_epoch,lease_expires_at,checkpoint,capture,released_at,retention_state) VALUES (${org}::uuid,${execution}::uuid,${trialId},1,${request}::uuid,${source},0,0,1,'completed','{"calls":0,"tokens":0}'::jsonb,${controller},1,${new Date(Date.now() + 60000).toISOString()},${JSON.stringify(checkpoint)}::jsonb,${JSON.stringify(captureFor(input.pending ?? false))}::jsonb,${new Date().toISOString()},'released')`,
    );
    const scope = {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: execution,
      request_id: request,
      controller_id: controller,
      controller_epoch: 1,
      trial_id: trialId,
      attempt: 1,
    };
    await controllerDb.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('malm.org_id', ${org}, true)`);
      await enqueueAutomaticTrialAction(tx, scope);
    });
    return { execution, request };
  };

  beforeAll(async () => {
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('kubernetes-grading');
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
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'observation-grading-fixture'`,
      );
    }
    const target = new URL(url);
    target.username = 'malm_controller';
    target.password = 'observation-grading-fixture';
    controllerDb = openDatabase(target.toString());
    connections.push(controllerDb);
    await enrollOrganization(admin, org, 'Observation grading fixture');
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify(observedConfig())}::jsonb,'api-key','fixture-key')`,
    );
  }, 60000);

  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.$client.end()));
    await suiteDatabase?.drop();
  });

  test('a declaring scenario with zero reviews enqueues a grade-only automatic row', async () => {
    const { execution } = await seed({});

    const row = await admin.execute(
      sql`SELECT trial_id,state,automatic_action,model_budget FROM malm.trial_actions WHERE execution_id=${execution}`,
    );
    expect(row.rows).toStrictEqual([
      {
        trial_id: trialId,
        state: 'queued',
        automatic_action: null,
        model_budget: { calls: 0, tokens: 0 },
      },
    ]);
  });

  test('a scenario without the requirement is not enqueued', async () => {
    const { execution } = await seed({ declaring: false });

    const row = await admin.execute(
      sql`SELECT trial_id FROM malm.trial_actions WHERE execution_id=${execution}`,
    );
    expect(row.rows).toStrictEqual([]);
  });

  test('an unacknowledged release is not enqueued', async () => {
    const { execution } = await seed({ pending: true });

    const row = await admin.execute(
      sql`SELECT trial_id FROM malm.trial_actions WHERE execution_id=${execution}`,
    );
    expect(row.rows).toStrictEqual([]);
  });

  test('the saved action reports a grade-only row without a reviewer', async () => {
    const { execution, request } = await seed({});
    const action = {
      protocol: 'controller_execution_action_v1',
      phase: 'saved',
      state: 'claimed',
      scope: {
        org_id: org,
        evaluation_id: evaluation,
        execution_id: execution,
        request_id: request,
        controller_id: controller,
        action_revision: 1,
      },
      automatic_trial_id: trialId,
      artifact_sha256: artifact,
      resources,
      saved: { active: false },
      lease_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    await admin.execute(
      sql`UPDATE malm.trial_actions SET automatic_action=${JSON.stringify(action)}::jsonb WHERE execution_id=${execution} AND trial_id=${trialId}`,
    );

    const work = await readControllerSavedWork(
      controllerDb,
      {
        org_id: org,
        evaluation_id: evaluation,
        execution_id: execution,
        request_id: request,
        controller_id: controller,
        action_revision: 1,
      },
      trialId,
    );

    expect(work.judging).toStrictEqual(false);
    expect(work.trials.map((trial) => trial.trial_id)).toStrictEqual([trialId]);
    expect(canonicalJson(toJsonValue(work.config)).hash).toStrictEqual(
      canonicalJson(toJsonValue(observedConfig())).hash,
    );
  });
});
