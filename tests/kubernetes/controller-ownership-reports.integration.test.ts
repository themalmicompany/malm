import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { readExecution } from '../../apps/api/src/evals/executions/service.ts';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerExecutionCheckpointSchema,
  sealTrialSelection,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  renewControllerAction,
  markControllerActionUncertain,
  pendingControllerActionRecoveries,
} from '../../apps/api/src/evals/executions/controller/actions/ownership.ts';
import {
  claimControllerReport,
  claimUnownedControllerReport,
  controllerReportKey,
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
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)('controller ownership on actual isolated PostgreSQL: reports', () => {
  useControllerDatabase();

  test('records report claim and final commit once per report request revision', async () => {
    const seeded = await seed(randomUUID(), 'kubernetes_v1');
    const scope = {
      org_id: seeded.org_id,
      evaluation_id: evaluation,
      execution_id: seeded.execution_id,
      request_id: seeded.request_id,
      controller_id: seeded.controller_id,
      action_revision: 1,
    };
    const timing = async (request: string) => {
      const rows = (
        await admin.execute(
          sql`SELECT claimed_at,committed_at FROM malm.report_timings WHERE execution_id=${scope.execution_id} AND request_id=${request}`,
        )
      ).rows;
      return rows;
    };
    const revisions = async () => {
      const result = await admin.execute(
        sql`SELECT count(*) AS total FROM malm.report_timings WHERE execution_id=${scope.execution_id}`,
      );
      return Number(result.rows[0]?.['total']);
    };
    const closed = (target: { request_id: string; action_revision: number }) =>
      controllerExecutionActionSchema.parse({
        protocol: 'controller_execution_action_v1',
        scope: { ...scope, ...target },
        phase: 'trials',
        state: 'finished',
        artifact_sha256: 'b'.repeat(64),
        resources,
        lease_expires_at: new Date(Date.now() + 120000).toISOString(),
      });
    const closedWork = async ({
      action,
      revision,
      request,
      extra = {},
    }: {
      action: 'execute' | 'rerun';
      revision: number;
      request: string;
      extra?: Record<string, unknown>;
    }) => {
      const body = {
        action,
        action_revision: revision,
        request_id: request,
        request_hash: 'a'.repeat(64),
        state: 'finished',
        requested_by: { kind: 'api-key', id: 'fixture-key' },
        requested_at: new Date().toISOString(),
        ...extra,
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
        sql`UPDATE malm.execution_states SET action=${toJsonValue(closed({ request_id: request, action_revision: revision }))}::jsonb WHERE org_id=${org} AND execution_id=${scope.execution_id}`,
      );
    };
    const selection = sealTrialSelection({ ...config, evaluation_id: evaluation }, [trialId]);
    await admin.execute(
      sql`UPDATE malm.attempts SET status='failed',released_at=clock_timestamp() WHERE execution_id=${scope.execution_id}`,
    );
    await admin.execute(
      sql`UPDATE malm.executions SET selection=jsonb_set(selection,'{manifest}',${toJsonValue(selection)}::jsonb),materialized_count=1,is_materialized=true WHERE id=${scope.execution_id}`,
    );
    await closedWork({ action: 'execute', revision: 1, request: scope.request_id });
    const heldReview = controllerExecutionActionSchema.parse({
      protocol: 'controller_execution_action_v1',
      phase: 'saved',
      state: 'claimed',
      scope: { ...scope },
      automatic_trial_id: trialId,
      artifact_sha256: 'c'.repeat(64),
      resources,
      saved: { active: false },
      lease_expires_at: new Date(Date.now() + 120000).toISOString(),
    });
    await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,automatic_action,model_budget)
    VALUES (${org},${scope.execution_id},${scope.request_id},${trialId},1,'review',${randomUUID()},'{}'::jsonb,'failed',${toJsonValue(heldReview)}::jsonb,'{"calls":0,"tokens":0}'::jsonb)`);
    expect(
      (await pendingControllerReports(controller, scope.controller_id)).some(
        ({ execution_id }) => execution_id === scope.execution_id,
      ),
    ).toBe(false);
    await expect(claimControllerReport(controller, scope)).rejects.toMatchObject({
      code: 'EXECUTION_REPORT_CONFLICT',
    });
    await admin.execute(
      sql`DELETE FROM malm.trial_actions WHERE execution_id=${scope.execution_id}`,
    );
    await admin.execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,reviewer,model_budget)
    VALUES (${org},${scope.execution_id},${scope.request_id},${trialId},1,'review',${randomUUID()},'{}'::jsonb,'failed',${JSON.stringify({ protocol: 'controller_saved_reviewer_v1', placement_requested: true, launch_requested: true, stop_proof: null, release_proof: null })}::jsonb,'{"calls":0,"tokens":0}'::jsonb)`);
    await expect(claimControllerReport(controller, scope)).rejects.toMatchObject({
      code: 'EXECUTION_REPORT_CONFLICT',
    });
    await admin.execute(
      sql`DELETE FROM malm.trial_actions WHERE execution_id=${scope.execution_id}`,
    );
    expect(await revisions()).toBe(0);
    expect(await claimControllerReport(controller, scope)).toMatchObject({
      phase: 'report',
      report: { before_ordinal: 1 },
    });
    const claimed = await timing(scope.request_id);
    expect(claimed).toHaveLength(1);
    const [claimedRow] = claimed;
    expect.assert(claimedRow);
    expect(claimedRow['claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(claimedRow['committed_at']).toBeNull();
    await claimControllerReport(controller, scope);
    expect(await renewControllerAction(controller, scope)).toBe(true);
    await markControllerActionUncertain(controller, scope);
    expect(await timing(scope.request_id)).toStrictEqual(claimed);

    const page = await readControllerReportPage(controller, scope);
    expect.assert(page);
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
    expect(await timing(scope.request_id)).toStrictEqual(claimed);
    expect(await readControllerReportPage(controller, scope)).toBeNull();

    const html = '<html>fixture</html>';
    const summary = await readControllerReportSummary(controller, scope);
    const manifest = controllerExecutionCheckpointSchema.parse({
      ...summary,
      inline_report_html: html,
      files: [
        { path: 'report.html', bytes: Buffer.byteLength(html), sha256: sha256(Buffer.from(html)) },
      ],
    });
    const manifestBody = canonicalJson(toJsonValue(manifest));
    const manifestRef = {
      key: controllerReportKey(scope, manifestBody.hash, 'manifest'),
      sha256: manifestBody.hash,
      bytes: manifestBody.bytes.length,
    };
    await grantControllerReportTransfer(controller, scope, {
      reference: manifestRef,
      kind: 'manifest',
      nextOrdinal: 0,
      entries: 0,
    });
    await commitControllerReport(controller, scope, { manifest, reference: manifestRef });
    const committed = await timing(scope.request_id);
    expect(committed).toHaveLength(1);
    const [committedRow] = committed;
    expect.assert(committedRow);
    expect(committedRow['claimed_at']).toStrictEqual(claimedRow['claimed_at']);
    expect(committedRow['committed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    await commitControllerReport(controller, scope, { manifest, reference: manifestRef });
    expect(await timing(scope.request_id)).toStrictEqual(committed);
    const reported = await inOrganization(
      api,
      { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org },
      (client, organization) =>
        readExecution(client, organization, {
          params: { orgId: org, evaluationId: evaluation, executionId: scope.execution_id },
          includeStatus: true,
        }),
    );
    expect(reported.kubernetes_status).toMatchObject({
      stage: 'failed',
      report: { ready: true, status: 'failed' },
    });
    expect.assert(summary.grading);
    expect(reported.kubernetes_status?.verdicts).toStrictEqual({
      passed: summary.grading.passed,
      failed: summary.grading.failed,
      incomplete: summary.grading.incomplete,
    });
    expect(JSON.stringify(reported.kubernetes_status)).not.toContain('result_head');

    const scenario = config.scenarios[0];
    expect.assert(scenario);
    const later = randomUUID();
    await admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget,released_at) VALUES (${org},${scope.execution_id},${trialId},2,${later},${'a'.repeat(64)},0,0,1,'completed','{"calls":0,"tokens":0}'::jsonb,clock_timestamp())`,
    );
    await closedWork({
      action: 'rerun',
      revision: 2,
      request: later,
      extra: {
        baseline: { manifest_sha256: manifestRef.sha256, checkpoint: manifestRef },
        rerun_trials: [
          {
            trial_id: trialId,
            scenario_id: scenario.id,
            coding_agent_index: 0,
            repetition: 1,
            attempt: 2,
          },
        ],
      },
    });
    const laterClaim = await claimControllerReport(controller, {
      ...scope,
      request_id: later,
      action_revision: 2,
    });
    expect(laterClaim).toMatchObject({ phase: 'report' });
    expect(await revisions()).toBe(2);
    expect(await timing(scope.request_id)).toStrictEqual(committed);
    const [revised] = await timing(later);
    expect.assert(revised);
    expect(revised['claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(revised['committed_at']).toBeNull();

    const cancelled = await seed(randomUUID(), 'kubernetes_v1');
    await admin.execute(
      sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp() WHERE execution_id=${cancelled.execution_id}`,
    );
    await admin.execute(
      sql`UPDATE malm.executions SET status='cancelled',cancel_requested_at=clock_timestamp(),selection=jsonb_set(selection,'{manifest}',${toJsonValue(selection)}::jsonb),materialized_count=1,is_materialized=true WHERE id=${cancelled.execution_id}`,
    );
    expect(
      await claimUnownedControllerReport(
        controller,
        {
          org_id: cancelled.org_id,
          evaluation_id: evaluation,
          execution_id: cancelled.execution_id,
          request_id: cancelled.request_id,
          controller_id: cancelled.controller_id,
          action_revision: 1,
        },
        'b'.repeat(64),
      ),
    ).toMatchObject({ phase: 'report' });
    const unowned = (
      await admin.execute(
        sql`SELECT claimed_at,committed_at FROM malm.report_timings WHERE execution_id=${cancelled.execution_id} AND request_id=${cancelled.request_id}`,
      )
    ).rows[0];
    expect(unowned?.['claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    expect(unowned?.['committed_at']).toBeNull();
  });

  test('settles a failed report for a terminal execution and keeps retrying a stopping or live one', async () => {
    type ReportScope = z.infer<typeof controllerExecutionActionSchema>['scope'];
    const selection = sealTrialSelection({ ...config, evaluation_id: evaluation }, [trialId]);
    const reportAction = (scope: ReportScope, state: 'claimed' | 'unknown') =>
      controllerExecutionActionSchema.parse({
        protocol: 'controller_execution_action_v1',
        scope,
        phase: 'report',
        state,
        artifact_sha256: 'b'.repeat(64),
        resources,
        lease_expires_at: new Date(Date.now() + 120000).toISOString(),
        report: {
          before_ordinal: 1,
          head: null,
          final_checkpoint: null,
          entries: 0,
          bytes: 0,
          operations: 0,
          inflight: null,
        },
      });
    const pendingFor = async (scope: ReportScope) =>
      (await pendingControllerActionRecoveries(controller, scope.controller_id)).filter(
        (action) => action.scope.execution_id === scope.execution_id,
      );
    const seeded = async (
      status: 'cancelled' | 'stopping' | 'finalizing',
      cancelled: boolean,
      state: 'claimed' | 'unknown',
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
      const action = reportAction(scope, state);
      // Started attempt whose verified evidence never reached the row.
      await admin.execute(
        sql`UPDATE malm.attempts SET status='unknown',may_have_started=true,
        released_at=clock_timestamp(),retention_state='released',controller_id=${scope.controller_id},
        controller_epoch=1,lease_expires_at=clock_timestamp(),checkpoint=NULL,capture=NULL,
        updated_at=clock_timestamp() WHERE execution_id=${scope.execution_id}`,
      );
      await admin.execute(
        sql`UPDATE malm.executions SET status=${status},
        cancel_requested_at=${cancelled ? sql`clock_timestamp()` : sql`NULL`},
        selection=jsonb_set(selection,'{manifest}',${toJsonValue(selection)}::jsonb),materialized_count=1,
        is_materialized=true
        WHERE id=${scope.execution_id}`,
      );
      await admin.execute(
        sql`UPDATE malm.execution_states SET action=${toJsonValue(action)}::jsonb WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`,
      );
      return { scope, action };
    };
    const actionState = async (execution: string) =>
      (
        await admin.execute(
          sql`SELECT s.action->>'state' AS state FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.id=${execution}`,
        )
      ).rows;

    // Production 69e8f6f5: cancelled execution whose report already recorded `unknown`.
    const terminal = await seeded('cancelled', true, 'unknown');
    expect(await pendingFor(terminal.scope)).toStrictEqual([]);

    // A cancelled run that reported `unknown` is moved to `stopping`; it must keep retrying.
    const stopping = await seeded('stopping', true, 'unknown');
    expect(await pendingFor(stopping.scope)).toStrictEqual([stopping.action]);

    const live = await seeded('finalizing', false, 'claimed');
    expect(await pendingFor(live.scope)).toStrictEqual([live.action]);
    await markControllerActionUncertain(controller, live.scope);
    expect(await actionState(live.scope.execution_id)).toStrictEqual([{ state: 'unknown' }]);
    expect(await pendingFor(live.scope)).toStrictEqual([{ ...live.action, state: 'unknown' }]);
  });
});
