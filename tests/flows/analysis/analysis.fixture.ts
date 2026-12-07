import { mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import type { z } from 'zod';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  analysisPreparationSchema,
  analysisReadySelectionSchema,
  controllerExecutionCheckpointSchema,
  controllerResultPageSchema,
  controllerTrialCheckpointSchema,
  hostedEvalConfigSchema,
  runRecordSchema,
  sealTrialSelection,
  trialRecordSchema,
  judgeEvidenceManifestSchema,
  automaticJudgmentStateSchema,
  analystSettings,
} from '@malm/eval-contracts';
import { config, candidate } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import {
  analysisReadySourceCheckpointSchema,
  analysisSourceCheckpointSchema,
} from '../../../apps/api/src/evals/analysis/analysis.schema.ts';
import { controllerReportKey } from '../../../apps/api/src/evals/executions/controller/actions/report.ts';
import { trialCaptureKey } from '../../../apps/api/src/evals/executions/controller/capture/verify.ts';

export const analysisFixture = async (directory: string) => {
  const org = randomUUID(),
    evaluation = randomUUID(),
    execution = randomUUID(),
    request = randomUUID(),
    controller = randomUUID();
  const trialId = 'scenario-0-coding-agent-0-repeat-1';
  const frozen = hostedEvalConfigSchema.parse({ ...config, evaluation_id: evaluation });
  const trialSelection = sealTrialSelection(frozen, [trialId]);
  const scope = {
    org_id: org,
    evaluation_id: evaluation,
    execution_id: execution,
    request_id: request,
    controller_id: controller,
    action_revision: 1,
  };
  const trial = trialRecordSchema.parse({
    trial_id: trialId,
    execution_id: execution,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: 1,
    attempt: 2,
    status: 'completed',
    harbor_trial_id: randomUUID(),
  });
  const run = runRecordSchema.parse({
    execution_id: execution,
    evaluation_id: evaluation,
    status: 'completed',
    created_at: '2026-11-04T08:00:00.000Z',
    finished_at: '2026-11-04T08:01:00.000Z',
    config: frozen,
    candidate,
    grading_policy: 'independent-v1',
    harbor_directory: '/original/retained/harbor',
  });
  const snapshot = `judgments/${trialId}/${randomUUID()}/evidence`;
  const files: Array<{ path: string; bytes: number; sha256: string }> = [];
  const root = join(directory, 'source-0');
  const save = async (path: string, value: object | string) => {
    const bytes =
      typeof value === 'string'
        ? Buffer.from(value)
        : Buffer.from(canonicalJson(toJsonValue(value)).bytes);
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), bytes);
    const file = { path, bytes: bytes.length, sha256: sha256(bytes) };
    files.push(file);
    return file;
  };
  await save('execution.json', run);
  const trialPath = `trials/${trialId}/attempts/2/trial.json`;
  await save(trialPath, trial);
  const trajectory = await save(snapshot + '/trajectory.json', {
    schema_version: 'ATIF-v1.5',
    session_id: trial.harbor_trial_id,
    steps: Array.from({ length: 206 }, (_, step_id) => ({
      step_id,
      source: 'agent',
      message: step_id === 205 ? 'LATE_RECOVERY_MARKER' : 'Observed step',
    })),
  });
  const guide = await save(
    snapshot + '/guide.txt',
    'Use the supported list endpoint. RETAINED_GUIDE_MARKER',
  );
  const manifest = judgeEvidenceManifestSchema.parse({
    version: 2,
    execution_id: execution,
    trial_id: trialId,
    limitations: [],
    sources: [
      {
        source_id: 'source-1.json',
        original: { path: 'original/trajectory.json' },
        role: 'trajectory',
        status: 'available',
        path: 'trajectory.json',
        format: 'json',
        bytes: trajectory.bytes,
        sha256: trajectory.sha256,
        original_sha256: trajectory.sha256,
        redacted: true,
      },
      {
        source_id: 'source-2.txt',
        original: { path: 'artifacts/guide.md' },
        role: 'artifact',
        status: 'available',
        path: 'guide.txt',
        format: 'text',
        bytes: guide.bytes,
        sha256: guide.sha256,
        original_sha256: guide.sha256,
        redacted: true,
      },
    ],
  });
  const evidence = await save(snapshot + '/manifest.json', manifest);
  const state = automaticJudgmentStateSchema.parse({
    version: 1,
    execution_id: execution,
    trial_id: trialId,
    task_execution_id: trial.harbor_trial_id,
    policy_version: 'independent-v1',
    advisory: false,
    status: 'completed',
    task_finished_at: run.finished_at,
    evidence_ready_at: run.finished_at,
    queued_at: null,
    started_at: null,
    finished_at: run.finished_at,
    snapshot: { path: snapshot, sha256: evidence.sha256 },
    reviews: [],
    error: null,
  });
  const stateFile = await save(`judgments/${trialId}/state.json`, state);
  const native = controllerTrialCheckpointSchema.parse({
    ...scope,
    controller_epoch: 1,
    owner_epoch: 1,
    trial_id: trialId,
    attempt: 2,
    protocol: 'trial_capture_v1',
    schema_version: 1,
    sequence: 1,
    status: 'completed',
    config_sha256: canonicalJson(toJsonValue(frozen)).hash,
    input_sha256: 'a'.repeat(64),
    preparation_sha256: canonicalJson(toJsonValue(candidate)).hash,
    release_hash: 'c'.repeat(64),
    redaction_checked: true,
    attempts: [
      {
        trial_id: trialId,
        attempt: 2,
        status: 'completed',
        record: trialPath,
        grade: null,
        judge_state: { path: stateFile.path, sha256: stateFile.sha256 },
      },
    ],
    files,
  });
  const encoded = canonicalJson(toJsonValue(native));
  const entry = {
    trial_id: trialId,
    scenario_id: trial.scenario_id,
    coding_agent_index: 0,
    repetition: 1,
    attempt: 2,
    ordinal: 0,
    status: 'completed' as const,
    task_may_have_started: true,
    checkpoint: {
      key: trialCaptureKey(native, encoded.hash),
      bytes: encoded.bytes.length,
      sha256: encoded.hash,
    },
  };
  const page = canonicalJson(
    toJsonValue(
      controllerResultPageSchema.parse({
        ...scope,
        protocol: 'controller_result_page_v1',
        selection_sha256: trialSelection.sha256,
        entries: [entry],
        next: null,
      }),
    ),
  );
  const body = '<!doctype html><html><body>Original cloud report</body></html>';
  const parent = controllerExecutionCheckpointSchema.parse({
    ...scope,
    protocol: 'controller_execution_checkpoint_v1',
    sequence: 1,
    status: 'completed',
    config_sha256: native.config_sha256,
    input_sha256: native.input_sha256,
    preparation_sha256: native.preparation_sha256,
    selection_sha256: trialSelection.sha256,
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
    result_entries: 1,
    result_pages: {
      key: controllerReportKey(scope, page.hash, 'page'),
      sha256: page.hash,
      bytes: page.bytes.length,
    },
    redaction_checked: true,
    inline_report_html: body,
    files: [
      { path: 'report.html', bytes: Buffer.byteLength(body), sha256: sha256(Buffer.from(body)) },
    ],
  });
  const parentEncoded = canonicalJson(toJsonValue(parent));
  const source = analysisSourceCheckpointSchema.parse({
    config: frozen,
    manifest: parent,
    checkpoint: {
      key: controllerReportKey(scope, parentEncoded.hash, 'manifest'),
      bytes: parentEncoded.bytes.length,
      sha256: parentEncoded.hash,
    },
  });
  const analyst = frozen.agents[0];
  if (!analyst) {
    throw new Error('Fixture analyst missing.');
  }
  const settings = analystSettings(analyst, 'high');
  const input = analysisPreparationSchema.parse({
    protocol: 'analysis_prepare_v1',
    directory,
    analysis_id: randomUUID(),
    source_sha256: source.checkpoint.sha256,
    settings_sha256: settings.sha256,
    reviewer_index: 0,
    reviewer: analyst,
    source: parent,
    config: frozen,
    trials: [{ directory: 'source-0', source: native, baseline: null, entry }],
    unavailable: [],
  });
  const readyTrials = [
    {
      trial_id: entry.trial_id,
      attempt: entry.attempt,
      checkpoint_sha256: entry.checkpoint.sha256,
      grading_checkpoint_sha256: null,
    },
  ];
  const readySelection = analysisReadySelectionSchema.parse({
    source: 'ready',
    selected: readyTrials.length,
    total: readyTrials.length,
    sha256: canonicalJson(toJsonValue(readyTrials)).hash,
    trials: readyTrials,
    unavailable: [],
  });
  const readySource = analysisReadySourceCheckpointSchema.parse({
    kind: 'ready',
    scope,
    selection: readySelection,
    entries: [entry],
    config: frozen,
  });
  const readyInput = analysisPreparationSchema.parse({
    protocol: 'analysis_prepare_v1',
    directory,
    analysis_id: randomUUID(),
    source_sha256: readySelection.sha256,
    settings_sha256: settings.sha256,
    reviewer_index: 0,
    reviewer: analyst,
    source: { kind: 'ready', scope, selection: readySelection, entries: [entry] },
    config: frozen,
    trials: [{ directory: 'source-0', source: native, baseline: null, entry }],
    unavailable: [],
  });
  return {
    org,
    evaluation,
    execution,
    controller,
    source,
    trialSelection,
    input,
    readySource,
    readySelection,
    readyInput,
    root,
    guide,
    files,
    trial,
    run,
    page,
    native: encoded,
  };
};

