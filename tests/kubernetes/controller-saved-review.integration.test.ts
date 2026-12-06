// Register the installed-runtime and child-pod boundary mocks before loading the controller.
import { savedReviewChildExecutions } from './controller-saved-review.fixture.ts';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chown, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { sql } from 'drizzle-orm';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  gradeSchema,
  automaticJudgmentStateSchema,
  checkpointReferenceSchema,
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
  controllerExecutionCheckpointSchema,
  controllerSavedIdentity,
  controllerSavedTrialCheckpointSchema,
  controllerSavedTrialHeadSchema,
  controllerScopeSchema,
  controllerTrialCheckpointSchema,
  executionResourcesSchema,
  hostedEvalConfigSchema,
  judgeEvidenceManifestSchema,
  preparedEvalCandidateSchema,
  runRecordSchema,
  sealTrialSelection,
  trialLaunchIntentSchema,
  trialPodIdentitySchema,
  trialRecordSchema,
  workRequestSchema,
} from '@malm/eval-contracts';
import { controllerReportKey } from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import {
  capturePrefix,
  validateNativeFileScope,
} from '../../apps/api/src/evals/execution-workers/evidence/allocation.ts';
import { trialCaptureStateSchema } from '../../apps/api/src/evals/executions/controller/capture/trial-capture.schema.ts';
import { readTrialReleaseReceipt } from '../../apps/api/src/evals/executions/controller/capture/receipts.ts';
import {
  trialCaptureStaging,
  verifyTrialCapture,
} from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import {
  claimControllerSavedAction,
  pendingControllerSavedActions,
} from '../../apps/api/src/evals/executions/controller/actions/saved.ts';
import type { Database } from '../../apps/api/src/database/connection.ts';
import { dbUrl, openDisposablePostgres } from '../support/disposable-postgres.fixture.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import { startFakeS3 } from '../support/object-storage.fixture.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { executionControllerConfigSchema } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import { runControllerSaved } from '../../apps/api/src/evals/executions/controller/saved/main.ts';
import { checkOutputFile } from '../../apps/evals/src/grading/shared/check-output-file.ts';
import {
  candidate as baseCandidate,
  config as baseConfig,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';

const trialId = 'scenario-0-coding-agent-0-repeat-1';
const artifact = sha256(Buffer.from('saved-review-controller-runtime'));
const finishedAt = '2026-12-03T09:00:00.000Z';
const startedAt = '2026-12-03T08:59:00.000Z';

describe.skipIf(!dbUrl)('a saved review through HTTP and the controller on PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof openDisposablePostgres>> | undefined;
  let admin: Database;
  let api: Database;
  let controller: Database;
  let storage: Awaited<ReturnType<typeof startFakeS3>> | undefined;
  let servers: Awaited<ReturnType<typeof buildServers>> | undefined;

  beforeAll(async () => {
    database = await openDisposablePostgres('saved-review');
    admin = database.admin;
    api = await database.connect('malm_api');
    controller = await database.connect('malm_controller');
    storage = await startFakeS3('malm-saved-review');
  }, 120_000);

  afterAll(async () => {
    if (servers) {
      await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
      await servers.telemetry.shutdown();
    }
    if (storage) {
      await storage.close();
    }
    if (database) {
      await database.close();
    }
  });

  test('an admitted saved grade runs through the controller and persists its review', async () => {
    // This suite proves the real saved-work handoff, which requires the controller's
    // private 0:2000 directories. CI runs it as root in the API image.
    expect([process.platform, process.getuid?.()]).toStrictEqual(['linux', 0]);

    const org = randomUUID();
    const evaluation = randomUUID();
    const execution = randomUUID();
    const executeRequest = randomUUID();
    const controllerId = randomUUID();
    const controllerState = await mkdtemp(join(tmpdir(), 'malm-saved-review-'));
    const bucket = 'malm-saved-review';
    expect.assert(storage);
    const { store } = storage;
    const prefix = capturePrefix({ org_id: org, evaluation_id: evaluation, id: execution });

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
              path: '/workspace/outputs/result.json',
              expect: { exists: true, nonempty: true },
            },
          ],
        },
      ],
    });
    const candidate = preparedEvalCandidateSchema.parse({
      ...baseCandidate,
      runtime: { ...baseCandidate.runtime, agent_installations: ['opencode'] },
    });
    const selection = sealTrialSelection(config);
    const resources = executionResourcesSchema.parse({
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 3072,
      disk_mib: 16384,
      pids: 256,
      timeout_seconds: 120,
      model_calls: 16,
      model_tokens: 524288,
    });
    const inputManifest = {
      key: 'inputs/manifest',
      sha256: 'a'.repeat(64),
      bytes: 100,
      revision: 1,
    };
    const workRequest = workRequestSchema.parse({
      action: 'execute',
      action_revision: 1,
      request_id: executeRequest,
      request_hash: 'c'.repeat(64),
      state: 'finished',
      requested_by: { kind: 'api-key', id: 'key_saved_review' },
      requested_at: startedAt,
    });

    const put = async (key: string, bytes: Uint8Array) => {
      const object = { bucket, key, bytes: bytes.length, sha256: sha256(bytes) };
      const staging = `${prefix}/staging/${object.sha256}/${randomUUID()}`;
      await store.writeStaging({ ...object, key: staging }, Readable.from([bytes]));
      await store.seal(object, staging);
      return { key, bytes: object.bytes, sha256: object.sha256 };
    };
    const keep = (bytes: Map<string, Uint8Array>, path: string, value: object) => {
      const body = canonicalJson(toJsonValue(value)).bytes;
      bytes.set(path, body);
      return { path, bytes: body.length, sha256: sha256(body) };
    };

    // A completed native capture with a frozen deterministic check and a sealed recovery trace.
    const trialHarborId = randomUUID();
    const snapshot = `judgments/${trialId}/${randomUUID()}/evidence`;
    const checksPath = `judgments/${trialId}/executions/${trialHarborId}/checks.json`;
    const statePath = `judgments/${trialId}/executions/${trialHarborId}/state.json`;
    const recoveryPath = `trials/${trialId}/attempts/1/recovery.json`;
    const files = new Map<string, Uint8Array>();
    const run = runRecordSchema.parse({
      execution_id: execution,
      evaluation_id: evaluation,
      status: 'completed',
      created_at: startedAt,
      finished_at: finishedAt,
      config,
      candidate,
      grading_policy: 'independent-v1',
      harbor_directory: '/retained/harbor',
      redaction_sha256: ['b'.repeat(64)],
    });
    const trial = trialRecordSchema.parse({
      trial_id: trialId,
      execution_id: execution,
      scenario_id: 'scenario-0',
      coding_agent_index: 0,
      repetition: 1,
      attempt: 1,
      status: 'completed',
      started_at: startedAt,
      finished_at: finishedAt,
      harbor_trial_id: trialHarborId,
      harbor_directory: '/retained/harbor',
    });
    const executionFile = keep(files, 'execution.json', run);
    const trialFile = keep(files, `trials/${trialId}/attempts/1/trial.json`, trial);
    const trajectory = keep(files, `${snapshot}/sources/source-0.json`, {
      schema_version: 'ATIF-v1.5',
      session_id: trialHarborId,
      steps: [{ step_id: 1, source: 'agent', message: 'Wrote the requested result.' }],
    });
    const requirement = config.scenarios[0]?.requirements?.[0];
    expect.assert(requirement?.kind === 'file');
    const output = keep(files, `${snapshot}/sources/source-1.json`, { inventory: 42 });
    const harborTask = `evidence/harbor/${trialHarborId}/steps/task`;
    const collection = keep(files, `${snapshot}/sources/source-2.json`, [
      {
        source: requirement.path,
        destination: 'artifacts/result.json',
        type: 'file',
        status: 'ok',
        service: 'main',
      },
    ]);
    const evidence = keep(
      files,
      `${snapshot}/manifest.json`,
      judgeEvidenceManifestSchema.parse({
        version: 2,
        execution_id: execution,
        trial_id: trialId,
        limitations: [],
        sources: [
          {
            file: trajectory,
            original: `${harborTask}/agent/trajectory.json`,
            role: 'trajectory',
          },
          { file: output, original: `${harborTask}/artifacts/result.json`, role: 'artifact' },
          {
            file: collection,
            original: `${harborTask}/artifacts/manifest.json`,
            role: 'collection',
          },
        ].map(({ file, original, role }) => ({
          source_id: file.path.split('/').at(-1),
          original: { path: original },
          role,
          status: 'available',
          path: file.path.slice(snapshot.length + 1),
          format: 'json',
          bytes: file.bytes,
          sha256: file.sha256,
          original_sha256: file.sha256,
          redacted: false,
        })),
      }),
    );
    const checkResults = {
      requirements: [requirement],
      findings: [
        checkOutputFile(requirement, {
          shell: [],
          cli: [],
          mcp: [],
          call_coverage: 'unavailable',
          call_count_evidence: [],
          limitations: [],
          files: [
            {
              path: requirement.path,
              exists: true,
              bytes: output.bytes,
              sha256: output.sha256,
              evidence: [{ path: collection.path, pointer: '/0' }, { path: output.path }],
              limitation: null,
            },
          ],
        }),
      ],
    };
    const checks = keep(files, checksPath, {
      version: 1,
      task_execution_id: trialHarborId,
      task_outcome: 'completed',
      evidence_sha256: evidence.sha256,
      checks: checkResults,
      limitations: [],
    });
    const state = keep(
      files,
      statePath,
      automaticJudgmentStateSchema.parse({
        version: 1,
        execution_id: execution,
        trial_id: trialId,
        task_execution_id: trialHarborId,
        policy_version: 'independent-v1',
        advisory: false,
        checks: { path: checksPath, sha256: checks.sha256 },
        status: 'completed',
        task_finished_at: finishedAt,
        evidence_ready_at: finishedAt,
        queued_at: null,
        started_at: null,
        finished_at: finishedAt,
        snapshot: { path: snapshot, sha256: evidence.sha256 },
        reviews: [],
        error: null,
      }),
    );
    const originalGrade = gradeSchema.parse({
      grade_id: randomUUID(),
      execution_id: execution,
      trial_id: trialId,
      created_at: finishedAt,
      grader: { name: 'independent-interface-checks', version: '1.0.0' },
      grading_policy: 'independent-v1',
      basis: {
        task_execution_id: trialHarborId,
        task_outcome: 'completed',
        evidence: { path: snapshot, sha256: evidence.sha256 },
        checks: { path: checksPath, sha256: checks.sha256 },
      },
      checks: checkResults,
      reviews: [],
      limitations: [],
    });
    const originalGradeFile = keep(
      files,
      `grades/${trialId}/${originalGrade.grade_id}.json`,
      originalGrade,
    );
    keep(files, recoveryPath, {
      schema_version: 1,
      execution_id: execution,
      trial_id: trialId,
      attempt: 1,
      owner_epoch: 1,
      harbor_trial_id: trialHarborId,
      execution_sha256: executionFile.sha256,
      record_sha256: trialFile.sha256,
      native_status: 'completed',
      finished_at: finishedAt,
      diagnostic: { failure_code: null, failure_stage: null },
      trace: {
        kind: 'frozen_trajectory',
        file: { path: trajectory.path, sha256: trajectory.sha256 },
        manifest: { path: evidence.path, sha256: evidence.sha256 },
      },
      missing: [],
    });
    const native = controllerTrialCheckpointSchema.parse({
      org_id: org,
      evaluation_id: evaluation,
      execution_id: execution,
      request_id: executeRequest,
      controller_id: controllerId,
      trial_id: trialId,
      attempt: 1,
      action_revision: 1,
      controller_epoch: 1,
      owner_epoch: 1,
      protocol: 'trial_capture_v1',
      schema_version: 1,
      sequence: 1,
      status: 'completed',
      config_sha256: canonicalJson(toJsonValue(config)).hash,
      input_sha256: inputManifest.sha256,
      preparation_sha256: canonicalJson(toJsonValue(candidate)).hash,
      release_hash: artifact,
      redaction_checked: true,
      attempts: [
        {
          trial_id: trialId,
          attempt: 1,
          status: 'completed',
          record: trialFile.path,
          grade: originalGradeFile.path,
          judge_state: { path: statePath, sha256: state.sha256 },
          recovery: { status: 'complete', envelope: recoveryPath, missing: [] },
        },
      ],
      files: [...files].map(([path, body]) => ({
        path,
        bytes: body.length,
        sha256: sha256(body),
      })),
    });
    const nativeHash = canonicalJson(toJsonValue(native)).hash;
    const selected = {
      trial_id: trialId,
      scenario_id: trial.scenario_id,
      coding_agent_index: trial.coding_agent_index,
      repetition: trial.repetition,
      attempt: trial.attempt,
    };
    validateNativeFileScope(native, [selected]);
    const uploaded = [];
    for (const [index, file] of native.files.entries()) {
      const body = files.get(file.path);
      expect.assert(body);
      const transfer_id = randomUUID();
      const key = trialCaptureStaging(native, nativeHash, index, transfer_id);
      await store.writeStaging({ ...file, bucket, key }, Readable.from([body]));
      uploaded.push({ index, transfer_id });
    }
    const { reference: nativeRef, outcome } = await verifyTrialCapture(
      store,
      bucket,
      native,
      {
        evaluation_id: evaluation,
        config,
        selected,
        selection: [selected],
        selection_manifest: selection,
        input_manifest: inputManifest,
        resources,
        work_request: workRequest,
        candidate,
        prepared_image: null,
        plan_auth: null,
      },
      nativeHash,
      uploaded,
      AbortSignal.timeout(30_000),
    );
    expect(outcome).toMatchObject({
      grade_sha256: originalGradeFile.sha256,
      verdict: 'passed',
    });

    // The acknowledged parent report that admits the saved grade.
    const scope = {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: execution,
      request_id: executeRequest,
      controller_id: controllerId,
      action_revision: 1,
    };
    const report = controllerExecutionCheckpointSchema.parse({
      protocol: 'controller_execution_checkpoint_v1',
      ...scope,
      sequence: 1,
      status: 'completed',
      config_sha256: canonicalJson(toJsonValue(config)).hash,
      input_sha256: inputManifest.sha256,
      preparation_sha256: native.preparation_sha256,
      selection_sha256: selection.sha256,
      progress: {
        total: 1,
        queued: 0,
        preparing: 0,
        running: 0,
        finalizing: 0,
        stopping: 0,
        completed: 1,
        failed: 0,
        cancelled: 0,
        unknown: 0,
        retained: 0,
      },
      result_pages: null,
      result_entries: 0,
      redaction_checked: true,
      inline_report_html: '<!doctype html><p>Saved review fixture.</p>',
      files: [
        {
          path: 'report.html',
          bytes: Buffer.byteLength('<!doctype html><p>Saved review fixture.</p>'),
          sha256: sha256(Buffer.from('<!doctype html><p>Saved review fixture.</p>')),
        },
      ],
    });
    const reportBody = canonicalJson(toJsonValue(report));
    const reportRef = await put(
      controllerReportKey(scope, reportBody.hash, 'manifest'),
      reportBody.bytes,
    );
    const resultHead = {
      protocol: 'controller_execution_results_v1' as const,
      ...scope,
      manifest_sha256: reportRef.sha256,
      checkpoint: reportRef,
      status: 'completed' as const,
    };
    const reportAction = controllerExecutionActionSchema.parse({
      protocol: 'controller_execution_action_v1',
      scope,
      phase: 'report',
      state: 'finished',
      artifact_sha256: artifact,
      report: {
        before_ordinal: 0,
        head: reportRef,
        final_checkpoint: reportRef,
        entries: 1,
        bytes: 0,
        operations: 0,
        inflight: null,
      },
      resources,
      lease_expires_at: new Date(Date.now() + 120_000).toISOString(),
    });

    await enrollOrganization(admin, org, 'Saved review fixture');
    await admin.execute(sql`INSERT INTO malm.evaluations(id,org_id,config,inputs,created_by_kind,created_by_id)
      VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify(config)}::jsonb,
        ${JSON.stringify(inputManifest)}::jsonb,'api-key','key_saved_review')`);
    await admin.execute(sql`INSERT INTO malm.executions
      (id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,materialized_count,
       is_materialized,created_by_kind,created_by_id,created_at,updated_at)
      VALUES (${execution}::uuid,${org}::uuid,${evaluation}::uuid,${JSON.stringify(config)}::jsonb,
        ${JSON.stringify(inputManifest)}::jsonb,
        ${JSON.stringify({ manifest: toJsonValue(selection), trials: [selected] })}::jsonb,
        'completed',${executeRequest}::uuid,1,true,'api-key','key_saved_review',
        ${startedAt},${finishedAt})`);
    await admin.execute(sql`INSERT INTO malm.execution_requests
      (id,execution_id,org_id,kind,request,resources,request_sha256,created_at)
      VALUES (${executeRequest}::uuid,${execution}::uuid,${org}::uuid,'submit',
        ${JSON.stringify(workRequest)}::jsonb,${JSON.stringify(resources)}::jsonb,
        ${'c'.repeat(64)},${startedAt})`);
    await admin.execute(sql`INSERT INTO malm.execution_states
      (execution_id,org_id,action,preparation,result_head,checkpoint,updated_at)
      VALUES (${execution}::uuid,${org}::uuid,${JSON.stringify(toJsonValue(reportAction))}::jsonb,
        ${JSON.stringify(toJsonValue(candidate))}::jsonb,
        ${JSON.stringify(toJsonValue(resultHead))}::jsonb,
        ${JSON.stringify(toJsonValue(reportRef))}::jsonb,${finishedAt})`);
    const launch = trialLaunchIntentSchema.parse({
      protocol: 'kubernetes_attempt_v1',
      intent_id: randomUUID(),
      namespace: 'malm-rehearsal',
      pod_name: `trial-${trialHarborId.replaceAll('-', '')}`,
      image: `fixture.invalid/runtime@${candidate.runtime.image_id}`,
      artifact_sha256: artifact,
      pod_spec_sha256: sha256(Buffer.from('saved-review-pod-spec')),
      created_at: startedAt,
    });
    const identity = trialPodIdentitySchema.parse({
      namespace: launch.namespace,
      name: launch.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
    });
    const capture = trialCaptureStateSchema.parse({
      protocol: 'trial_capture_state_v1',
      state: 'applied',
      reserved_bytes: 0,
      reserved_operations: 0,
      manifest: native,
      sha256: nativeHash,
      completed: uploaded,
      active: null,
      verified: nativeRef,
      outcome,
      stop_proof: {
        identity,
        node_runtime_absent: true,
        observed_at: finishedAt,
      },
      release_proof: {
        identity,
        acknowledgement_sha256: nativeHash,
        workspace_absent: true,
        observed_at: finishedAt,
      },
      release_receipt_pending: false,
    });
    await admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget,controller_id,controller_epoch,lease_expires_at,retention_state,checkpoint,capture,launch_intent,pod_identity,may_have_started,checkpoint_applied_at,released_at)
      VALUES (${org}::uuid,${execution}::uuid,${trialId},1,${executeRequest}::uuid,${workRequest.request_hash},0,0,1,'completed','{"calls":0,"tokens":0}'::jsonb,${controllerId},1,${finishedAt},'released',${toJsonValue(nativeRef)}::jsonb,${toJsonValue(capture)}::jsonb,${toJsonValue(launch)}::jsonb,${toJsonValue(identity)}::jsonb,true,${finishedAt},${finishedAt})`,
    );
    expect(
      await readTrialReleaseReceipt(controller, controllerScopeSchema.strip().parse(native)),
    ).toStrictEqual({ capture, proof: capture.release_proof, status: 'completed' });

    const apiKey = 'malm_saved-review-key';
    servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      storage: { store, bucket },
      verifyBuiltInApiKey: (secret) => {
        expect(secret).toBe(apiKey);
        return Promise.resolve({
          actor: { kind: 'api-key', id: 'key_saved_review' },
          org_id: org,
        });
      },
    });
    const path = `/v1/orgs/${org}/executions/${execution}/grade`;
    const body = {
      request_id: randomUUID(),
      expected_revision: 1,
      baseline_sha256: reportRef.sha256,
      trials: [{ trial_id: trialId, attempt: 1 }],
    };
    const origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
    const admitted = await fetch(new URL(path, origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const admittedBody = await admitted.text();
    expect(admitted.status, admittedBody).toBe(202);
    const admittedExecution = parseJson(admittedBody);
    expect(admittedExecution).toMatchObject({
      status: 'queued',
      work_request: {
        request_id: body.request_id,
        action: 'grade',
        action_revision: 2,
      },
    });

    const candidates = await pendingControllerSavedActions(controller, controllerId);
    const savedCandidate = candidates.find(({ execution_id }) => execution_id === execution);
    expect.assert(savedCandidate);
    expect(savedCandidate).toMatchObject({
      request_id: body.request_id,
      action_revision: 2,
    });
    const action = await claimControllerSavedAction(
      controller,
      controllerActionClaimSchema.strip().parse(savedCandidate),
      artifact,
    );
    expect.assert(action);
    expect.assert(database);
    const runtime = executionControllerConfigSchema.parse({
      CONTROLLER_DATABASE_URL: database.url,
      CONTROLLER_ID: controllerId,
      CONTROLLER_STATE_DIRECTORY: controllerState,
      CONTROLLER_RUNTIME_DIRECTORY: controllerState,
      CONTROLLER_RUNTIME_SHA256: artifact,
      CONTROLLER_PYTHON: '/usr/bin/python3',
      CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
      CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
      CONTROLLER_CHILD_KUBECONFIG: join(controllerState, 'unused-kubeconfig'),
      CONTROLLER_CHILD_HOME: controllerState,
      CONTROLLER_REHEARSAL: '1',
      CONTROLLER_REHEARSAL_INPUTS: controllerState,
      CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
      CONTROLLER_REHEARSAL_MODEL_KEY: 'unused-saved-review-key',
      CONTROLLER_ADMISSION_ENABLED: '0',
      S3_ENDPOINT: storage.config.endpoint,
      S3_REGION: storage.config.region,
      S3_BUCKET: bucket,
      S3_ACCESS_KEY_ID: storage.config.accessKeyId,
      S3_SECRET_ACCESS_KEY: storage.config.secretAccessKey,
    });
    const { id, unit } = controllerSavedIdentity(action);
    for (const directory of [join(controllerState, 'saved'), join(controllerState, 'saved', id)]) {
      await mkdir(directory, { recursive: true, mode: 0o750 });
      await chown(directory, 0, 2000);
    }
    // The staged source directory must be private to its runtime owner.
    const trialDirectory = join(controllerState, 'saved', id, trialId);
    await mkdir(trialDirectory, { recursive: true, mode: 0o700 });
    await chown(trialDirectory, 0, 2000);

    await runControllerSaved(runtime, controller, store, action, AbortSignal.timeout(120_000));
    expect(savedReviewChildExecutions()).toBe(1);

    const [saved] = (
      await admin.execute(
        sql`SELECT state,outcome,checkpoint FROM malm.trial_actions WHERE org_id=${org} AND execution_id=${execution} AND request_id=${body.request_id}`,
      )
    ).rows;
    expect(saved).toMatchObject({
      state: 'verified',
      outcome: {
        protocol: 'controller_saved_trial_head_v1',
        org_id: org,
        evaluation_id: evaluation,
        execution_id: execution,
        request_id: body.request_id,
        trial_id: trialId,
        attempt: 1,
        verdict: 'passed',
        judge_state: { path: statePath, sha256: state.sha256 },
      },
    });
    const [terminal] = (
      await admin.execute(
        sql`SELECT e.status,s.action AS controller_action FROM malm.executions e JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${org} AND e.id=${execution}`,
      )
    ).rows;
    expect(terminal).toMatchObject({
      status: 'finalizing',
      controller_action: { phase: 'saved', state: 'finished', stop_proof: { host: { unit } } },
    });
    expect.assert(saved?.['checkpoint']);
    const checkpoint = checkpointReferenceSchema.parse(saved['checkpoint']);
    const stored = controllerSavedTrialCheckpointSchema.parse(
      await store.readJson(
        { bucket, key: checkpoint.key },
        controllerSavedTrialCheckpointSchema,
        1024 * 1024,
      ),
    );
    expect(stored.action).toBe('grade');
    expect(stored.source_checkpoint).toStrictEqual(nativeRef);
    expect(stored.source).toStrictEqual(native);
    const gradeFile = stored.files.find((file) => file.path === stored.attempt.grade);
    expect.assert(gradeFile);
    const head = controllerSavedTrialHeadSchema.parse(saved['outcome']);
    expect(head.grade_sha256).toBe(gradeFile.sha256);
    expect(head.source_sha256).toBe(nativeRef.sha256);
    expect(gradeFile.path).not.toBe(originalGradeFile.path);
    expect(gradeFile.sha256).not.toBe(originalGradeFile.sha256);
    const grade = gradeSchema.parse(
      await store.readJson(
        { bucket, key: `${prefix}/objects/${gradeFile.sha256}` },
        gradeSchema,
        1024 * 1024,
      ),
    );
    expect(grade.grade_id).not.toBe(originalGrade.grade_id);
    expect({
      execution_id: grade.execution_id,
      trial_id: grade.trial_id,
      verdict: grade.checks.findings.map((finding) => finding.verdict),
      reviews: grade.reviews,
    }).toStrictEqual({
      execution_id: execution,
      trial_id: trialId,
      verdict: ['pass'],
      reviews: [],
    });
  }, 240_000);
});
