import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { admitControllerRerun } from '../../apps/api/src/evals/executions/controller/actions/rerun.ts';
import { admitControllerSavedAction } from '../../apps/api/src/evals/executions/controller/actions/admission.ts';
import {
  trialCaptureKey,
  trialCapturePrefix,
} from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { canonicalJson, jsonObjectSchema, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerExecutionCheckpointSchema,
  controllerSavedIdentity,
  controllerSavedTrialHeadSchema,
  controllerTrialCheckpointSchema,
  sealTrialSelection,
} from '@malm/eval-contracts';
import { buildServers } from '../../apps/api/src/server.ts';
import { dbUrl, runCli } from '../support/disposable-postgres.fixture.ts';
import { markControllerActionUncertain } from '../../apps/api/src/evals/executions/controller/actions/ownership.ts';
import {
  acknowledgeControllerReportPage,
  claimControllerReport,
  commitControllerReport,
  controllerReportKey,
  grantControllerReportTransfer,
  readControllerReportPage,
  readControllerReportSummary,
} from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import {
  claimControllerSavedAction,
  pendingControllerSavedActions,
  commitControllerSavedGrade,
  finishControllerSavedAction,
  grantControllerSavedGrade,
  readControllerSavedWork,
} from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import { createObjectStore } from '@malm/object-storage';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';

