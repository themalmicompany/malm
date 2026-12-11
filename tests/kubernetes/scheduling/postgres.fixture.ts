import { beforeAll, afterAll, expect } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { openDatabase, type Database } from '../../../apps/api/src/database/connection.ts';
import { migrate } from '../../../apps/api/src/database/migrate.ts';
import { inOrganization } from '../../../apps/api/src/database/client.ts';
import { config, candidate } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import {
  sealTrialSelection,
  trialSelectionBatch,
  hostedEvalConfigSchema,
} from '@malm/eval-contracts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import {
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
export let admin: Database;
export let controller: Database;
export let api: Database;
export let controllerUrl: string;
export const evidence: { kind: string; result: unknown }[] = [];
const connections: Database[] = [];

type SeedOrganization = { org: string; evaluation: string; identityOrgId: string };

/** Reuse an existing organization and evaluation, or name fresh ones. */
const seedOrganization = (existing?: SeedOrganization) => {
  const org = existing?.org ?? randomUUID(),
    evaluation = existing?.evaluation ?? randomUUID();
  return { org, evaluation, identityOrgId: existing?.identityOrgId ?? org };
};

export const seed = async (count: number, concurrency: number, existing?: SeedOrganization) => {
  const { org, evaluation, identityOrgId } = seedOrganization(existing);
  const execution = randomUUID(),
    request = randomUUID();
  const frozen = hostedEvalConfigSchema.parse({
    ...config,
    evaluation_id: evaluation,
    agents: config.agents.slice(0, 1),
    scenarios: config.scenarios.slice(0, 1),
    settings: { repetitions: count, concurrency },
  });
  const selection = sealTrialSelection(frozen);
  const inline =
    count > 64
      ? []
      : trialSelectionBatch(execution, frozen, selection, 0, 64).map(
          ({ trial_id, scenario_id, coding_agent_index, repetition, attempt }) => ({
            trial_id,
            scenario_id,
            coding_agent_index,
            repetition,
            attempt,
          }),
        );
  const hash = canonicalJson(toJsonValue(frozen)).hash;
  if (!existing) {
    await enrollOrganization(admin, org, 'Scheduling fixture');
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation},${org},${JSON.stringify(frozen)}::jsonb,'api-key','fixture-key')`,
    );
  }
  const work = {
    action: 'execute',
    action_revision: 1,
    request_id: request,
    request_hash: hash,
    state: 'queued',
    requested_by: { kind: 'api-key', id: 'fixture-key' },
    requested_at: new Date().toISOString(),
  };
  const resources = {
    concurrency,
    cpu_millis: 1000,
    memory_mib: 1792,
    disk_mib: 1024,
    pids: 256,
    timeout_seconds: 120,
  };
  await admin.execute(
    sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,is_materialized,created_by_kind,created_by_id) VALUES (${execution},${org},${evaluation},${JSON.stringify(frozen)}::jsonb,${JSON.stringify({ key: 'fixture/inputs', bytes: 1, sha256: 'a'.repeat(64), revision: 1 })}::jsonb,${JSON.stringify({ manifest: selection, trials: inline })}::jsonb,'queued',${request},false,'api-key','fixture-key')`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${request},${execution},${org},'submit',${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${hash})`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_states(execution_id,org_id,preparation) VALUES (${execution},${org},${JSON.stringify(candidate)}::jsonb)`,
  );
  return { org, evaluation, execution, request, identityOrgId, selection, hash };
};
export const tenant = <T>(
  fixture: { org: string; identityOrgId: string },
  work: Parameters<typeof inOrganization<T>>[2],
) =>
  inOrganization(
    api,
    { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: fixture.identityOrgId },
    work,
  );
export const claim = (fixture: Awaited<ReturnType<typeof seed>>, repetition: number) => ({
  org_id: fixture.org,
  execution_id: fixture.execution,
  trial_id: `scenario-0-coding-agent-0-repeat-${String(repetition)}`,
  attempt: 1,
  request_id: fixture.request,
  controller_id: randomUUID(),
});

/** Create the scheduling suite database and write its evidence file afterwards. */
export const useSchedulingDatabase = () => {
  beforeAll(async () => {
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('kubernetes-scheduling');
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
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'scheduling-integration-fixture'`,
      );
    }
    const connect = (role: string) => {
      const next = new URL(url);
      next.username = role;
      next.password = 'scheduling-integration-fixture';
      return next.toString();
    };
    controllerUrl = connect('malm_controller');
    controller = openDatabase(controllerUrl);
    api = openDatabase(connect('malm_api'));
    connections.push(controller, api);
  }, 60000);

  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.$client.end()));
    await suiteDatabase?.drop();
    await mkdir(resolve('.local/kubernetes'), { recursive: true, mode: 0o700 });
    const path = resolve('.local/kubernetes', `scheduling-${randomUUID()}.json`);
    await writeFile(
      path,
      JSON.stringify(
        {
          protocol: 'postgres_scheduling_v1',
          native_execution_verified: false,
          paid_model_calls: 0,
          evidence,
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    console.log(JSON.stringify({ evidence: path }));
  });
};
