import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { trialCaptureKey } from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerSavedTrialHeadSchema,
  controllerTrialCheckpointSchema,
  sealTrialSelection,
} from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  claimControllerReport,
  controllerReportKey,
} from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import {
  acknowledgeControllerReportPage,
  grantControllerReportTransfer,
  readControllerReportPage,
} from '../../apps/api/src/evals/executions/controller/actions/report-pages.ts';
import { readControllerReportSummary } from '../../apps/api/src/evals/executions/controller/actions/report-commit.ts';

import {
  useControllerDatabase,
  org,
  evaluation,
  resources,
  admin,
  controller,
  inlineSelection,
  seed,
  intent,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)('controller ownership on actual isolated PostgreSQL: report heads', () => {
  useControllerDatabase();

  test('report reads select the verified head at or before their revision and count ungraded work', async () => {
    const seeded = await seed(randomUUID(), 'kubernetes_v1');
    const scope = {
      org_id: seeded.org_id,
      evaluation_id: evaluation,
      execution_id: seeded.execution_id,
      request_id: seeded.request_id,
      controller_id: seeded.controller_id,
      action_revision: 2,
    };
    const frozen = {
      ...config,
      evaluation_id: evaluation,
      settings: { repetitions: 4, concurrency: 2 },
    };
    const trials = ['1', '2', '3', '4'].map(
      (repeat) => `scenario-0-coding-agent-0-repeat-${repeat}`,
    );
    const [trialA, trialB, trialC] = trials;
    expect.assert(trialA);
    expect.assert(trialB);
    expect.assert(trialC);
    const selection = sealTrialSelection(frozen, trials);
    const closed = (request: string, revision: number) =>
      controllerExecutionActionSchema.parse({
        protocol: 'controller_execution_action_v1',
        scope: { ...scope, request_id: request, action_revision: revision },
        phase: 'trials',
        state: 'finished',
        artifact_sha256: 'b'.repeat(64),
        resources,
        lease_expires_at: new Date(Date.now() + 120000).toISOString(),
      });
    const closedWork = async (action: 'execute' | 'rerun', revision: number, request: string) => {
      const body = {
        action,
        action_revision: revision,
        request_id: request,
        request_hash: 'a'.repeat(64),
        state: 'finished',
        requested_by: { kind: 'api-key', id: 'fixture-key' },
        requested_at: new Date().toISOString(),
      };
      await admin.execute(
        sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES (${request},${scope.execution_id},${org},${action === 'rerun' ? 'rerun' : 'submit'},${toJsonValue(body)}::jsonb,${toJsonValue(resources)}::jsonb,${'a'.repeat(64)})
      ON CONFLICT (org_id,id) DO UPDATE SET request=EXCLUDED.request,resources=EXCLUDED.resources,request_sha256=EXCLUDED.request_sha256`,
      );
      await admin.execute(
        sql`UPDATE malm.executions SET status='completed',current_request_id=${request} WHERE id=${scope.execution_id}`,
      );
      await admin.execute(
        sql`UPDATE malm.execution_states SET action=${toJsonValue(closed(request, revision))}::jsonb WHERE org_id=${org} AND execution_id=${scope.execution_id}`,
      );
    };
    const started = async (trial: string, ordinal: number) => {
      const identity = {
        namespace: 'malm-rehearsal',
        name: 'trial-' + randomUUID().replaceAll('-', ''),
        uid: randomUUID(),
        disk_uid: randomUUID(),
      };
      const launch = intent();
      const record = `trials/${trial}/attempts/1/trial.json`;
      const manifest = controllerTrialCheckpointSchema.parse({
        protocol: 'trial_capture_v1',
        schema_version: 1,
        org_id: org,
        evaluation_id: evaluation,
        execution_id: scope.execution_id,
        request_id: scope.request_id,
        trial_id: trial,
        attempt: 1,
        controller_id: scope.controller_id,
        controller_epoch: 1,
        owner_epoch: 1,
        sequence: 1,
        status: 'completed',
        action_revision: 1,
        config_sha256: canonicalJson(toJsonValue(frozen)).hash,
        input_sha256: 'a'.repeat(64),
        preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
        release_hash: launch.artifact_sha256,
        redaction_checked: true,
        attempts: [
          {
            trial_id: trial,
            attempt: 1,
            status: 'completed',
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
      await admin.execute(sql`INSERT INTO malm.attempts(
      org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,
      status,controller_id,controller_epoch,lease_expires_at,launch_intent,
      may_have_started,sandbox,retention_state,checkpoint,capture,released_at)
      VALUES (${org},${scope.execution_id},${trial},1,${scope.request_id},${'a'.repeat(64)},0,0,${ordinal + 1},
      'completed',${scope.controller_id},1,clock_timestamp(),${toJsonValue(kubernetesIntentRecord(launch))}::jsonb,
      true,${toJsonValue(kubernetesSandboxRecord(identity, launch.intent_id))}::jsonb,'released',${toJsonValue(checkpoint)}::jsonb,${toJsonValue(capture)}::jsonb,clock_timestamp())`);
      return checkpoint;
    };
    const checkpoints = new Map<string, { key: string; bytes: number; sha256: string }>();
    const save = async (
      trial: string,
      {
        revision,
        verdict,
        grade,
      }: { revision: number; verdict: 'passed' | 'failed'; grade: string },
    ) => {
      const checkpoint = checkpoints.get(trial);
      expect.assert(checkpoint);
      const request = randomUUID();
      const head = controllerSavedTrialHeadSchema.parse({
        ...scope,
        request_id: request,
        action_revision: revision,
        protocol: 'controller_saved_trial_head_v1',
        grade_id: randomUUID(),
        trial_id: trial,
        attempt: 1,
        source_sha256: checkpoint.sha256,
        checkpoint,
        grade_sha256: grade,
        verdict,
      });
      await admin.execute(sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES (${request},${scope.execution_id},${org},'grade',${toJsonValue({ action_revision: revision, request_id: request, request_hash: 'a'.repeat(64) })}::jsonb,${toJsonValue(resources)}::jsonb,${'a'.repeat(64)})`);
      await admin.execute(sql`INSERT INTO malm.trial_actions(
      org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,
      native_checkpoint,state,checkpoint,outcome)
      VALUES (${org},${scope.execution_id},${request},${trial},1,'grade',${randomUUID()},
      ${toJsonValue(checkpoint)}::jsonb,'verified',${toJsonValue(checkpoint)}::jsonb,${toJsonValue(head)}::jsonb)`);
      return head;
    };

    await admin.execute(sql`DELETE FROM malm.attempts WHERE execution_id=${scope.execution_id}`);
    for (const [ordinal, trial] of trials.entries()) {
      checkpoints.set(trial, await started(trial, ordinal));
    }
    await closedWork('execute', 2, scope.request_id);
    await admin.execute(sql`UPDATE malm.executions
    SET config=${toJsonValue(frozen)}::jsonb,
      selection=jsonb_build_object('manifest',${toJsonValue(selection)}::jsonb,'trials',${JSON.stringify(inlineSelection(scope.execution_id, frozen, selection))}::jsonb),
      materialized_count=${trials.length},is_materialized=true
    WHERE id=${scope.execution_id}`);
    await admin.execute(sql`UPDATE malm.execution_states
    SET preparation=${toJsonValue(preparedCandidate)}::jsonb WHERE org_id=${org} AND execution_id=${scope.execution_id}`);

    const older = await save(trialA, { revision: 1, verdict: 'failed', grade: '1'.repeat(64) });
    await save(trialA, { revision: 3, verdict: 'passed', grade: '2'.repeat(64) });
    await save(trialB, { revision: 1, verdict: 'failed', grade: '5'.repeat(64) });
    const exact = await save(trialB, { revision: 2, verdict: 'passed', grade: '3'.repeat(64) });
    await save(trialC, { revision: 3, verdict: 'passed', grade: '4'.repeat(64) });

    expect(await claimControllerReport(controller, scope)).toMatchObject({
      phase: 'report',
      report: { before_ordinal: 4 },
    });

    const page = await readControllerReportPage(controller, scope);
    expect.assert(page);
    expect(
      page.entries.map(({ ordinal, grading_revision: head }) => ({
        ordinal,
        action_revision: head?.action_revision ?? null,
        verdict: head?.verdict ?? null,
      })),
    ).toStrictEqual([
      { ordinal: 0, action_revision: 1, verdict: 'failed' },
      { ordinal: 1, action_revision: 2, verdict: 'passed' },
      { ordinal: 2, action_revision: null, verdict: null },
      { ordinal: 3, action_revision: null, verdict: null },
    ]);
    expect(page.entries[0]?.grading_revision).toStrictEqual(older);
    expect(page.entries[1]?.grading_revision).toStrictEqual(exact);

    const encoded = canonicalJson(toJsonValue(page));
    const pageRef = {
      key: controllerReportKey(scope, encoded.hash, 'page'),
      sha256: encoded.hash,
      bytes: encoded.bytes.length,
    };
    const first = page.entries[0];
    expect.assert(first);
    await grantControllerReportTransfer(controller, scope, {
      reference: pageRef,
      kind: 'page',
      nextOrdinal: first.ordinal,
      entries: page.entries.length,
    });
    await acknowledgeControllerReportPage(controller, scope, pageRef);
    expect(await readControllerReportPage(controller, scope)).toBeNull();

    const summary = await readControllerReportSummary(controller, scope);
    expect(summary.status).toBe('completed');
    expect(summary.progress.total).toBe(4);
    expect(summary.grading).toStrictEqual({ total: 4, passed: 1, failed: 1, incomplete: 2 });
  });
});
