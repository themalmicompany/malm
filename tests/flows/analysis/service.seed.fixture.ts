import { join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { inOrganization } from '../../../apps/api/src/database/client.ts';
import { toJsonValue, canonicalJson } from '@malm/contracts';
import { controllerActionClaimSchema, controllerExecutionActionSchema } from '@malm/eval-contracts';
import {
  previewAnalysis,
  previewReadyAnalysis,
  readAnalysis,
} from '../../../apps/api/src/evals/analysis/admission.ts';
import { selectAnalysisInventory } from '../../../apps/api/src/evals/analysis/selection.ts';
import {
  selectReadyAnalysis,
  storedReadySource,
} from '../../../apps/api/src/evals/analysis/ready.ts';
import { executionRowProjection } from '../../../apps/api/src/evals/executions/records.ts';
import { analysisFixture } from './analysis.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { admin, api, directory, objectStore, executionResources } from './service.fixture.ts';

export const seed = async (options: { ready?: boolean; actionRevision?: number } = {}) => {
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
export type Seeded = Awaited<ReturnType<typeof seed>>;
type AttemptFixture = {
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
};
/** Column values for the fields a test leaves out. */
const attemptDefaults = {
  status: 'completed',
  capture: 'applied',
  redaction_checked: true,
  released: false,
  scenario_index: 0,
  agent_index: 0,
  repetition: 1,
  task_may_have_started: true,
} as const;
export const insertAttempt = async (fixture: Seeded, input: AttemptFixture) => {
  const value = { ...attemptDefaults, request_id: fixture.source.manifest.request_id, ...input };
  const sha =
    value.checkpoint_sha256 ??
    canonicalJson(toJsonValue({ trial_id: value.trial_id, attempt: value.attempt })).hash;
  const capture =
    value.capture === 'none'
      ? null
      : {
          protocol: 'trial_capture_state_v1',
          state: value.capture,
          reserved_bytes: 0,
          reserved_operations: 0,
          manifest: {
            protocol: 'trial_capture_v1',
            schema_version: 1,
            trial_id: value.trial_id,
            attempt: value.attempt,
            redaction_checked: value.redaction_checked,
          },
          sha256: sha,
          completed: [],
          active: null,
          verified: { key: `fixture/${sha}`, bytes: 128, sha256: sha },
          stop_proof: null,
          release_receipt_pending: false,
        };
  const released = value.released;
  await admin.execute(sql`INSERT INTO malm.attempts(
    org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,
    status,may_have_started,controller_id,controller_epoch,lease_expires_at,
    retention_state,model_budget,checkpoint,capture,released_at)
    VALUES(${fixture.org},${fixture.execution},${value.trial_id},${value.attempt},
      ${value.request_id},${'a'.repeat(64)},
      ${value.scenario_index},${value.agent_index},${value.repetition},
      ${value.status},${value.task_may_have_started},
      ${fixture.controller},1,clock_timestamp()+interval '5 minutes',
      ${value.retention_state ?? (released ? 'released' : 'captured')},
      ${toJsonValue({ calls: 0, tokens: 0 })}::jsonb,
      ${capture ? toJsonValue(capture.verified) : null}::jsonb,
      ${capture ? toJsonValue(capture) : null}::jsonb,
      CASE WHEN ${released}::boolean THEN clock_timestamp() ELSE NULL END)`);
  return sha;
};
export const gradeFields = (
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
export const insertGradeRequest = async (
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
export const insertGrade = async (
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
export const insertReadyGrade = async (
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
export const insertReady = async (fixture: Seeded, source = fixture.readySource) => {
  const id = randomUUID();
  await admin.execute(sql`INSERT INTO malm.analyses(
    id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,model_budget,
    settings_sha256,status,artifact_sha256)
    VALUES(${id},${fixture.org},${fixture.execution},${randomUUID()},${'b'.repeat(64)},
      ${toJsonValue(source)}::jsonb,0,${toJsonValue(source.config.agents[0])}::jsonb,false,${toJsonValue({ calls: 16, tokens: 524288 })}::jsonb,
      ${fixture.input.settings_sha256},'queued',${'f'.repeat(64)})`);
  return fixture.tenant((client) => readAnalysis(client, fixture.org, id));
};
export const readyOf = (fixture: Seeded) =>
  fixture.tenant((client) =>
    selectReadyAnalysis(client, fixture.org, fixture.evaluation, fixture.execution),
  );
export const readyPrepared = async (fixture: Seeded) => {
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
export const executionRows = async (fixture: Seeded) =>
  (
    await admin.execute(
      sql`SELECT ${executionRowProjection},s.result_head,s.checkpoint
      FROM malm.executions e
      JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
      WHERE e.id=${fixture.execution}`,
    )
  ).rows;
export const analysisCount = async (fixture: Seeded) =>
  Number(
    (
      await admin.execute(
        sql`SELECT count(*) AS count FROM malm.analyses WHERE execution_id=${fixture.execution}`,
      )
    ).rows[0]?.['count'],
  );
export const grantCount = async (fixture: Seeded) =>
  Number(
    (
      await admin.execute(
        sql`SELECT count(*) AS count FROM malm.model_grants WHERE execution_id=${fixture.execution}`,
      )
    ).rows[0]?.['count'],
  );
