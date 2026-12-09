import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { admitControllerRerun } from '../../apps/api/src/evals/executions/controller/actions/rerun.ts';
import { admitControllerSavedAction } from '../../apps/api/src/evals/executions/controller/actions/admission.ts';
import { sealTrialSelection } from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { markControllerActionUncertain } from '../../apps/api/src/evals/executions/controller/actions/ownership.ts';
import {
  claimControllerSavedAction,
  pendingControllerSavedActions,
  readControllerSavedWork,
} from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import { grantControllerSavedGrade } from '../../apps/api/src/evals/executions/controller/actions/saved-grade.ts';

import {
  useControllerDatabase,
  org,
  evaluation,
  resources,
  preparedImageFixture,
  admin,
  controller,
  api,
  seed,
} from './controller-ownership.fixture.ts';

describe.skipIf(!dbUrl)('controller ownership on actual isolated PostgreSQL: saved review', () => {
  useControllerDatabase();

  test.each(['completed', 'unknown'])(
    'a 65-trial saved Kubernetes rerun preserves every original from a finalized %s execution',
    async (status) => {
      const claim = await seed(randomUUID(), 'kubernetes_v1');
      const count = 65;
      const baseline = 'd'.repeat(64);
      const checkpoint = { key: 'fixture/capture.json', bytes: 256, sha256: baseline };
      const action = {
        protocol: 'controller_execution_action_v1',
        scope: {
          org_id: org,
          evaluation_id: evaluation,
          execution_id: claim.execution_id,
          request_id: claim.request_id,
          action_revision: 1,
          controller_id: claim.controller_id,
        },
        phase: 'report',
        state: 'finished',
        artifact_sha256: 'c'.repeat(64),
        resources,
        lease_expires_at: new Date(Date.now() + 120000).toISOString(),
        report: {
          before_ordinal: 0,
          entries: count,
          bytes: 0,
          operations: 0,
          head: checkpoint,
          inflight: null,
          final_checkpoint: checkpoint,
        },
      };
      const manifest = sealTrialSelection(
        {
          ...config,
          evaluation_id: evaluation,
          settings: { ...config.settings, repetitions: count },
        },
        Array.from(
          { length: count },
          (_, index) => `scenario-0-coding-agent-0-repeat-${String(index + 1)}`,
        ),
      );
      await admin.execute(
        sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp() WHERE execution_id=${claim.execution_id}`,
      );
      await admin.execute(sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget,released_at)
    SELECT ${org},${claim.execution_id},'scenario-0-coding-agent-0-repeat-'||i,1,${claim.request_id},${'a'.repeat(64)},0,0,i,'completed','{"calls":0,"tokens":0}',clock_timestamp()
    FROM generate_series(2,${count}) i`);
      await admin.execute(sql`UPDATE malm.executions SET status=${status},
    selection=${JSON.stringify({ manifest, trials: [] })}::jsonb,materialized_count=${count},is_materialized=true,
    config=jsonb_set(config,'{settings,repetitions}',to_jsonb(${count}::int))
    WHERE id=${claim.execution_id}`);
      await admin.execute(sql`UPDATE malm.execution_states SET preparation=${JSON.stringify(preparedCandidate)}::jsonb,prepared_image=${JSON.stringify(preparedImageFixture)}::jsonb,
    checkpoint=${JSON.stringify(checkpoint)}::jsonb,
    result_head=${JSON.stringify({ protocol: 'controller_execution_results_v1', org_id: org, evaluation_id: evaluation, execution_id: claim.execution_id, request_id: claim.request_id, action_revision: 1, controller_id: claim.controller_id, manifest_sha256: baseline, checkpoint, status: 'completed' })}::jsonb,
    action=${JSON.stringify(action)}::jsonb WHERE org_id=${org} AND execution_id=${claim.execution_id}`);
      const request = randomUUID();
      const selection = Array.from({ length: count }, (_, index) => ({
        trial_id: `scenario-0-coding-agent-0-repeat-${String(index + 1)}`,
        attempt: 1,
      }));
      const body = {
        request_id: request,
        expected_revision: 1,
        baseline_sha256: baseline,
        trials: selection,
      };
      const traceparent = '00-11111111111111111111111111111111-1111111111111111-01';
      const duplicate = '00-22222222222222222222222222222222-2222222222222222-01';
      const rerun = (target: string, trace?: string) =>
        inOrganization(api, { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org }, (tx) =>
          admitControllerRerun(
            tx,
            target,
            evaluation,
            claim.execution_id,
            body,
            'e'.repeat(64),
            { kind: 'api-key', id: 'fixture-key' },
            trace,
          ),
        );
      if (status === 'unknown') {
        const capture = {
          protocol: 'trial_capture_state_v1',
          verified: checkpoint,
          stop_proof: {},
          release_proof: {},
          release_receipt_pending: true,
        };
        await admin.execute(sql`UPDATE malm.attempts SET status='unknown',retention_state='released',
      controller_id=${claim.controller_id},controller_epoch=1,lease_expires_at=clock_timestamp(),
      checkpoint=${JSON.stringify(checkpoint)}::jsonb,capture=${JSON.stringify(capture)}::jsonb
      WHERE execution_id=${claim.execution_id}`);
        await expect(rerun(org)).rejects.toMatchObject({
          status: 409,
          code: 'EXECUTION_RERUN_ACTION_HELD',
        });
        await admin.execute(sql`UPDATE malm.attempts SET capture=jsonb_set(capture,'{release_receipt_pending}','false')
      WHERE execution_id=${claim.execution_id}`);
      }
      const accepted = await rerun(org, traceparent);
      expect(accepted.work_request).toMatchObject({
        request_id: request,
        traceparent,
      });
      const replay = await rerun(org, duplicate);
      expect(replay).toStrictEqual(accepted);
      await expect(rerun(randomUUID())).rejects.toMatchObject({
        status: 404,
        code: 'EXECUTION_RERUN_NOT_FOUND',
      });
      expect(
        (
          await admin.execute(
            sql`SELECT attempt AS attempt,status,model_budget,count(*)::int AS count FROM malm.attempts WHERE execution_id=${claim.execution_id} GROUP BY 1,2,3 ORDER BY attempt,status`,
          )
        ).rows,
      ).toStrictEqual([
        status === 'unknown'
          ? {
              attempt: 1,
              status: 'unknown',
              model_budget: { calls: 0, tokens: 0 },
              count,
            }
          : {
              attempt: 1,
              status: 'completed',
              model_budget: { calls: 0, tokens: 0 },
              count,
            },
        { attempt: 2, status: 'queued', model_budget: { calls: 0, tokens: 0 }, count },
      ]);
    },
  );

  test('saved reviewing admits only completed attempts from a finalized unknown execution', async () => {
    const claim = await seed(randomUUID(), 'kubernetes_v1');
    const baseline = 'd'.repeat(64);
    const count = 65;
    const frozen = {
      ...config,
      evaluation_id: evaluation,
      settings: { repetitions: count, concurrency: 30 },
    };
    const selection = Array.from({ length: count }, (_, i) => ({
      trial_id: 'scenario-0-coding-agent-0-repeat-' + String(i + 1),
      attempt: 1,
    }));
    const manifest = sealTrialSelection(
      frozen,
      selection.map(({ trial_id }) => trial_id),
    );

    const checkpoint = { key: 'fixture/capture.json', bytes: 256, sha256: baseline };
    const capture = {
      protocol: 'trial_capture_state_v1',
      release_receipt_pending: false,
      verified: checkpoint,
      manifest: {
        redaction_checked: true,
        attempts: [{ judge_state: { path: 'state.json', sha256: baseline } }],
      },
    };
    const action = {
      protocol: 'controller_execution_action_v1',
      scope: {
        org_id: org,
        evaluation_id: evaluation,
        execution_id: claim.execution_id,
        request_id: claim.request_id,
        action_revision: 1,
        controller_id: claim.controller_id,
      },
      phase: 'report',
      state: 'finished',
      artifact_sha256: 'c'.repeat(64),
      resources,
      lease_expires_at: new Date(Date.now() + 120000).toISOString(),
      report: {
        before_ordinal: 0,
        entries: count,
        bytes: 0,
        operations: 0,
        head: checkpoint,
        inflight: null,
        final_checkpoint: checkpoint,
      },
    };
    await admin.execute(sql`UPDATE malm.attempts SET status='unknown',released_at=clock_timestamp(),
    retention_state='released',controller_id=${claim.controller_id},controller_epoch=1,
    lease_expires_at=clock_timestamp(),checkpoint=${JSON.stringify(checkpoint)}::jsonb,capture=${JSON.stringify(capture)}::jsonb
    WHERE execution_id=${claim.execution_id}`);
    await admin.execute(sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget,released_at,retention_state,controller_id,controller_epoch,lease_expires_at,checkpoint,capture)
    SELECT ${org},${claim.execution_id},'scenario-0-coding-agent-0-repeat-'||i,1,${claim.request_id},${'a'.repeat(64)},0,0,i,'completed','{"calls":0,"tokens":0}',clock_timestamp(),'released',${claim.controller_id},1,clock_timestamp(),${JSON.stringify(checkpoint)}::jsonb,${JSON.stringify(capture)}::jsonb
    FROM generate_series(2,${count}) i`);
    await admin.execute(sql`UPDATE malm.executions SET status='unknown',
    config=${JSON.stringify(frozen)}::jsonb,
    selection=${JSON.stringify({ manifest, trials: [] })}::jsonb,
    materialized_count=${count},is_materialized=true
    WHERE id=${claim.execution_id}`);
    await admin.execute(sql`UPDATE malm.execution_states SET
    checkpoint=${JSON.stringify(checkpoint)}::jsonb,
    result_head=${JSON.stringify({ protocol: 'controller_execution_results_v1', org_id: org, evaluation_id: evaluation, execution_id: claim.execution_id, request_id: claim.request_id, action_revision: 1, controller_id: claim.controller_id, manifest_sha256: baseline, checkpoint, status: 'completed' })}::jsonb,
    action=${JSON.stringify(action)}::jsonb WHERE org_id=${org} AND execution_id=${claim.execution_id}`);
    const request = randomUUID();
    const body = {
      request_id: request,
      expected_revision: 1,
      baseline_sha256: baseline,
      trials: selection,
    };
    const traceparent = '00-11111111111111111111111111111111-1111111111111111-01';
    const duplicate = '00-22222222222222222222222222222222-2222222222222222-01';
    const submit = (action: 'judge' | 'grade', target: string, trace?: string) =>
      inOrganization(api, { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org }, (tx) =>
        admitControllerSavedAction(
          action,
          tx,
          target,
          evaluation,
          claim.execution_id,
          body,
          'e'.repeat(64),
          { kind: 'api-key', id: 'fixture-key' },
          trace,
        ),
      );
    await expect(submit('judge', org)).rejects.toMatchObject({
      status: 409,
      code: 'EXECUTION_ACTION_SELECTION_INVALID',
    });
    await admin.execute(
      sql`UPDATE malm.attempts SET status='completed' WHERE execution_id=${claim.execution_id}`,
    );
    await expect(submit('grade', org)).rejects.toMatchObject({
      status: 409,
      code: 'EXECUTION_ACTION_HELD',
    });
    await expect(submit('judge', randomUUID())).rejects.toMatchObject({
      status: 404,
      code: 'EXECUTION_NOT_FOUND',
    });
    const accepted = await submit('judge', org, traceparent);
    expect(accepted.work_request).toMatchObject({
      request_id: request,
      action: 'judge',
      traceparent,
    });
    const replay = await submit('judge', org, duplicate);
    expect(replay).toStrictEqual(accepted);
    const candidate = (await pendingControllerSavedActions(controller, claim.controller_id)).find(
      ({ execution_id }) => execution_id === claim.execution_id,
    );
    expect.assert(candidate);
    const { resources: candidateResources, ...scope } = candidate;
    expect(candidateResources.concurrency).toBe(30);
    const manual = await claimControllerSavedAction(controller, scope, {
      artifact: baseline,
      concurrency: 30,
    });
    expect(manual?.resources.concurrency).toBe(30);
    const work = await readControllerSavedWork(controller, scope);
    expect(work.trials).toHaveLength(count);
    const fingerprint = 'e'.repeat(64);
    for (const trial of work.trials.slice(0, 30)) {
      expect(
        await grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, fingerprint),
      ).toBe(true);
    }
    expect(
      await grantControllerSavedGrade(controller, { scope, trial: claim.trial_id }, fingerprint),
    ).toBe(false);
    await markControllerActionUncertain(controller, scope);
    const retained = await readControllerSavedWork(controller, scope);
    expect(retained.trials.filter(({ state }) => state === 'requested')).toHaveLength(30);
    await expect(
      grantControllerSavedGrade(controller, { scope, trial: claim.trial_id }, fingerprint),
    ).rejects.toMatchObject({
      code: 'EXECUTION_OWNERSHIP_STALE',
    });
    expect(
      (
        await admin.execute(
          sql`SELECT status,attempt AS attempt,count(*)::int AS count FROM malm.attempts WHERE execution_id=${claim.execution_id} GROUP BY 1,2`,
        )
      ).rows,
    ).toStrictEqual([{ status: 'completed', attempt: 1, count }]);
  });
});