import {
  useControllerDatabase,
  org,
  evaluation,
  trialId,
  resources,
  preparedImageFixture,
  admin,
  controller,
  api,
  seed,
  intent,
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
    const manual = await claimControllerSavedAction(controller, scope, baseline, 30);
    expect(manual?.resources.concurrency).toBe(30);
    const work = await readControllerSavedWork(controller, scope);
    expect(work.trials).toHaveLength(count);
    const fingerprint = 'e'.repeat(64);
    for (const trial of work.trials.slice(0, 30)) {
      expect(await grantControllerSavedGrade(controller, scope, trial.trial_id, fingerprint)).toBe(
        true,
      );
    }
    expect(await grantControllerSavedGrade(controller, scope, claim.trial_id, fingerprint)).toBe(
      false,
    );
    await markControllerActionUncertain(controller, scope);
    const retained = await readControllerSavedWork(controller, scope);
    expect(retained.trials.filter(({ state }) => state === 'requested')).toHaveLength(30);
    await expect(
      grantControllerSavedGrade(controller, scope, claim.trial_id, fingerprint),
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

  test('an incomplete review can be previewed and retried on the original retained attempt', async () => {
    const trial = await seed(randomUUID(), 'kubernetes_v1');
    const scope = {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: trial.execution_id,
      request_id: trial.request_id,
      controller_id: trial.controller_id,
      action_revision: 1,
    };
    const frozen = {
      ...config,
      evaluation_id: evaluation,
      scenarios: config.scenarios.map((scenario) => ({
        ...scenario,
        expectations: [{ id: 'outcome', text: 'Check the task result.' }],
      })),
    };
    const selection = sealTrialSelection(frozen, [trialId]);
    const launch = intent();
    const identity = {
      namespace: launch.namespace,
      name: launch.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
    };
    const record = `trials/${trialId}/attempts/1/trial.json`;
    const taskExecution = randomUUID();
    const judgments = `judgments/${trialId}/executions/${taskExecution}`;
    const file = (path: string, value: object) => {
      const { bytes, hash } = canonicalJson(toJsonValue(value));
      return { bytes, ref: { path, sha256: hash, bytes: bytes.byteLength } };
    };
    const checks = file(`${judgments}/checks.json`, {});
    const snapshot = file(`${judgments}/snapshot/manifest.json`, {});
    const timestamp = new Date().toISOString();
    const state = file(`${judgments}/state.json`, {
      version: 1,
      execution_id: trial.execution_id,
      trial_id: trialId,
      task_execution_id: taskExecution,
      policy_version: 'independent-v1',
      advisory: false,
      checks: { path: checks.ref.path, sha256: checks.ref.sha256 },
      status: 'error',
      task_finished_at: timestamp,
      evidence_ready_at: timestamp,
      queued_at: timestamp,
      started_at: timestamp,
      finished_at: timestamp,
      snapshot: { path: `${judgments}/snapshot`, sha256: snapshot.ref.sha256 },
      reviews: [{ expectation_id: 'outcome', status: 'error', attempt_id: null, path: null }],
      error: 'Reviewer stopped before completing the grade.',
    });
    const recordFile = file(record, {
      trial_id: trialId,
      execution_id: trial.execution_id,
      attempt: 1,
      scenario_id: 'scenario-0',
      coding_agent_index: 0,
      repetition: 1,
      status: 'completed',
      harbor_trial_id: taskExecution,
    });
    const reviewState = { path: state.ref.path, sha256: state.ref.sha256 };
    const artifact = launch.artifact_sha256;
    const native = controllerTrialCheckpointSchema.parse({
      ...trial,
      evaluation_id: evaluation,
      controller_epoch: 1,
      owner_epoch: 1,
      protocol: 'trial_capture_v1',
      schema_version: 1,
      sequence: 1,
      status: 'completed',
      action_revision: 1,
      config_sha256: canonicalJson(toJsonValue(frozen)).hash,
      input_sha256: 'a'.repeat(64),
      preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
      release_hash: artifact,
      redaction_checked: true,
      attempts: [
        {
          trial_id: trialId,
          attempt: 1,
          status: 'completed',
          record,
          grade: null,
          judge_state: reviewState,
          recovery: { status: 'not_started', envelope: null, missing: [] },
        },
      ],
      files: [
        { path: 'execution.json', bytes: 10, sha256: 'e'.repeat(64) },
        ...[checks, snapshot, state, recordFile].map(({ ref }) => ref),
      ],
    });
    const encoded = canonicalJson(toJsonValue(native));
    const checkpoint = {
      key: trialCaptureKey(native, encoded.hash),
      bytes: encoded.bytes.byteLength,
      sha256: encoded.hash,
    };
    const capture = {
      protocol: 'trial_capture_state_v1',
      state: 'applied',
      reserved_bytes: 0,
      reserved_operations: 0,
      manifest: native,
      sha256: encoded.hash,
      completed: [],
      active: null,
      verified: checkpoint,
      stop_proof: { identity, node_runtime_absent: true, observed_at: new Date().toISOString() },
      release_receipt_pending: false,
    };
    const closed = controllerExecutionActionSchema.parse({
      protocol: 'controller_execution_action_v1',
      scope,
      phase: 'trials',
      state: 'finished',
      artifact_sha256: artifact,
      resources,
      lease_expires_at: new Date(Date.now() + 120000).toISOString(),
    });
    // Begin with one completed, released trial whose independent grade is incomplete.
    await admin.execute(sql`UPDATE malm.attempts SET status='completed',
    released_at=clock_timestamp(),retention_state='released',controller_id=${scope.controller_id},controller_epoch=1,
    lease_expires_at=clock_timestamp(),may_have_started=true,pod_identity=${toJsonValue(identity)}::jsonb,
    launch_intent=${toJsonValue(launch)}::jsonb,
    checkpoint=${toJsonValue(checkpoint)}::jsonb,capture=${toJsonValue(capture)}::jsonb
    WHERE execution_id=${scope.execution_id}`);
    await admin.execute(sql`UPDATE malm.executions SET status='finalizing',
    config=${toJsonValue(frozen)}::jsonb,
    selection=jsonb_set(selection,'{manifest}',${toJsonValue(selection)}::jsonb),
    materialized_count=1,is_materialized=true WHERE id=${scope.execution_id}`);
    await admin.execute(sql`UPDATE malm.execution_states SET preparation=${toJsonValue(preparedCandidate)}::jsonb,
    action=${toJsonValue(closed)}::jsonb WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`);

    // Serve the retained review source and canonical results published by the report writer.
    const bucket = 'saved-retry';
    const objects = new Map<string, Uint8Array>([[`/${bucket}/${checkpoint.key}`, encoded.bytes]]);
    for (const { bytes, ref } of [checks, snapshot, state, recordFile]) {
      objects.set(`/${bucket}/${trialCapturePrefix(native)}/objects/${ref.sha256}`, bytes);
    }
    const objectServer = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      const object = request.method === 'GET' ? objects.get(decodeURIComponent(path)) : undefined;
      if (!object) {
        response.writeHead(404, { 'content-type': 'application/xml' });
        response.end('<Error><Code>NoSuchKey</Code></Error>');
        return;
      }
      response.writeHead(200, { 'content-length': object.byteLength });
      response.end(object);
    });
    await new Promise<void>((ready) => objectServer.listen(0, '127.0.0.1', ready));
    const address = objectServer.address();
    expect.assert(address && typeof address !== 'string');
    const store = createObjectStore({
      endpoint: `http://127.0.0.1:${String(address.port)}`,
      region: 'test',
      accessKeyId: 'fixture',
      secretAccessKey: 'fixture-only',
    });
    let servers: Awaited<ReturnType<typeof buildServers>> | undefined;
    let home: string | undefined;
    try {
      const publishReport = async (target: typeof scope) => {
        await claimControllerReport(controller, target);
        const page = await readControllerReportPage(controller, target);
        expect.assert(page);
        const retain = (value: object, kind: 'page' | 'manifest') => {
          const bytes = canonicalJson(toJsonValue(value));
          const key = controllerReportKey(target, bytes.hash, kind);
          objects.set(`/${bucket}/${key}`, bytes.bytes);
          return { key, sha256: bytes.hash, bytes: bytes.bytes.byteLength };
        };
        const pageRef = retain(page, 'page');
        await grantControllerReportTransfer(controller, target, pageRef, 'page', 0, 1);
        await acknowledgeControllerReportPage(controller, target, pageRef);
        const html = '<html>Saved-review fixture</html>';
        const manifest = controllerExecutionCheckpointSchema.parse({
          ...(await readControllerReportSummary(controller, target)),
          inline_report_html: html,
          files: [
            {
              path: 'report.html',
              bytes: Buffer.byteLength(html),
              sha256: sha256(Buffer.from(html)),
            },
          ],
        });
        const ref = retain(manifest, 'manifest');
        await grantControllerReportTransfer(controller, target, ref, 'manifest', 0, 0);
        await commitControllerReport(controller, target, manifest, ref);
        return { ref, page };
      };
      const initial = await publishReport(scope);
      servers = await buildServers({
        ...unusedBuiltIn,
        pool: api,
        storage: { store, bucket },
        verifyBuiltInApiKey: (key) => {
          expect(key).toBe('malm_saved-retry-key');
          return Promise.resolve({ actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org });
        },
      });
      const origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
      const directory = await mkdtemp(join(tmpdir(), 'malm-review-retry-'));
      home = directory;
      const cli = async (args: string[], code = 0) => {
        const result = await runCli(origin, args, {
          cwd: directory,
          env: {
            PATH: process.env['PATH'],
            HOME: directory,
            MALM_HOME: directory,
            MALM_API_KEY: 'malm_saved-retry-key',
          },
        });
        expect(result.code, result.stdout + result.stderr).toBe(code);
        const output = jsonObjectSchema.parse(parseJson(result.stdout));
        expect(output['ok']).toBe(true);
        return jsonObjectSchema.parse(output['data']);
      };
      const resultArgs = [
        'execution',
        'results',
        '--evaluation',
        evaluation,
        '--execution',
        scope.execution_id,
        '--check',
      ];
      const incomplete = await cli(resultArgs, 3);
      expect(incomplete).toMatchObject({
        execution_id: scope.execution_id,
        verdict: 'incomplete',
        checkpoint_sha256: initial.ref.sha256,
      });
      const hint = jsonObjectSchema.parse(incomplete['next_action']);
      const argv = hint['argv'];
      expect.assert(
        Array.isArray(argv) && argv.every((arg): arg is string => typeof arg === 'string'),
      );
      expect(argv[0]).toBe('malm');
      expect(argv.slice(-9)).toStrictEqual([
        'execution',
        'review',
        '--evaluation',
        evaluation,
        '--execution',
        scope.execution_id,
        '--trial',
        trialId,
        '--dry-run',
      ]);
      expect(await cli(argv.slice(1))).toMatchObject({
        dry_run: true,
        execution_id: scope.execution_id,
        baseline_sha256: initial.ref.sha256,
        expected_revision: 1,
        task_reruns: false,
        trials: [{ trial_id: trialId, attempt: 1 }],
      });
      expect(
        (
          await admin.execute(sql`SELECT count(*)::int AS count FROM malm.trial_actions
        WHERE execution_id=${scope.execution_id}`)
        ).rows,
      ).toStrictEqual([{ count: 0 }]);
      const accepted = await cli(argv.slice(1, -1));
      const submitted = jsonObjectSchema.parse(accepted['execution']);
      expect(submitted).toMatchObject({
        execution_id: scope.execution_id,
        action: 'judge',
        status: 'queued',
      });
      const requestId = submitted['request_id'];
      expect.assert(typeof requestId === 'string' && requestId !== scope.request_id);
      const [stored] = (
        await admin.execute(sql`SELECT r.request AS work_request FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      WHERE e.id=${scope.execution_id}`)
      ).rows;
      expect(stored?.['work_request']).toMatchObject({
        request_id: requestId,
        action: 'judge',
        action_revision: 2,
        baseline: { manifest_sha256: initial.ref.sha256 },
        grading_revisions: [{ trial_id: trialId, attempt: 1, source_state: reviewState }],
      });
      const retry = { ...scope, request_id: requestId, action_revision: 2 };
      const action = await claimControllerSavedAction(controller, retry, artifact);
      expect.assert(action);
      expect(await readControllerSavedWork(controller, retry)).toMatchObject({
        judging: true,
        trials: [{ trial_id: trialId, attempt: 1, native_checkpoint: checkpoint }],
      });
      expect(await grantControllerSavedGrade(controller, retry, trialId, 'f'.repeat(64))).toBe(
        true,
      );
      // Commit a synthetic reviewer result with fixture digests to exercise result publication.
      const digest = '2'.repeat(64);
      const head = controllerSavedTrialHeadSchema.parse({
        ...retry,
        protocol: 'controller_saved_trial_head_v1',
        grade_id: randomUUID(),
        trial_id: trialId,
        attempt: 1,
        source_sha256: checkpoint.sha256,
        checkpoint: {
          key: `orgs/${org}/evaluations/${evaluation}/executions/${scope.execution_id}/controller-saved/${requestId}/${trialId}/1/${digest}/manifest.json`,
          bytes: 64,
          sha256: digest,
        },
        grade_sha256: '3'.repeat(64),
        verdict: 'passed',
      });
      await commitControllerSavedGrade(controller, retry, head);
      const unit = controllerSavedIdentity(action).unit;
      await finishControllerSavedAction(controller, retry, {
        protocol: 'controller_saved_stop_v1',
        scope: retry,
        host: {
          unit,
          group: `/system.slice/${unit}.service`,
          cgroup_absent: true,
          descendants_absent: true,
          boot_id: randomUUID(),
          observed_at: new Date().toISOString(),
        },
      });
      const revised = await publishReport(retry);
      expect(revised.page.entries).toStrictEqual([
        { ...initial.page.entries[0], checkpoint, grading_revision: head },
      ]);
      expect(await cli(resultArgs)).toMatchObject({
        execution_id: scope.execution_id,
        current_request_id: requestId,
        action_revision: 2,
        verdict: 'passed',
        checkpoint_sha256: revised.ref.sha256,
        grading: { total: 1, passed: 1, failed: 0, incomplete: 0 },
      });
      expect(
        (
          await admin.execute(sql`SELECT attempt AS attempt,request_id,checkpoint FROM malm.attempts
      WHERE execution_id=${scope.execution_id}`)
        ).rows,
      ).toStrictEqual([{ attempt: 1, request_id: scope.request_id, checkpoint }]);
    } finally {
      try {
        if (servers) {
          await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
          await servers.telemetry.shutdown();
        }
      } finally {
        store.close();
        try {
          await new Promise<void>((resolve, reject) =>
            objectServer.close((error) => {
              if (error) {
                reject(error);
              } else {
                resolve();
              }
            }),
          );
        } finally {
          if (home) {
            await rm(home, { recursive: true, force: true });
          }
        }
      }
    }
  }, 30000);
});
