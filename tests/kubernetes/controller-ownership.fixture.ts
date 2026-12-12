import { afterAll, beforeAll, expect } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { cancelExecution } from '../../apps/api/src/evals/executions/service.ts';
import { claimTrialAttempt } from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { enqueueAutomaticTrialAction } from '../../apps/api/src/evals/executions/controller/capture/receipts.ts';
import { trialCaptureKey } from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerPreparedImageSchema,
  controllerTrialCheckpointSchema,
  preparationImageExportSchema,
  sealTrialSelection,
  trialSelectionBatch,
  type ControllerScope,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import {
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';
import { pendingControllerActionRecoveries } from '../../apps/api/src/evals/executions/controller/actions/ownership.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';

export let url = '';

let suiteDatabase: SuiteDatabase | undefined;

export const org = '81000000-0000-4000-8000-000000000001';

export const evaluation = '81000000-0000-4000-8000-000000000002';

export const trialId = 'scenario-0-coding-agent-0-repeat-1';

export const resources = {
  concurrency: 1,
  cpu_millis: 1000,
  memory_mib: 3072,
  disk_mib: 16384,
  pids: 256,
  timeout_seconds: 120,
};

/** A schema-valid prepared image; admission only checks that the column is present. */
export const preparedImageFixture = (() => {
  const digest = 'sha256:' + 'e'.repeat(64);
  const exported = preparationImageExportSchema.parse({
    protocol: 'preparation_image_export_v1',
    owner: {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: '81000000-0000-4000-8000-000000000003',
      request_id: '81000000-0000-4000-8000-000000000004',
      owner_epoch: 1,
      config_sha256: 'a'.repeat(64),
      input_sha256: 'b'.repeat(64),
    },
    candidate_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
    archive: '/tmp/.oci-exports/image.tar',
    archive_sha256: 'f'.repeat(64),
    archive_bytes: 1024,
    digest,
    image_id: preparedCandidate.runtime.image_id,
    platform: 'linux/arm64',
  });
  return controllerPreparedImageSchema.parse({
    protocol: 'controller_prepared_image_v1',
    artifact_sha256: 'a'.repeat(64),
    preparation: {
      candidate: preparedCandidate,
      image_export: exported,
      stopped: {
        schema_version: 1,
        preparation_sha256: 'd'.repeat(64),
        exit_code: 0,
        kind: 'pod',
      },
    },
    registry: {
      protocol: 'prepared_registry_image_v1',
      image: `registry.test/malm/prepared/fixture@${digest}`,
      digest,
      config_digest: preparedCandidate.runtime.image_id,
      platform: 'linux/arm64',
      image_id: preparedCandidate.runtime.image_id,
      archive_sha256: exported.archive_sha256,
      verified_bytes: 1024,
      verified_files: 2,
    },
  });
})();

export let admin: Database;
export let controller: Database;
export let api: Database;

export const connections: Database[] = [];

export const inlineSelection = (
  execution: string,
  frozen: typeof config,
  selection: ReturnType<typeof sealTrialSelection>,
) =>
  selection.count > 64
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

export const seed = async (
  execution: string,
  runtime?: 'kubernetes_v1',
  concurrency = resources.concurrency,
) => {
  const request = randomUUID();
  const frozen = { ...config, evaluation_id: evaluation };
  const selection = sealTrialSelection(frozen, [trialId]);
  const work = {
    action: 'execute',
    action_revision: 1,
    request_id: request,
    request_hash: 'a'.repeat(64),
    state: runtime ? 'queued' : 'started',
    requested_by: { kind: 'api-key', id: 'fixture-key' },
    requested_at: new Date().toISOString(),
  };
  await admin.execute(
    sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,review_agents,inputs,selection,status,current_request_id,is_materialized,created_by_kind,created_by_id) VALUES (${execution},${org},${evaluation},${JSON.stringify(frozen)}::jsonb,${JSON.stringify(frozen.agents)}::jsonb,${JSON.stringify({ key: 'inputs/fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,${JSON.stringify({ manifest: null, trials: inlineSelection(execution, frozen, selection) })}::jsonb,${runtime ? 'queued' : 'running'},${request},true,'api-key','fixture-key')`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${request},${execution},${org},'submit',${JSON.stringify(work)}::jsonb,${JSON.stringify({ ...resources, concurrency })}::jsonb,${'a'.repeat(64)})`,
  );
  await admin.execute(
    sql`INSERT INTO malm.execution_states(execution_id,org_id,checkpoint) VALUES (${execution},${org},${runtime ? null : JSON.stringify({ retained: 'old-checkpoint' })}::jsonb)`,
  );
  await admin.execute(
    sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status) VALUES (${org},${execution},${trialId},1,${request},${'a'.repeat(64)},0,0,1,${runtime ? 'queued' : 'running'})`,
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

export const enqueueAutomaticReview = (
  target: Pick<ControllerScope, 'org_id' | 'execution_id' | 'request_id' | 'controller_id'>,
  trial: Pick<ControllerScope, 'trial_id' | 'attempt'>,
) =>
  controller.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('malm.org_id', ${target.org_id}, true)`);
    return enqueueAutomaticTrialAction(tx, {
      org_id: target.org_id,
      execution_id: target.execution_id,
      request_id: target.request_id,
      controller_id: target.controller_id,
      trial_id: trial.trial_id,
      attempt: trial.attempt,
      controller_epoch: 1,
    });
  });

export const intent = () => ({
  protocol: 'kubernetes_attempt_v1' as const,
  intent_id: randomUUID(),
  pod_name: 'trial-' + randomUUID().replaceAll('-', ''),
  namespace: 'malm-rehearsal',
  image: 'registry.invalid/fixture@sha256:' + 'a'.repeat(64),
  artifact_sha256: 'b'.repeat(64),
  pod_spec_sha256: 'c'.repeat(64),
  created_at: new Date().toISOString(),
});

export const own = async () => {
  const claim = await seed(randomUUID(), 'kubernetes_v1');
  const scope = await claimTrialAttempt(controller, claim);
  expect.assert(scope);
  return scope;
};

export const cancel = (scope: Pick<ControllerScope, 'execution_id'>) =>
  inOrganization(
    api,
    { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org },
    (tx, organization) =>
      cancelExecution(tx, organization, {
        actor: { kind: 'api-key', id: 'fixture-key' },
        params: { orgId: org, evaluationId: evaluation, executionId: scope.execution_id },
      }),
    true,
  );

export type ReportScope = z.infer<typeof controllerExecutionActionSchema>['scope'];

const reportActionFor = (scope: ReportScope, before: number) =>
  controllerExecutionActionSchema.parse({
    protocol: 'controller_execution_action_v1',
    scope,
    phase: 'report',
    state: 'claimed',
    artifact_sha256: 'b'.repeat(64),
    resources,
    lease_expires_at: new Date(Date.now() + 120000).toISOString(),
    report: {
      before_ordinal: before,
      head: null,
      final_checkpoint: null,
      entries: 0,
      bytes: 0,
      operations: 0,
      inflight: null,
    },
  });

export const reportSnapshot = async (execution: string) =>
  (
    await admin.execute(
      sql`SELECT e.status,r.request->>'state' AS work_state,
        s.action->>'state' AS action_state,
        s.action->>'failure' AS failure,
        CASE WHEN e.materialized_count < jsonb_array_length(e.selection->'trials') THEN e.status ELSE 'none' END AS unmaterialized,
        s.result_head IS NOT NULL AS report_ready
        FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.id=${execution}`,
    )
  ).rows[0];

export const pendingReportsFor = async (scope: ReportScope) =>
  (await pendingControllerActionRecoveries(controller, scope.controller_id)).filter(
    (action) => action.scope.execution_id === scope.execution_id,
  );

export const seedReport = async (
  options: {
    selection?: string[];
    evidence?: 'valid' | 'missing-checkpoint' | 'shape-drift' | 'sandbox-drift';
  } = {},
) => {
  const trial = await seed(randomUUID(), 'kubernetes_v1');
  const scope: ReportScope = {
    org_id: trial.org_id,
    evaluation_id: evaluation,
    execution_id: trial.execution_id,
    request_id: trial.request_id,
    controller_id: trial.controller_id,
    action_revision: 1,
  };
  const frozen = { ...config, evaluation_id: evaluation };
  const selection = sealTrialSelection(frozen, options.selection ?? [trialId]);
  const selectedTrials = inlineSelection(scope.execution_id, frozen, selection);
  const evidence = options.evidence ?? 'valid';
  const action = reportActionFor(scope, 1);
  const identity = {
    namespace: 'malm-rehearsal',
    name: 'trial-' + randomUUID().replaceAll('-', ''),
    uid: randomUUID(),
    disk_uid: randomUUID(),
  };
  const launch = intent();
  const record = `trials/${trialId}/attempts/1/trial.json`;
  const manifest = controllerTrialCheckpointSchema.parse({
    protocol: 'trial_capture_v1',
    schema_version: 1,
    org_id: org,
    evaluation_id: evaluation,
    execution_id: scope.execution_id,
    request_id: scope.request_id,
    trial_id: trialId,
    attempt: 1,
    controller_id: scope.controller_id,
    controller_epoch: 1,
    owner_epoch: 1,
    sequence: 1,
    status: 'failed',
    action_revision: 1,
    config_sha256: canonicalJson(toJsonValue(frozen)).hash,
    input_sha256: 'a'.repeat(64),
    preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
    release_hash: launch.artifact_sha256,
    redaction_checked: true,
    attempts: [
      {
        trial_id: trialId,
        attempt: 1,
        status: 'failed',
        record,
        grade: null,
        recovery: { status: 'not_started', envelope: null, missing: [] },
      },
    ],
    files: [
      { path: 'execution.json', bytes: 10, sha256: 'e'.repeat(64) },
      { path: record, bytes: 10, sha256: 'f'.repeat(64) },
    ],
  });
  const encoded = canonicalJson(toJsonValue(manifest));
  const checkpoint = {
    key: trialCaptureKey(manifest, encoded.hash),
    bytes: encoded.bytes.byteLength,
    sha256: encoded.hash,
  };
  const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
  const capture = {
    protocol: 'trial_capture_state_v1',
    state: 'applied',
    reserved_bytes: 0,
    reserved_operations: 0,
    manifest,
    sha256: encoded.hash,
    completed: [],
    active: null,
    verified: checkpoint,
    stop_proof: kubernetesProofRecord({
      identity,
      node_runtime_absent: true,
      observed_at: new Date().toISOString(),
    }),
    release_proof: null,
    release_receipt_pending: false,
  };
  await admin.execute(
    sql`UPDATE malm.attempts SET status='failed',controller_id=${scope.controller_id},
      controller_epoch=1,lease_expires_at=clock_timestamp(),
      launch_intent=${toJsonValue(kubernetesIntentRecord(launch))}::jsonb,may_have_started=true,
      sandbox=${toJsonValue(sandbox)}::jsonb${evidence === 'sandbox-drift' ? sql`||jsonb_build_object('detail',${toJsonValue(sandbox)}::jsonb->'detail'||'{"future_field":"x"}'::jsonb)` : sql``},retention_state='released',
      checkpoint=${evidence === 'missing-checkpoint' ? null : toJsonValue(checkpoint)}::jsonb,
      capture=${toJsonValue(evidence === 'shape-drift' ? { protocol: 'trial_capture_state_v1' } : capture)}::jsonb,
      released_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE execution_id=${scope.execution_id}`,
  );
  await admin.execute(
    sql`UPDATE malm.executions SET status='finalizing',cancel_requested_at=NULL,
      config=${toJsonValue(frozen)}::jsonb,
      selection=jsonb_build_object('manifest',${toJsonValue(selection)}::jsonb,'trials',${JSON.stringify(selectedTrials)}::jsonb),materialized_count=1,
      is_materialized=${selection.count === 1}
      WHERE id=${scope.execution_id}`,
  );
  await admin.execute(
    sql`UPDATE malm.execution_states SET preparation=${toJsonValue(preparedCandidate)}::jsonb,
      action=${toJsonValue(action)}::jsonb WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`,
  );
  return { scope, action };
};

export const useControllerDatabase = () => {
  beforeAll(async () => {
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('kubernetes-ownership');
    url = suiteDatabase.url;
    admin = openDatabase(url);
    connections.push(admin);
    expect((await admin.execute(sql`SELECT to_regnamespace('malm') AS schema`)).rows).toStrictEqual(
      [{ schema: null }],
    );
    await ensureApiRole(admin);
    await migrate(url);
    await migrate(url);
    await enrollOrganization(admin, org, 'Kubernetes fixture');
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify({ ...config, evaluation_id: evaluation })}::jsonb,'api-key','fixture-key')`,
    );
    for (const role of ['malm_controller', 'malm_api']) {
      await admin.execute(
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'kubernetes-integration-fixture'`,
      );
    }
    const connect = (role: string) => {
      const target = new URL(url);
      target.username = role;
      target.password = 'kubernetes-integration-fixture';
      const database = openDatabase(target.toString());
      connections.push(database);
      return database;
    };
    controller = connect('malm_controller');
    api = connect('malm_api');
  }, 60000);

  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.$client.end()));
    await suiteDatabase?.drop();
  });
};
