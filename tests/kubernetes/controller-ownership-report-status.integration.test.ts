import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { readExecution } from '../../apps/api/src/evals/executions/service.ts';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionCheckpointSchema,
  controllerSavedTrialHeadSchema,
  sealTrialSelection,
} from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { markControllerActionUncertain } from '../../apps/api/src/evals/executions/controller/actions/ownership.ts';
import {
  controllerReportFailureIsPermanent,
  controllerReportKey,
  handleControllerReportFailure,
  pendingControllerReports,
} from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import {
  acknowledgeControllerReportPage,
  grantControllerReportTransfer,
  readControllerReportPage,
} from '../../apps/api/src/evals/executions/controller/actions/report-pages.ts';
import {
  commitControllerReport,
  readControllerReportSummary,
} from '../../apps/api/src/evals/executions/controller/actions/report-commit.ts';

import {
  useControllerDatabase,
  org,
  evaluation,
  trialId,
  resources,
  admin,
  controller,
  api,
  seed,
  reportSnapshot,
  pendingReportsFor,
  seedReport,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)('controller ownership on actual isolated PostgreSQL: report status', () => {
  useControllerDatabase();

  test('settles a live report whose frozen evidence is permanently unavailable', async () => {
    // Base reproduction: the pre-fix catch recorded `unknown`, so every controller tick
    // reselected the same failing report.
    const reproduced = await seedReport({ evidence: 'missing-checkpoint' });
    for (let tick = 0; tick < 3; tick++) {
      const failure = await readControllerReportPage(controller, reproduced.scope).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: 'TRIAL_CHECKPOINT_UNAVAILABLE' });
      await markControllerActionUncertain(controller, reproduced.scope);
      expect(await pendingReportsFor(reproduced.scope)).toStrictEqual([
        { ...reproduced.action, state: 'unknown' },
      ]);
    }

    // The permanent failure is recorded once and the execution settles as failed, including
    // the unmaterialized slots the commit path also settles.
    const live = await seedReport({
      selection: [trialId, 'scenario-0-coding-agent-0-repeat-2'],
      evidence: 'missing-checkpoint',
    });
    const failure = await readControllerReportPage(controller, live.scope).catch(
      (error: unknown) => error,
    );
    expect(controllerReportFailureIsPermanent(failure)).toBe(true);
    expect(controllerReportFailureIsPermanent(new Error('object storage unavailable'))).toBe(false);
    await handleControllerReportFailure(controller, live.scope, failure);
    for (let tick = 0; tick < 3; tick++) {
      expect(await pendingReportsFor(live.scope)).toStrictEqual([]);
    }
    expect(await reportSnapshot(live.scope.execution_id)).toStrictEqual({
      status: 'failed',
      work_state: 'queued',
      action_state: 'unknown',
      failure: 'report_evidence_unavailable',
      unmaterialized: 'failed',
      report_ready: false,
    });
    // Re-running the catch is idempotent.
    await handleControllerReportFailure(controller, live.scope, failure);
    expect(await reportSnapshot(live.scope.execution_id)).toStrictEqual({
      status: 'failed',
      work_state: 'queued',
      action_state: 'unknown',
      failure: 'report_evidence_unavailable',
      unmaterialized: 'failed',
      report_ready: false,
    });

    // A cancellation request keeps its terminal status.
    const cancelled = await seedReport({
      selection: [trialId, 'scenario-0-coding-agent-0-repeat-2'],
      evidence: 'missing-checkpoint',
    });
    await admin.execute(
      sql`UPDATE malm.executions SET status='stopping',cancel_requested_at=clock_timestamp() WHERE id=${cancelled.scope.execution_id}`,
    );
    const cancelledFailure = await readControllerReportPage(controller, cancelled.scope).catch(
      (error: unknown) => error,
    );
    expect(controllerReportFailureIsPermanent(cancelledFailure)).toBe(true);
    await handleControllerReportFailure(controller, cancelled.scope, cancelledFailure);
    expect(await pendingReportsFor(cancelled.scope)).toStrictEqual([]);
    expect(await reportSnapshot(cancelled.scope.execution_id)).toStrictEqual({
      status: 'cancelled',
      work_state: 'queued',
      action_state: 'unknown',
      failure: 'report_evidence_unavailable',
      unmaterialized: 'cancelled',
      report_ready: false,
    });
  });

  test('keeps a schema mismatch retryable while its evidence checks stay permanent', async () => {
    const drifted = await seedReport({ evidence: 'shape-drift' });
    const failure = await readControllerReportPage(controller, drifted.scope).catch(
      (error: unknown) => error,
    );
    // Same public code, but schema drift is recoverable and must keep retrying.
    expect(failure).toMatchObject({ code: 'TRIAL_CHECKPOINT_UNAVAILABLE' });
    expect(controllerReportFailureIsPermanent(failure)).toBe(false);
    await handleControllerReportFailure(controller, drifted.scope, failure);
    expect(await reportSnapshot(drifted.scope.execution_id)).toStrictEqual({
      status: 'unknown',
      work_state: 'queued',
      action_state: 'unknown',
      failure: null,
      unmaterialized: 'none',
      report_ready: false,
    });
    expect(await pendingReportsFor(drifted.scope)).toStrictEqual([
      { ...drifted.action, state: 'unknown' },
    ]);
  });

  test('keeps a transient report error retryable and settles it on the next attempt', async () => {
    const retried = await seedReport();
    const transient = new Error('storage temporarily unavailable');
    expect(controllerReportFailureIsPermanent(transient)).toBe(false);
    await handleControllerReportFailure(controller, retried.scope, transient);
    expect(await pendingReportsFor(retried.scope)).toStrictEqual([
      { ...retried.action, state: 'unknown' },
    ]);
    expect(await reportSnapshot(retried.scope.execution_id)).toStrictEqual({
      status: 'unknown',
      work_state: 'queued',
      action_state: 'unknown',
      failure: null,
      unmaterialized: 'none',
      report_ready: false,
    });

    // The retry reads, acknowledges and commits the report normally.
    const page = await readControllerReportPage(controller, retried.scope);
    expect.assert(page);
    const encoded = canonicalJson(toJsonValue(page));
    const pageRef = {
      key: controllerReportKey(retried.scope, encoded.hash, 'page'),
      sha256: encoded.hash,
      bytes: encoded.bytes.length,
    };
    const first = page.entries[0];
    expect.assert(first);
    await grantControllerReportTransfer(controller, retried.scope, {
      reference: pageRef,
      kind: 'page',
      nextOrdinal: first.ordinal,
      entries: page.entries.length,
    });
    await acknowledgeControllerReportPage(controller, retried.scope, pageRef);
    const html = '<html>fixture</html>';
    const summary = await readControllerReportSummary(controller, retried.scope);
    const manifest = controllerExecutionCheckpointSchema.parse({
      ...summary,
      inline_report_html: html,
      files: [
        { path: 'report.html', bytes: Buffer.byteLength(html), sha256: sha256(Buffer.from(html)) },
      ],
    });
    const manifestBody = canonicalJson(toJsonValue(manifest));
    const manifestRef = {
      key: controllerReportKey(retried.scope, manifestBody.hash, 'manifest'),
      sha256: manifestBody.hash,
      bytes: manifestBody.bytes.length,
    };
    await grantControllerReportTransfer(controller, retried.scope, {
      reference: manifestRef,
      kind: 'manifest',
      nextOrdinal: 0,
      entries: 0,
    });
    await commitControllerReport(controller, retried.scope, { manifest, reference: manifestRef });
    expect(await reportSnapshot(retried.scope.execution_id)).toStrictEqual({
      status: 'failed',
      work_state: 'queued',
      action_state: 'finished',
      failure: null,
      unmaterialized: 'none',
      report_ready: true,
    });
    expect(await pendingReportsFor(retried.scope)).toStrictEqual([]);
    expect(
      (await pendingControllerReports(controller, retried.scope.controller_id)).filter(
        ({ execution_id }) => execution_id === retried.scope.execution_id,
      ),
    ).toStrictEqual([]);
  });

  test('status verdicts use the latest verified grade for the exact attempt checkpoint', async () => {
    const scenario = config.scenarios[0];
    expect.assert(scenario);
    const source = { key: 'fixture/source.json', bytes: 128, sha256: '1'.repeat(64) };
    const artifact = { key: 'fixture/grade.json', bytes: 128, sha256: '2'.repeat(64) };
    const captureOutcome = (attempt: number, verdict: 'passed' | 'failed') => ({
      manifest_sha256: source.sha256,
      trial_id: trialId,
      attempt: attempt,
      grade_sha256: '3'.repeat(64),
      verdict,
    });
    const prepare = async (
      target: Awaited<ReturnType<typeof seed>>,
      revision: number,
      attempt: number,
    ) => {
      const selected = [
        {
          trial_id: target.trial_id,
          scenario_id: scenario.id,
          coding_agent_index: 0,
          repetition: 1,
          attempt: attempt,
        },
      ];
      await admin.execute(
        sql`UPDATE malm.executions SET status='completed',selection=jsonb_set(selection,'{trials}',${JSON.stringify(selected)}::jsonb) WHERE id=${target.execution_id}`,
      );
      await admin.execute(
        sql`UPDATE malm.execution_requests r SET request=jsonb_set(jsonb_set(r.request,'{action_revision}',to_jsonb(${revision}::int)),'{state}','"finished"'::jsonb) FROM malm.executions e WHERE r.org_id=e.org_id AND r.id=e.current_request_id AND e.id=${target.execution_id}`,
      );
    };
    const complete = async (
      target: Awaited<ReturnType<typeof seed>>,
      {
        attempt,
        checkpoint,
        outcome,
      }: {
        attempt: number;
        checkpoint: typeof source;
        outcome: ReturnType<typeof captureOutcome>;
      },
    ) => {
      await admin.execute(
        sql`UPDATE malm.attempts SET status='completed',controller_id=${target.controller_id},controller_epoch=1,lease_expires_at=clock_timestamp(),released_at=clock_timestamp(),retention_state='released',checkpoint=${toJsonValue(checkpoint)}::jsonb,capture=${toJsonValue({ protocol: 'trial_capture_state_v1', outcome })}::jsonb WHERE execution_id=${target.execution_id} AND trial_id=${target.trial_id} AND attempt=${attempt}`,
      );
    };
    const grade = async (
      target: Awaited<ReturnType<typeof seed>>,
      input: {
        request: string;
        revision: number;
        attempt: number;
        source: typeof source;
        artifact: typeof artifact;
        verdict: 'passed' | 'failed';
      },
    ) => {
      const head = controllerSavedTrialHeadSchema.parse({
        org_id: org,
        evaluation_id: evaluation,
        execution_id: target.execution_id,
        request_id: input.request,
        controller_id: target.controller_id,
        action_revision: input.revision,
        protocol: 'controller_saved_trial_head_v1',
        grade_id: randomUUID(),
        trial_id: target.trial_id,
        attempt: input.attempt,
        source_sha256: input.source.sha256,
        checkpoint: input.artifact,
        grade_sha256: '4'.repeat(64),
        verdict: input.verdict,
      });
      await admin.execute(sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES (${input.request},${target.execution_id},${org},'grade',${toJsonValue({ action_revision: input.revision, request_id: input.request, request_hash: 'a'.repeat(64), baseline: { manifest_sha256: input.source.sha256 } })}::jsonb,${toJsonValue(resources)}::jsonb,${'a'.repeat(64)})`);
      await admin.execute(
        sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,checkpoint,outcome,model_budget) VALUES (${org},${target.execution_id},${input.request},${target.trial_id},${input.attempt},'grade',${randomUUID()},${toJsonValue(input.source)}::jsonb,'verified',${toJsonValue(input.artifact)}::jsonb,${toJsonValue(head)}::jsonb,'{"calls":0,"tokens":0}'::jsonb)`,
      );
    };
    const readStatus = async (executionId: string) => {
      const result = await inOrganization(
        api,
        { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org },
        (client, organization) =>
          readExecution(client, organization, {
            params: { orgId: org, evaluationId: evaluation, executionId },
            includeStatus: true,
          }),
      );
      return result.kubernetes_status;
    };

    const exact = await seed(randomUUID(), 'kubernetes_v1');
    await complete(exact, { attempt: 1, checkpoint: source, outcome: captureOutcome(1, 'passed') });
    await admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget) VALUES (${org},${exact.execution_id},${exact.trial_id},2,${randomUUID()},${'a'.repeat(64)},0,0,1,'queued','{"calls":0,"tokens":0}'::jsonb)`,
    );
    await prepare(exact, 2, 2);
    await complete(exact, { attempt: 2, checkpoint: source, outcome: captureOutcome(2, 'passed') });
    await grade(exact, {
      request: randomUUID(),
      revision: 2,
      attempt: 1,
      source,
      artifact,
      verdict: 'failed',
    });
    const exactStatus = await readStatus(exact.execution_id);
    expect.assert(exactStatus);
    expect(exactStatus.verdicts).toStrictEqual({ passed: 1, failed: 0, incomplete: 0 });

    const latest = await seed(randomUUID(), 'kubernetes_v1');
    await prepare(latest, 3, 1);
    await complete(latest, {
      attempt: 1,
      checkpoint: source,
      outcome: captureOutcome(1, 'passed'),
    });
    await grade(latest, {
      request: randomUUID(),
      revision: 2,
      attempt: 1,
      source,
      artifact: { ...artifact, sha256: '5'.repeat(64) },
      verdict: 'passed',
    });
    await grade(latest, {
      request: randomUUID(),
      revision: 3,
      attempt: 1,
      source,
      artifact,
      verdict: 'failed',
    });
    const latestStatus = await readStatus(latest.execution_id);
    expect.assert(latestStatus);
    expect(latestStatus.verdicts).toStrictEqual({ passed: 0, failed: 1, incomplete: 0 });

    const provenance = await seed(randomUUID(), 'kubernetes_v1');
    await prepare(provenance, 2, 1);
    await complete(provenance, {
      attempt: 1,
      checkpoint: source,
      outcome: captureOutcome(1, 'passed'),
    });
    await grade(provenance, {
      request: randomUUID(),
      revision: 2,
      attempt: 1,
      source: { ...source, sha256: '6'.repeat(64) },
      artifact,
      verdict: 'failed',
    });
    const provenanceStatus = await readStatus(provenance.execution_id);
    expect.assert(provenanceStatus);
    expect(provenanceStatus.verdicts).toStrictEqual({ passed: 0, failed: 0, incomplete: 1 });
  });

  test('an empty matrix reads as its sealed selection without a synthetic attempt', async () => {
    const empty = await seed(randomUUID(), 'kubernetes_v1');
    const manifest = sealTrialSelection({ ...config, evaluation_id: evaluation }, [trialId]);
    await admin.execute(
      sql`UPDATE malm.executions SET selection=jsonb_set(selection,'{manifest}',${JSON.stringify(manifest)}::jsonb),materialized_count=0,is_materialized=false WHERE id=${empty.execution_id}`,
    );
    await admin.execute(sql`DELETE FROM malm.attempts WHERE execution_id=${empty.execution_id}`);
    const execution = await inOrganization(
      api,
      { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org },
      (client, organization) =>
        readExecution(client, organization, {
          params: { orgId: org, evaluationId: evaluation, executionId: empty.execution_id },
          includeStatus: true,
        }),
    );
    expect(execution.kubernetes_status).toMatchObject({
      stage: 'queued',
      total: manifest.count,
      trials: { queued: manifest.count },
    });
  });
});
