import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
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
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { dbUrl, runCli } from '../support/disposable-postgres.fixture.ts';
import {
  claimControllerReport,
  controllerReportKey,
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
  claimControllerSavedAction,
  finishControllerSavedAction,
  readControllerSavedWork,
} from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import {
  commitControllerSavedGrade,
  grantControllerSavedGrade,
} from '../../apps/api/src/evals/executions/controller/actions/saved-grade.ts';
import { createObjectStore } from '@malm/object-storage';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';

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
  intent,
} from './controller-ownership.fixture.ts';

/** Closes the fake object storage server, then removes the CLI home even if closing fails. */
const closeObjectStorage = async (objectServer: Server, home: string | undefined) => {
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
};

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: saved review retry',
  () => {
    useControllerDatabase();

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
        stop_proof: kubernetesProofRecord({
          identity,
          node_runtime_absent: true,
          observed_at: new Date().toISOString(),
        }),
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
    lease_expires_at=clock_timestamp(),may_have_started=true,sandbox=${toJsonValue(kubernetesSandboxRecord(identity, launch.intent_id))}::jsonb,
    launch_intent=${toJsonValue(kubernetesIntentRecord(launch))}::jsonb,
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
      const objects = new Map<string, Uint8Array>([
        [`/${bucket}/${checkpoint.key}`, encoded.bytes],
      ]);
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
          await grantControllerReportTransfer(controller, target, {
            reference: pageRef,
            kind: 'page',
            nextOrdinal: 0,
            entries: 1,
          });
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
          await grantControllerReportTransfer(controller, target, {
            reference: ref,
            kind: 'manifest',
            nextOrdinal: 0,
            entries: 0,
          });
          await commitControllerReport(controller, target, { manifest, reference: ref });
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
        const action = await claimControllerSavedAction(controller, retry, { artifact });
        expect.assert(action);
        expect(await readControllerSavedWork(controller, retry)).toMatchObject({
          judging: true,
          trials: [{ trial_id: trialId, attempt: 1, native_checkpoint: checkpoint }],
        });
        expect(
          await grantControllerSavedGrade(
            controller,
            { scope: retry, trial: trialId },
            'f'.repeat(64),
          ),
        ).toBe(true);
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
        await finishControllerSavedAction(
          controller,
          { scope: retry },
          {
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
          },
        );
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
          await closeObjectStorage(objectServer, home);
        }
      }
    }, 30000);
  },
);
