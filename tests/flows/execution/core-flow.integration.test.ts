// Register the host boundary mocks before loading the controller.
import {
  coreFlowArtifact,
  coreFlowOutputPath,
  coreFlowOutputSha,
  prepareCoreFlowExecution,
} from './core-flow.fixture.ts';
import { randomUUID } from 'node:crypto';
import { chmod, chown, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { jsonObjectSchema, parseJson, sha256 } from '@malm/contracts';
import { controllerResultPageSchema, hostedEvalConfigSchema } from '@malm/eval-contracts';
import { buildServers } from '../../../apps/api/src/server.ts';
import { captureControllerAttempt } from '../../../apps/api/src/evals/executions/controller/capture/main.ts';
import { releaseControllerCapture } from '../../../apps/api/src/evals/executions/controller/capture/release.ts';
import { executionControllerConfigSchema } from '../../../apps/api/src/evals/executions/controller/config.schema.ts';
import { runControllerReport } from '../../../apps/api/src/evals/executions/controller/report/main.ts';
import { runControllerTrials } from '../../../apps/api/src/evals/executions/controller/runtime.ts';
import { submissionReceiptSchema } from '../../../apps/cli/src/api-client/evals/submission/submission.schema.ts';
import { config as baseConfig } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import { pendingControllerPreparations } from '../../../apps/api/src/evals/executions/controller/actions/ownership.ts';
import {
  claimControllerReport,
  pendingControllerReports,
} from '../../../apps/api/src/evals/executions/controller/actions/report.ts';
import { materializeControllerExecution } from '../../../apps/api/src/evals/executions/controller/materialization.ts';
import { claimTrialAttempt } from '../../../apps/api/src/evals/executions/controller/ownership.ts';
import { pendingControllerAttempts } from '../../../apps/api/src/evals/executions/controller/work.ts';
import {
  dbUrl,
  openDisposablePostgres,
  runCli,
} from '../../support/disposable-postgres.fixture.ts';
import { startFakeS3 } from '../../support/object-storage.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../../apps/api/src/auth/built-in/unused.fixture.ts';

let database: Awaited<ReturnType<typeof openDisposablePostgres>> | undefined;

beforeAll(async () => {
  if (!dbUrl) {
    return;
  }
  // The production capture and report coordinators enforce Linux filesystem custody.
  expect(process.platform).toBe('linux');
  expect(process.getuid?.()).toBe(0);
  database = await openDisposablePostgres('core-flow');
}, 180_000);

afterAll(async () => {
  await database?.close();
});

test.skipIf(!dbUrl).each([
  {
    verdict: 'passed',
    expectedSha: coreFlowOutputSha,
    grading: { total: 1, passed: 1, failed: 0, incomplete: 0 },
    exitCode: 0,
  },
  {
    verdict: 'failed',
    expectedSha: sha256(Buffer.from('{"value":43}\n')),
    grading: { total: 1, passed: 0, failed: 1, incomplete: 0 },
    exitCode: 2,
  },
])(
  'retains a $verdict trial verdict from capture through CLI results and report download',
  { timeout: 180_000 },
  async ({ verdict, expectedSha, grading, exitCode }) => {
    expect.assert(database);
    const root = await mkdtemp('/tmp/malm-');
    const org = randomUUID();
    const evaluation = randomUUID();
    const plan = randomUUID();
    const controllerId = randomUUID();
    const state = join(root, controllerId);
    const bucket = 'malm-core-flow';
    const apiKey = 'malm_core-flow-fixture-key';
    let storage: Awaited<ReturnType<typeof startFakeS3>> | undefined;
    let servers: Awaited<ReturnType<typeof buildServers>> | undefined;
    try {
      storage = await startFakeS3(bucket);
      const { store, config: s3 } = storage;
      await mkdir(join(state, 'reports'), { recursive: true, mode: 0o750 });
      await chown(join(state, 'reports'), 0, 2000);
      await chmod(join(state, 'reports'), 0o2750);
      const controller = await database.connect('malm_controller');
      const api = await database.connect('malm_api');
      const config = hostedEvalConfigSchema.parse({
        ...baseConfig,
        evaluation_id: evaluation,
        agents: [
          {
            kind: 'opencode',
            model: 'deepseek/deepseek-flash',
            auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
          },
        ],
        env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' } },
        settings: { repetitions: 1, concurrency: 1 },
        scenarios: [
          {
            id: 'scenario-0',
            prompt: 'Write the inventory value to /workspace/outputs/result.json.',
            requirements: [
              {
                id: 'inventory-value',
                kind: 'file',
                path: coreFlowOutputPath,
                expect: { exists: true, nonempty: true, sha256: expectedSha },
              },
            ],
          },
        ],
      });
      const runtime = executionControllerConfigSchema.parse({
        CONTROLLER_DATABASE_URL: database.url,
        CONTROLLER_ID: controllerId,
        CONTROLLER_STATE_DIRECTORY: state,
        CONTROLLER_RUNTIME_DIRECTORY: root,
        CONTROLLER_RUNTIME_SHA256: coreFlowArtifact,
        CONTROLLER_PYTHON: '/usr/bin/python3',
        CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
        CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
        CONTROLLER_CHILD_KUBECONFIG: join(root, 'unused-kubeconfig'),
        CONTROLLER_CHILD_HOME: root,
        CONTROLLER_REHEARSAL: '1',
        CONTROLLER_REHEARSAL_INPUTS: root,
        CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
        CONTROLLER_REHEARSAL_MODEL_KEY: 'unused-core-flow-model-key',
        CONTROLLER_ADMISSION_ENABLED: '0',
        S3_ENDPOINT: s3.endpoint,
        S3_REGION: s3.region,
        S3_BUCKET: bucket,
        S3_ACCESS_KEY_ID: s3.accessKeyId,
        S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
      });
      const signal = AbortSignal.timeout(120_000);
      const key = `orgs/${org}/evaluations/${evaluation}/inputs/${plan}/manifest.json`;
      const { sha256, bytes } = await store.putJson(
        { bucket, key },
        {
          schema_version: 1,
          org_id: org,
          evaluation_id: evaluation,
          revision: 1,
          upload_id: plan,
          files: [],
        },
        { maxBytes: 262144, signal },
      );
      const reference = { key, sha256, bytes, revision: 1 };
      await enrollOrganization(database.admin, org);
      await database.admin.execute(
        sql`INSERT INTO malm.evaluations(id,org_id,config,inputs,created_by_kind,created_by_id)
        VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify(config)}::jsonb,
          ${JSON.stringify(reference)}::jsonb,'api-key','key_core_flow')`,
      );
      servers = await buildServers({
        ...unusedBuiltIn,
        pool: api,
        storage: { store, bucket },
        verifyBuiltInApiKey: (key) => {
          expect(key).toBe(apiKey);
          return Promise.resolve({ actor: { kind: 'api-key', id: 'key_core_flow' }, org_id: org });
        },
      });
      const origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
      const cli = async (args: string[], expectedExitCode = 0) => {
        const result = await runCli(origin, args, {
          cwd: root,
          env: { PATH: '/usr/bin:/bin', HOME: root, MALM_HOME: root, MALM_API_KEY: apiKey },
        });
        expect(result.code, `${args.slice(0, 2).join(' ')}\n${result.stdout}${result.stderr}`).toBe(
          expectedExitCode,
        );
        const output = jsonObjectSchema.parse(parseJson(result.stdout));
        expect(output['ok']).toBe(true);
        return jsonObjectSchema.parse(output['data']);
      };
      const submission = await cli(['eval', 'execute', '--evaluation', evaluation]);
      const receiptPath = submission['receipt_path'];
      expect.assert(typeof receiptPath === 'string');
      const receipt = submissionReceiptSchema.parse(parseJson(await readFile(receiptPath, 'utf8')));
      const execution = receipt.execution_id;
      expect.assert(execution);
      expect(submission['execution']).toMatchObject({
        execution_id: execution,
        status: 'queued',
        selected_trials: 1,
      });

      expect(await materializeControllerExecution(controller, org, execution)).toStrictEqual({
        cursor: 1,
        complete: true,
      });
      const preparations = await pendingControllerPreparations(controller, controllerId);
      expect(preparations).toHaveLength(1);
      const [preparation] = preparations;
      expect.assert(preparation);
      expect(preparation).toMatchObject({
        execution_id: execution,
        request_id: receipt.request.request_id,
      });
      await prepareCoreFlowExecution(controller, preparation, {
        config,
        inputSha: reference.sha256,
      });

      const attempts = await pendingControllerAttempts(controller, controllerId, {
        executionId: execution,
      });
      expect(attempts).toHaveLength(1);
      const [pending] = attempts;
      expect.assert(pending);
      const claimedAt = performance.now();
      const scope = await claimTrialAttempt(controller, pending);
      expect.assert(scope);
      await runControllerTrials({
        config: runtime,
        pool: controller,
        store,
        claims: [{ scope, claimedAt }],
        shutdown: signal,
        waitForPlacement: () =>
          Promise.reject(new Error('The local placement fixture must be immediately ready.')),
        stdio: false,
      });
      const capture = await captureControllerAttempt(
        runtime,
        { pool: controller, store, scope },
        signal,
      );
      expect.assert(capture.verified);
      expect.assert(capture.outcome);
      expect(capture.outcome.grade_sha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(capture.outcome).toMatchObject({
        manifest_sha256: capture.verified.sha256,
        trial_id: scope.trial_id,
        attempt: scope.attempt,
        verdict,
      });
      await releaseControllerCapture(runtime, { pool: controller, store, scope }, signal);
      const reports = await pendingControllerReports(controller, controllerId);
      expect(reports).toStrictEqual([preparation]);
      const report = await claimControllerReport(controller, preparation);
      await runControllerReport({
        config: runtime,
        pool: controller,
        store,
        action: report,
        signal,
      });

      const ids = ['--evaluation', evaluation, '--execution', execution];
      const results = await cli(['execution', 'results', ...ids, '--check'], exitCode);
      const checkpoint = results['checkpoint_sha256'];
      expect(checkpoint).toMatch(/^[a-f0-9]{64}$/u);
      expect(results).toMatchObject({
        evaluation_id: evaluation,
        execution_id: execution,
        current_request_id: receipt.request.request_id,
        status: 'completed',
        verdict,
        grading,
      });
      const output = join(root, 'download');
      const download = await cli(['execution', 'download', ...ids, '--output', output]);
      expect(download).toMatchObject({
        evaluation_id: evaluation,
        execution_id: execution,
        checkpoint_sha256: checkpoint,
        complete: true,
      });
      const page = controllerResultPageSchema.parse(
        parseJson(await readFile(join(output, 'result-pages', '0.json'), 'utf8')),
      );
      expect(page.execution_id).toBe(execution);
      expect(page.next).toBeNull();
      expect(page.entries).toHaveLength(1);
      const [entry] = page.entries;
      expect.assert(entry);
      expect(entry).toMatchObject({
        trial_id: scope.trial_id,
        attempt: scope.attempt,
        checkpoint: { sha256: capture.verified.sha256 },
      });
      expect(
        entry.grading,
        'downloaded result page must retain the verified trial grade',
      ).toStrictEqual(capture.outcome);
      const summary = await readFile(join(output, 'execution-summary.html'), 'utf8');
      expect(summary).toContain(execution);
      expect(summary).toContain(
        `Verified grades: ${String(grading.passed)} passed, ${String(grading.failed)} failed, ${String(grading.incomplete)} incomplete.`,
      );
    } finally {
      try {
        if (servers) {
          await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
          await servers.telemetry.shutdown();
        }
      } finally {
        try {
          await storage?.close();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    }
  },
);
