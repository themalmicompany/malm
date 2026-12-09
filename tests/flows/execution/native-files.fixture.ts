import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  checkpointNativeDiagnostic,
  hostedEvalConfigSchema,
  runRecordSchema,
  trialRecordSchema,
} from '@malm/eval-contracts';
import type {
  AutomaticJudgmentState,
  EvaluationTraceArtifact,
  Grade,
  checkpointRecoveryEnvelopeSchema,
  checkpointStartupFailureSchema,
  workerCheckpointSchema,
} from '@malm/eval-contracts';
import type { workerExecutionRowSchema } from '../../../apps/api/src/evals/execution-workers/worker.schema.ts';
import { candidate, config } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import { verifyNativeFiles } from '../../../apps/api/src/evals/execution-workers/evidence/native/files.ts';

export const id = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const at = '2026-11-01T00:00:00.000Z';
const end = '2026-11-01T00:00:02.000Z';
const frozenConfig = hostedEvalConfigSchema.parse({
  ...config,
  evaluation_id: id(2),
  env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' } },
  agents: [
    {
      kind: 'opencode',
      model: 'deepseek/deepseek-flash',
      auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: config.scenarios.slice(0, 1),
});
export const trialId = 'scenario-0-coding-agent-0-repeat-1';
const attemptRoot = `trials/${trialId}/attempts/1`;
export const record = `${attemptRoot}/trial.json`;
export const envelopePath = `${attemptRoot}/recovery.json`;
export const evidencePath = `${attemptRoot}/evidence/result.json`;
export const publicPath = `results/revisions/r1/traces/${trialId}.json`;
export const reviewRoot = 'judgments';
export const reviewDirectory = `${reviewRoot}/${trialId}/${id(8)}/evidence`;
export const statePath = `${reviewRoot}/${trialId}/executions/${id(4)}/state.json`;
export const startupPath = `${attemptRoot}/startup-failure.json`;
export const gradeId = id(9);

type Envelope = z.infer<typeof checkpointRecoveryEnvelopeSchema>;
export type Manifest = z.infer<typeof workerCheckpointSchema>;
export type Row = Pick<
  z.infer<typeof workerExecutionRowSchema>,
  'id' | 'org_id' | 'evaluation_id' | 'config_snapshot' | 'selected_trials'
>;

const requirements = frozenConfig.scenarios[0]?.requirements ?? [];
const gradeOf = (): Grade => ({
  grade_id: gradeId,
  execution_id: id(3),
  trial_id: trialId,
  created_at: end,
  grader: { name: 'independent-interface-checks', version: '1.0.0' },
  grading_policy: 'independent-v1',
  basis: {
    task_execution_id: id(4),
    task_outcome: 'completed',
    evidence: { path: reviewDirectory, sha256: 'c'.repeat(64) },
    checks: { path: `${reviewRoot}/${trialId}/checks.json`, sha256: 'd'.repeat(64) },
  },
  checks: {
    requirements,
    findings: requirements.map((requirement) => ({
      requirement_id: requirement.id,
      verdict: 'pass',
      observation: { exists: true },
      explanation: 'The file exists.',
      evidence: [{ path: evidencePath }],
    })),
  },
  reviews: [],
  limitations: [],
});
export const publicTraceOf = (): EvaluationTraceArtifact => ({
  schema_version: '0.2.0',
  generated_at: end,
  evaluation_id: id(2),
  execution_id: id(3),
  trial_id: trialId,
  attempt: 1,
  scenario_id: 'scenario-0',
  environment: null,
  steps: [
    {
      step_id: 1,
      source: 'agent',
      message: { kind: 'plain', value: 'Done.', truncated: false },
      tool_calls: [],
      outputs: [],
    },
  ],
  truncated: false,
});
const stateOf = (): Omit<AutomaticJudgmentState, 'snapshot'> => ({
  version: 1,
  execution_id: id(3),
  trial_id: trialId,
  task_execution_id: id(4),
  policy_version: 'independent-v1',
  advisory: false,
  status: 'completed',
  task_finished_at: end,
  evidence_ready_at: end,
  queued_at: end,
  started_at: end,
  finished_at: end,
  reviews: [],
  error: null,
});
export const startupOf = (): z.infer<typeof checkpointStartupFailureSchema> => ({
  id: id(4),
  trial_name: `${trialId}__a1`,
  started_at: at,
  finished_at: '2026-11-01T00:00:01.000Z',
  exception_info: { exception_type: 'RuntimeError', exception_message: 'Startup failed.' },
  agent_setup: null,
  agent_execution: null,
  agent_result: null,
  step_results: null,
});

export type World = {
  status: Manifest['status'];
  redaction: boolean;
  kind: 'public' | 'frozen' | 'startup' | 'none';
  execution: z.infer<typeof runRecordSchema>;
  trial: z.infer<typeof trialRecordSchema>;
  publicTrace: EvaluationTraceArtifact;
  publicPath: string;
  trajectory: { schema_version: string; steps: { source: string; message?: string }[] };
  trajectoryRole: 'trajectory' | 'artifact';
  manifestPath: string;
  state: ReturnType<typeof stateOf>;
  /** Overrides the review state's snapshot reference, which otherwise names the sealed manifest. */
  snapshot: { path?: string; sha256?: string };
  snapshotOwner: { execution_id: string; trial_id: string };
  /** Overrides fields of the snapshot's trajectory source. */
  source: { format?: 'jsonl'; sha256?: string; bytes?: number };
  startup: z.infer<typeof checkpointStartupFailureSchema>;
  missing: Envelope['missing'];
  grade: Grade | null;
  gradePath: string;
};

/** One completed, graded attempt; cases edit this before it is sealed. */
export const world = (): World => ({
  status: 'completed',
  redaction: false,
  kind: 'public',
  execution: runRecordSchema.parse({
    execution_id: id(3),
    evaluation_id: id(2),
    status: 'completed',
    created_at: at,
    finished_at: end,
    config: frozenConfig,
    candidate,
    grading_policy: 'independent-v1',
    harbor_directory: '/harbor',
  }),
  trial: trialRecordSchema.parse({
    execution_id: id(3),
    trial_id: trialId,
    attempt: 1,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: 1,
    status: 'completed',
    started_at: at,
    finished_at: end,
    harbor_trial_id: id(4),
  }),
  publicTrace: publicTraceOf(),
  publicPath,
  trajectory: { schema_version: 'ATIF-1.0', steps: [{ source: 'agent', message: 'Done.' }] },
  trajectoryRole: 'trajectory',
  manifestPath: `${reviewDirectory}/manifest.json`,
  state: stateOf(),
  snapshot: {},
  snapshotOwner: { execution_id: id(3), trial_id: trialId },
  source: {},
  startup: startupOf(),
  missing: [],
  grade: gradeOf(),
  gradePath: `grades/${trialId}/${gradeId}.json`,
});
type Ref = { path: string; sha256: string };
type Keep = (path: string, value: unknown) => Ref;

const frozenTrace = (w: World, keep: Keep) => {
  const body = json(w.trajectory);
  const directory = w.manifestPath.slice(0, -'/manifest.json'.length);
  const file = keep(`${directory}/sources/trajectory.json`, w.trajectory);
  const manifest = keep(w.manifestPath, {
    version: 2,
    ...w.snapshotOwner,
    limitations: [],
    sources: [
      {
        source_id: 'trajectory.json',
        original: { path: 'agent/trajectory.json' },
        role: w.trajectoryRole,
        status: 'available',
        path: 'sources/trajectory.json',
        format: 'json',
        bytes: body.length,
        sha256: file.sha256,
        original_sha256: file.sha256,
        redacted: false,
        ...w.source,
      },
    ],
  });
  keep(statePath, {
    ...w.state,
    snapshot: { path: directory, sha256: manifest.sha256, ...w.snapshot },
  });
  return { kind: 'frozen_trajectory' as const, file, manifest };
};

const traceOf = (w: World, keep: Keep) => {
  if (w.kind === 'public') {
    return { kind: 'public_trace' as const, file: keep(w.publicPath, w.publicTrace) };
  }
  return w.kind === 'frozen' ? frozenTrace(w, keep) : null;
};

const envelopeOf = (w: World, keep: Keep) => ({
  schema_version: 1 as const,
  execution_id: id(3),
  trial_id: trialId,
  attempt: 1,
  owner_epoch: 1,
  harbor_trial_id: w.trial.harbor_trial_id ?? null,
  execution_sha256: keep('execution.json', w.execution).sha256,
  record_sha256: keep(record, w.trial).sha256,
  native_status: w.trial.status,
  finished_at: w.trial.finished_at ?? null,
  diagnostic: checkpointNativeDiagnostic(w.execution),
  trace: traceOf(w, keep),
  ...(w.kind === 'startup' ? { startup_failure: keep(startupPath, w.startup) } : {}),
  missing: w.missing,
});

/** Seals the world into retained files and their checkpoint manifest. */
export const seal = (w: World, editEnvelope: (envelope: Envelope, keep: Keep) => unknown) => {
  const files = new Map<string, Buffer>();
  const keep = (path: string, value: unknown) => {
    const body = json(value);
    files.set(path, body);
    return { path, sha256: sha(body) };
  };
  const envelope: Envelope = envelopeOf(w, keep);
  editEnvelope(envelope, keep);
  keep(envelopePath, envelope);
  keep(evidencePath, { result: 'ok' });
  if (w.grade) {
    keep(w.gradePath, w.grade);
  }
  const manifest: Manifest = {
    schema_version: 1,
    org_id: id(1),
    evaluation_id: id(2),
    execution_id: id(3),
    worker_id: id(5),
    request_id: id(6),
    owner_epoch: 1,
    action_revision: 1,
    sequence: 1,
    status: w.status,
    release_hash: 'a'.repeat(64),
    input_sha256: 'b'.repeat(64),
    config_sha256: canonicalJson(toJsonValue(frozenConfig)).hash,
    preparation_sha256: canonicalJson(toJsonValue(candidate)).hash,
    ...(w.redaction ? { redaction_checked: true as const } : {}),
    attempts: [
      {
        trial_id: trialId,
        attempt: 1,
        status: w.trial.status,
        record,
        grade: w.grade ? w.gradePath : null,
        recovery: {
          status: w.missing.length ? 'incomplete' : 'complete',
          envelope: envelopePath,
          missing: w.missing,
        },
      },
    ],
    files: [...files].map(([path, body]) => ({ path, bytes: body.length, sha256: sha(body) })),
  };
  return { files, manifest };
};

export const rowOf = (): Row => ({
  id: id(3),
  org_id: id(1),
  evaluation_id: id(2),
  config_snapshot: frozenConfig,
  selected_trials: [
    {
      trial_id: trialId,
      scenario_id: 'scenario-0',
      coding_agent_index: 0,
      repetition: 1,
      attempt: 1,
    },
  ],
});

const unused = () => Promise.reject(new Error('Unexpected storage operation.'));
/** Serves retained files by the content hash at the end of each object key. */
export const storeOf = (files: Map<string, Buffer>, reads: string[]): ObjectStore => ({
  writeStaging: unused,
  verify: unused,
  seal: unused,
  deleteStaging: unused,
  putJson: unused,
  readVerified: unused,
  close: () => undefined,
  readJson: (ref, schema) => {
    const entry = [...files].find(([, body]) => ref.key.endsWith(`/objects/${sha(body)}`));
    if (!entry) {
      return Promise.reject(new Error(`Unexpected read ${ref.key}.`));
    }
    reads.push(entry[0]);
    return Promise.resolve(schema.parse(JSON.parse(entry[1].toString('utf8'))));
  },
});

export type Case = {
  edit?: (w: World) => unknown;
  envelope?: (envelope: Envelope, keep: Keep) => unknown;
  tamper?: (manifest: Manifest) => unknown;
};
export const signal: AbortSignal = new AbortController().signal;
/** Replaces fields of the only attempt after sealing. */
export const withAttempt = (change: Partial<Manifest['attempts'][number]>) => (m: Manifest) => {
  m.attempts = m.attempts.map((attempt) => ({ ...attempt, ...change }));
};
/** Seals one edited world and runs the verifier over it. */
export const run = ({ edit, envelope, tamper }: Case = {}) => {
  const w = world();
  edit?.(w);
  const { files, manifest } = seal(w, envelope ?? (() => undefined));
  tamper?.(manifest);
  const reads: string[] = [];
  const store = storeOf(files, reads);
  const row = rowOf();
  const result = verifyNativeFiles({ store, bucket: 'private', row, manifest, signal });
  return { result, reads, store, row, manifest };
};