export type AnalysisFixture = Awaited<ReturnType<typeof analysisFixture>>;

/**
 * Rebuild a stored ready source around one mutated native capture, so tests can prove the reader
 * rejects wrong lineage even when the frozen selection digest is internally consistent.
 */
export const readySourceAround = (
  fixture: AnalysisFixture,
  mutate: (native: z.infer<typeof controllerTrialCheckpointSchema>) => void,
) => {
  const native = controllerTrialCheckpointSchema.parse(
    parseJson(Buffer.from(fixture.native.bytes).toString('utf8')),
  );
  mutate(native);
  const encoded = canonicalJson(toJsonValue(native));
  const original = fixture.readyInput.trials[0];
  if (!original) {
    throw new Error('Fixture ready trial missing.');
  }
  const entry = {
    ...original.entry,
    checkpoint: {
      key: trialCaptureKey(native, encoded.hash),
      bytes: encoded.bytes.length,
      sha256: encoded.hash,
    },
  };
  const trials = [
    {
      trial_id: entry.trial_id,
      attempt: entry.attempt,
      checkpoint_sha256: encoded.hash,
      grading_checkpoint_sha256: null,
    },
  ];
  const selection = analysisReadySelectionSchema.parse({
    source: 'ready',
    selected: 1,
    total: 1,
    sha256: canonicalJson(toJsonValue(trials)).hash,
    trials,
    unavailable: [],
  });
  const source = analysisReadySourceCheckpointSchema.parse({
    kind: 'ready',
    scope: fixture.readySource.scope,
    selection,
    entries: [entry],
    config: fixture.readySource.config,
  });
  return { bytes: encoded.bytes, entry, native, selection, source };
};
