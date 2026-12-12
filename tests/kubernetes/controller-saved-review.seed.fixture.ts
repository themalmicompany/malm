import { expect } from 'vitest';
import type { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  gradeSchema,
  automaticJudgmentStateSchema,
  controllerTrialCheckpointSchema,
  judgeEvidenceManifestSchema,
  runRecordSchema,
  trialRecordSchema,
  type executionResourcesSchema,
  type hostedEvalConfigSchema,
  type PreparedEvalCandidate,
  type TrialSelectionManifest,
  type workRequestSchema,
} from '@malm/eval-contracts';
import {
  trialCaptureStaging,
  verifyTrialCapture,
} from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { validateNativeFileScope } from '../../apps/api/src/evals/execution-workers/evidence/allocation.ts';
import type { ObjectStore } from '@malm/object-storage';
import { checkOutputFile } from '../../apps/evals/src/grading/shared/check-output-file.ts';

export const trialId = 'scenario-0-coding-agent-0-repeat-1';
export const artifact = sha256(Buffer.from('saved-review-controller-runtime'));
export const finishedAt = '2026-12-03T09:00:00.000Z';
export const startedAt = '2026-12-03T08:59:00.000Z';

type NativeCaptureSeed = {
  store: ObjectStore;
  bucket: string;
  org: string;
  evaluation: string;
  execution: string;
  executeRequest: string;
  controllerId: string;
  config: z.infer<typeof hostedEvalConfigSchema>;
  candidate: PreparedEvalCandidate;
  selection: TrialSelectionManifest;
  inputManifest: { key: string; sha256: string; bytes: number; revision: number };
  resources: z.infer<typeof executionResourcesSchema>;
  workRequest: z.infer<typeof workRequestSchema>;
};

/** A completed native capture with a frozen deterministic check and a sealed recovery trace. */
export const seedNativeCapture = async (seed: NativeCaptureSeed) => {
  const {
    store,
    bucket,
    org,
    evaluation,
    execution,
    executeRequest,
    controllerId,
    config,
    candidate,
    selection,
    inputManifest,
    resources,
    workRequest,
  } = seed;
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
    const key = trialCaptureStaging(native, nativeHash, { index, transfer_id });
    await store.writeStaging({ ...file, bucket, key }, Readable.from([body]));
    uploaded.push({ index, transfer_id });
  }
  const { reference: nativeRef, outcome } = await verifyTrialCapture({
    store,
    bucket,
    manifest: native,
    work: {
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
      chatgpt_plan: null,
    },
    hash: nativeHash,
    uploaded,
    signal: AbortSignal.timeout(30_000),
  });
  return {
    native,
    nativeHash,
    nativeRef,
    outcome,
    trialHarborId,
    uploaded,
    selected,
    statePath,
    state,
    originalGrade,
    originalGradeFile,
  };
};
