import { beforeAll, afterAll, describe, test, expect } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
import { canonicalJson, toJsonValue, parseJson } from '@malm/contracts';
import {
  materializeControllerExecution,
  pendingControllerMaterializations,
} from '../../../apps/api/src/evals/executions/controller/materialization.ts';
import {
  claimTrialAttempt,
  markTrialUncertain,
} from '../../../apps/api/src/evals/executions/controller/ownership.ts';
import { pendingControllerAttempts } from '../../../apps/api/src/evals/executions/controller/work.ts';
import {
  readTrialProgress,
  listExecutionTrials,
} from '../../../apps/api/src/evals/executions/history/trials.ts';
import { readInitialSubmissionReplay } from '../../../apps/api/src/evals/executions/history/replay.ts';
import {
  previewExecution,
  cancelExecution,
} from '../../../apps/api/src/evals/executions/service.ts';
import { previewSchema } from '../../../apps/cli/src/api-client/evals/submission/submission.schema.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
describe.skipIf(!dbUrl)('large selections and admission on actual PostgreSQL', () => {
  let admin: Database, controller: Database, api: Database;
  let controllerUrl: string;
  const evidence: { kind: string; result: unknown }[] = [];
  const connections: Database[] = [];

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

  const seed = async (
    count: number,
    concurrency: number,
    existing?: { org: string; evaluation: string; identityOrgId: string },
  ) => {
    const org = existing?.org ?? randomUUID(),
      evaluation = existing?.evaluation ?? randomUUID(),
      execution = randomUUID(),
      request = randomUUID(),
      identityOrgId = existing?.identityOrgId ?? org;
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
      model_calls: 16 * count,
      model_tokens: 524288 * count,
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
  const tenant = <T>(
    fixture: { org: string; identityOrgId: string },
    work: Parameters<typeof inOrganization<T>>[2],
  ) =>
    inOrganization(
      api,
      { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: fixture.identityOrgId },
      work,
    );
  const claim = (fixture: Awaited<ReturnType<typeof seed>>, repetition: number) => ({
    org_id: fixture.org,
    execution_id: fixture.execution,
    trial_id: `scenario-0-coding-agent-0-repeat-${String(repetition)}`,
    attempt: 1,
    request_id: fixture.request,
    controller_id: randomUUID(),
  });

  test('legacy organization quotas do not block preview', async () => {
    const fixture = await seed(2, 1);
    const preview = () =>
      tenant(fixture, (tx, org) =>
        previewExecution(tx, org, { body: {}, evaluationId: fixture.evaluation }),
      );
    await admin.execute(
      sql`UPDATE malm.executions SET status='stopping' WHERE id=${fixture.execution}`,
    );
    const allowanceBlockers = async () =>
      (await preview()).blockers.filter(({ code }) =>
        ['EXECUTION_LIMIT', 'TRIAL_SELECTION_LIMIT'].includes(code),
      );
    expect(await allowanceBlockers()).toStrictEqual([]);
    await admin.execute(
      sql`UPDATE malm.executions SET status='cancelled' WHERE id=${fixture.execution}`,
    );
    expect(await allowanceBlockers()).toStrictEqual([]);
    expect(await allowanceBlockers()).toStrictEqual([]);
  });

  test('materialization preserves the allowance frozen for each execution', async () => {
    const retained = await seed(2, 1);
    const fresh = await seed(2, 1);
    const preview = previewSchema.parse(
      await tenant(fresh, (tx, org) =>
        previewExecution(tx, org, { body: {}, evaluationId: fresh.evaluation }),
      ),
    );
    expect(preview.resources.timeout_seconds).toBe(0);
    expect(preview.allowance_basis).toStrictEqual({
      resources: 'per_trial',
      model_calls_per_trial: 0,
      model_token_units_per_trial: 0,
      token_basis: 'uncapped',
      provider_billed_tokens: 'unknown',
      cost: 'unknown',
    });
    await admin.execute(
      sql`UPDATE malm.execution_requests r SET resources=${JSON.stringify(preview.resources)}::jsonb FROM malm.executions e WHERE r.org_id=e.org_id AND r.id=e.current_request_id AND e.id=${fresh.execution}`,
    );
    for (const [fixture, allowance] of [
      [retained, { calls: 16, tokens: 524_288 }],
      [fresh, { calls: 0, tokens: 0 }],
    ] as const) {
      expect(
        await materializeControllerExecution(controller, fixture.org, fixture.execution),
      ).toStrictEqual({ cursor: 2, complete: true });
      expect(
        (
          await admin.execute(
            sql`SELECT model_budget FROM malm.attempts WHERE execution_id=${fixture.execution} ORDER BY scenario_index,agent_index,repetition,trial_id`,
          )
        ).rows,
      ).toStrictEqual([{ model_budget: allowance }, { model_budget: allowance }]);
      await admin.execute(
        sql`UPDATE malm.executions SET status='cancelled' WHERE id=${fixture.execution}`,
      );
    }
  });

  test('1,000-trial materialization survives process death; partial selections cannot start', async () => {
    const fixture = await seed(1000, 50);
    const preview = previewSchema.parse(
      await tenant(fixture, (tx, org) =>
        previewExecution(tx, org, { body: {}, evaluationId: fixture.evaluation }),
      ),
    );
    expect({
      revision: preview.revision,
      trials: preview.trials,
      trial_count: preview.trial_count,
      selection_manifest: preview.selection_manifest,
      inputs_ready: preview.inputs_ready,
      requested_concurrency: preview.requested_concurrency,
      effective_concurrency: preview.effective_concurrency,
    }).toStrictEqual({
      revision: 1,
      trials: Array.from({ length: 64 }, (_, index) => ({
        trial_id: `scenario-0-coding-agent-0-repeat-${String(index + 1)}`,
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition: index + 1,
        attempt: 1,
      })),
      trial_count: 1000,
      selection_manifest: fixture.selection,
      inputs_ready: false,
      requested_concurrency: 50,
      effective_concurrency: 50,
    });
    evidence.push({ kind: 'cli_preview_contract', result: preview });
    expect(
      await tenant(fixture, (tx) =>
        readTrialProgress(tx, fixture.org, fixture.evaluation, fixture.execution),
      ),
    ).toStrictEqual({
      total: 1000,
      queued: 1000,
      preparing: 0,
      running: 0,
      finalizing: 0,
      stopping: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      unknown: 0,
      retained: 0,
      requested_concurrency: 50,
      effective_concurrency: 50,
      admitted_pending: 0,
      materialized: 0,
    });
    const script = resolve('tests/kubernetes/scheduling/materialize-process.ts');
    const env = {
      PATH: process.env['PATH'] ?? '',
      MALM_TEST_CONTROLLER_URL: controllerUrl,
      MALM_KUBERNETES_REHEARSAL: '1',
    };
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', script, fixture.org, fixture.execution, 'one'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const closed = new Promise((resolve) => child.once('close', resolve));
    let output = '';
    try {
      const first = await new Promise<string>((done, reject) => {
        child.once('error', reject);
        child.once('exit', () => {
          if (!output.includes('\n')) {
            reject(new Error('Materialization child exited before committing its batch.'));
          }
        });
        child.stdout.on('data', (part: Buffer) => {
          output += part.toString('utf8');
          if (output.length > 1024) {
            reject(new Error('Unexpected fixture output.'));
          } else if (output.includes('\n')) {
            done(output.split('\n')[0] ?? '');
          }
        });
      });
      expect(parseJson(first)).toStrictEqual({ cursor: 250, complete: false });
      expect(await claimTrialAttempt(controller, claim(fixture, 1))).toBeNull();
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
    const restarted = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', script, fixture.org, fixture.execution, 'finish'],
      { env, timeout: 20000, maxBuffer: 65536 },
    );
    expect(
      restarted.stdout
        .trim()
        .split('\n')
        .map((line) => parseJson(line)),
    ).toStrictEqual([
      { cursor: 500, complete: false },
      { cursor: 750, complete: false },
      { cursor: 1000, complete: true },
    ]);
    const rows = (
      await admin.execute(
        sql`SELECT trial_id,(row_number() OVER (ORDER BY scenario_index,agent_index,repetition,trial_id) - 1)::int AS ordinal FROM malm.attempts WHERE execution_id=${fixture.execution} ORDER BY scenario_index,agent_index,repetition,trial_id`,
      )
    ).rows;
    expect(rows).toStrictEqual(
      Array.from({ length: 1000 }, (_, ordinal) => ({
        trial_id: `scenario-0-coding-agent-0-repeat-${String(ordinal + 1)}`,
        ordinal,
      })),
    );
    await admin.execute(sql`ANALYZE malm.attempts`);
    const plan = await controller.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
      return (
        await tx.execute(
          sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT * FROM malm.attempts WHERE org_id=${fixture.org} AND execution_id=${fixture.execution} AND request_id=${fixture.request} AND status='queued' AND controller_id IS NULL AND released_at IS NULL ORDER BY scenario_index,agent_index,repetition,trial_id LIMIT 1`,
        )
      ).rows;
    });
    evidence.push({ kind: 'pending_trial_query_plan', result: plan });
    const page = await tenant(fixture, (tx) =>
      listExecutionTrials(tx, fixture.org, fixture.evaluation, fixture.execution, {
        limit: 2,
        cursor: '',
      }),
    );
    expect(page).toStrictEqual({
      org_id: fixture.org,
      evaluation_id: fixture.evaluation,
      execution_id: fixture.execution,
      items: [1, 10].map((repetition) => ({
        trial_id: `scenario-0-coding-agent-0-repeat-${String(repetition)}`,
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition,
        attempt: 1,
        status: 'queued',
        is_retained: false,
        checkpoint: null,
      })),
      next_cursor: 'scenario-0-coding-agent-0-repeat-10',
      selection_sha256: fixture.selection.sha256,
      materialization: { total: 1000, cursor: 1000, complete: true },
    });
    await expect(
      tenant(fixture, (tx) =>
        readInitialSubmissionReplay(tx, fixture.org, fixture.request, 'b'.repeat(64)),
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_REQUEST_CONFLICT' });
    for (const database of [controller, api]) {
      await expect(
        database.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          await tx.execute(
            sql`UPDATE malm.executions SET selection=NULL WHERE id=${fixture.execution}`,
          );
        }),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
    }
    evidence.push({
      kind: 'process_restart_materialization',
      result: {
        selection: fixture.selection,
        rows,
        page,
        child_killed: 'SIGKILL',
        partial_admission_prevented: true,
      },
    });
  }, 60000);

  test('competing claims use per-execution concurrency and uncertainty retains its slot', async () => {
    const first = await seed(4, 3),
      second = await seed(4, 3, first);
    await admin.execute(
      sql`UPDATE malm.execution_requests r SET resources=jsonb_set(r.resources,'{concurrency}','2'::jsonb) FROM malm.executions e WHERE e.org_id=${first.org} AND r.org_id=e.org_id AND r.id=e.current_request_id`,
    );
    for (const fixture of [first, second]) {
      expect(
        await materializeControllerExecution(controller, fixture.org, fixture.execution),
      ).toStrictEqual({ cursor: 4, complete: true });
    }
    const candidates = [first, second].flatMap((fixture) =>
      [1, 2, 3, 4].map((repetition) => claim(fixture, repetition)),
    );
    const results = await Promise.all(
      candidates.map((candidate) => claimTrialAttempt(controller, candidate)),
    );
    const owners = results.filter((result) => result !== null);
    expect(owners).toHaveLength(4);
    const held = (
      await admin.execute(
        sql`SELECT execution_id,count(*)::int AS held FROM malm.attempts WHERE org_id=${first.org} AND controller_id IS NOT NULL GROUP BY execution_id ORDER BY execution_id`,
      )
    ).rows;
    expect(held.map((row) => row['held']).sort()).toStrictEqual([2, 2]);
    const uncertain = owners[0];
    expect.assert(uncertain);
    await markTrialUncertain(controller, uncertain);
    const affected = uncertain.execution_id === first.execution ? first : second;
    expect(
      (
        await tenant(affected, (client) =>
          readTrialProgress(client, affected.org, affected.evaluation, affected.execution, {
            wait: true,
          }),
        )
      ).wait,
    ).toStrictEqual({
      code: 'observation_missing',
      message:
        'Retained trials have no stored stop or capture-stage observation; their stop and release cannot be verified from retained state.',
      trials: 1,
    });
    const queued = candidates.find(
      (candidate) =>
        !owners.some(
          (owner) =>
            owner.execution_id === candidate.execution_id && owner.trial_id === candidate.trial_id,
        ),
    );
    expect.assert(queued);
    expect(await claimTrialAttempt(controller, queued)).toBeNull();
    expect(
      (
        await admin.execute(
          sql`SELECT count(*)::int AS held FROM malm.attempts WHERE org_id=${first.org} AND controller_id IS NOT NULL AND released_at IS NULL`,
        )
      ).rows,
    ).toStrictEqual([{ held: 4 }]);
    evidence.push({
      kind: 'competing_claims',
      result: { owners, held, uncertain, slots_after_uncertainty: 4 },
    });
  }, 60000);

  test('more than one blocked pending page cannot starve a newer execution', async () => {
    const older = [];
    for (let index = 0; index < 33; index += 1) {
      const fixture = await seed(2, 1);
      await materializeControllerExecution(controller, fixture.org, fixture.execution);
      expect.assert(await claimTrialAttempt(controller, claim(fixture, 1)));
      older.push(fixture.execution);
    }
    const newer = await seed(1, 1);
    await materializeControllerExecution(controller, newer.org, newer.execution);
    let reached = false;
    const initial = await pendingControllerAttempts(controller, randomUUID());
    expect(initial).toHaveLength(32);
    expect(initial.some((pending) => pending.execution_id === newer.execution)).toBe(false);
    for (let iteration = 0; iteration < 3 && !reached; iteration += 1) {
      for (const pending of await pendingControllerAttempts(controller, randomUUID())) {
        if (pending.execution_id === newer.execution) {
          expect.assert(await claimTrialAttempt(controller, pending));
          reached = true;
          break;
        }
        await claimTrialAttempt(controller, pending);
      }
    }
    expect(reached).toBe(true);
    evidence.push({
      kind: 'fair_admission',
      result: { blocked_executions: older, newer: newer.execution, admitted: true },
    });
  }, 60000);

  test('suspended organizations cannot occupy every materialization slot', async () => {
    const blocked = [];
    for (let index = 0; index < 4; index += 1) {
      const fixture = await seed(2, 1);
      await admin.execute(
        sql`UPDATE malm.organizations SET status='suspended' WHERE id=${fixture.org}`,
      );
      expect(
        await materializeControllerExecution(controller, fixture.org, fixture.execution),
      ).toBeNull();
      blocked.push(fixture.execution);
    }
    const eligible = await seed(2, 1);
    expect(await pendingControllerMaterializations(controller)).toStrictEqual([
      { org_id: eligible.org, execution_id: eligible.execution },
    ]);
    expect(
      await materializeControllerExecution(controller, eligible.org, eligible.execution),
    ).toStrictEqual({ cursor: 2, complete: true });
    evidence.push({
      kind: 'materialization_fairness',
      result: { blocked, eligible: eligible.execution, materialized: 2 },
    });
  });

  const cancel = (fixture: Awaited<ReturnType<typeof seed>>) =>
    tenant(fixture, (tx, org) =>
      cancelExecution(
        tx,
        org,
        { kind: 'api-key', id: 'fixture-key' },
        {
          params: {
            orgId: fixture.org,
            evaluationId: fixture.evaluation,
            executionId: fixture.execution,
          },
        },
      ),
    );

  test('cancelling a queued run no controller has claimed ends it cancelled, a claimed one stopping', async () => {
    const unclaimed = await seed(2, 1);
    expect((await cancel(unclaimed)).status).toBe('cancelled');
    const claimed = await seed(2, 1);
    await materializeControllerExecution(controller, claimed.org, claimed.execution);
    expect(await claimTrialAttempt(controller, claim(claimed, 1))).not.toBeNull();
    expect((await cancel(claimed)).status).toBe('stopping');
  });

  test('cancellation closes a partial selection without creating its remaining trial rows', async () => {
    const fixture = await seed(1000, 50);
    expect(
      await materializeControllerExecution(controller, fixture.org, fixture.execution),
    ).toStrictEqual({ cursor: 250, complete: false });
    const cancelled = await inOrganization(
      api,
      { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: fixture.identityOrgId },
      (tx, org) =>
        cancelExecution(
          tx,
          org,
          { kind: 'api-key', id: 'fixture-key' },
          {
            params: {
              orgId: fixture.org,
              evaluationId: fixture.evaluation,
              executionId: fixture.execution,
            },
          },
        ),
      true,
    );
    expect(cancelled.status).toBe('cancelled');
    expect(
      await materializeControllerExecution(controller, fixture.org, fixture.execution),
    ).toBeNull();
    const progress = await tenant(fixture, (tx) =>
      readTrialProgress(tx, fixture.org, fixture.evaluation, fixture.execution),
    );
    expect(progress).toStrictEqual({
      total: 1000,
      queued: 0,
      preparing: 0,
      running: 0,
      finalizing: 0,
      stopping: 0,
      completed: 0,
      failed: 0,
      cancelled: 1000,
      unknown: 0,
      retained: 0,
      requested_concurrency: 50,
      effective_concurrency: 50,
      admitted_pending: 0,
      materialized: 250,
    });
    expect(
      (
        await admin.execute(
          sql`SELECT jsonb_build_object('rows',count(*),'cancelled',count(*) FILTER(WHERE status='cancelled' AND released_at IS NOT NULL),'owned',count(*) FILTER(WHERE controller_id IS NOT NULL)) AS counts FROM malm.attempts WHERE execution_id=${fixture.execution}`,
        )
      ).rows,
    ).toStrictEqual([{ counts: { rows: 250, cancelled: 250, owned: 0 } }]);
    expect(
      (await pendingControllerAttempts(controller, randomUUID())).some(
        (row) => row.execution_id === fixture.execution,
      ),
    ).toBe(false);
    evidence.push({
      kind: 'cancelled_partial_selection',
      result: { execution: fixture.execution, progress, remaining_rows_created: 0 },
    });
  });

  test('the orphaned quota helper aggregates are dropped', async () => {
    expect(
      (
        await admin.execute(
          sql`SELECT to_regprocedure('malm.organization_trial_slots(text)') AS trial_slots,
            to_regprocedure('malm.organization_transfer_usage(text)') AS transfer_usage,
            to_regprocedure('malm.controller_model_slots(text)') AS model_slots`,
        )
      ).rows,
    ).toStrictEqual([{ trial_slots: null, transfer_usage: null, model_slots: null }]);
  });

  test('the unused legacy accept_saved functions are dropped', async () => {
    expect(
      (
        await admin.execute(
          sql`SELECT count(*)::int AS remaining FROM pg_proc p
            JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='malm' AND starts_with(p.proname, 'accept_saved_')`,
        )
      ).rows,
    ).toStrictEqual([{ remaining: 0 }]);
  });
});
