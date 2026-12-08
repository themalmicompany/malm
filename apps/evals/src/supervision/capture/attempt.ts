import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseJson } from '@malm/contracts';
import { gradeSchema, trialRecordSchema, type TrialRecord } from '@malm/eval-contracts';
import type { z } from 'zod';
import { CaptureError } from './capture.schema.ts';
import type { resultManifestSchema } from './capture.schema.ts';
import { retainGrade } from './closure.ts';
import type { CaptureExecution } from './execution-record.ts';
import { digest } from './files.ts';
import type { inventory } from './inventory.ts';
import { retainRecoveryMinimum } from './minimum/recovery.ts';
import { invalid } from './scope.ts';
import type { CaptureScope } from './scope.ts';
import { readTrialExecutionFailure } from './trial-failure.ts';

export type CapturePhase = NonNullable<ConstructorParameters<typeof CaptureError>[1]>;

/** Everything the earlier steps froze, plus the phase a failure is reported under. */
export type CaptureContext = {
  scope: CaptureScope;
  files: ReturnType<typeof inventory>;
  captured: CaptureExecution;
  result: z.infer<typeof resultManifestSchema> | null;
  progress: { phase: CapturePhase };
};
type Selection = CaptureScope['request']['selected_trials'][number];

const harborPath = (trial: TrialRecord) =>
  `trials/${trial.trial_id}/attempts/${String(trial.attempt)}/evidence/harbor/${trial.trial_id}__a${String(trial.attempt)}`;

const diagnosticFiles = [
  'trial.log',
  'kubernetes-launch.json',
  'kubernetes-runtime.json',
  'stdio-readiness.json',
  'steps/task/malm-outcome.json',
  'steps/debrief/agent/trajectory.json',
  'steps/debrief/agent/claude-code.txt',
];

const selectedAs = (trial: TrialRecord, selected: Selection) =>
  isDeepStrictEqual(
    {
      trial_id: trial.trial_id,
      attempt: trial.attempt,
      scenario_id: trial.scenario_id,
      coding_agent_index: trial.coding_agent_index,
      repetition: trial.repetition,
    },
    selected,
  );

const foreignTrial = (scope: CaptureScope, trial: TrialRecord, selected: Selection) =>
  trial.execution_id !== scope.identity.execution_id ||
  !selectedAs(trial, selected) ||
  (scope.group && scope.identity.status === 'completed' && trial.status !== 'completed') ||
  (trial.harbor_directory &&
    trial.harbor_directory !== join(scope.request.directory, harborPath(trial)));

const readTrial = async (context: CaptureContext, selected: Selection, recordPath: string) => {
  const trial = await context.files.json(recordPath, trialRecordSchema);
  if (foreignTrial(context.scope, trial, selected)) {
    throw invalid();
  }
  return trial;
};

const readCandidate = async (context: CaptureContext, trial: TrialRecord, name: string) => {
  const path = `grades/${trial.trial_id}/${name}`;
  const body = await context.files.source.read(path);
  if (!body) {
    throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
  }
  const grade = gradeSchema.parse(parseJson(body.toString('utf8')));
  if (
    name !== `${grade.grade_id}.json` ||
    grade.execution_id !== context.scope.identity.execution_id ||
    grade.trial_id !== trial.trial_id
  ) {
    throw invalid();
  }
  return grade.basis?.task_execution_id === (trial.harbor_trial_id ?? null)
    ? { path, grade, sha256: digest(body) }
    : undefined;
};

/** Grades for this trial's task execution, newest first. */
const gradeCandidates = async (context: CaptureContext, trial: TrialRecord) => {
  const candidates = [];
  for (const name of await context.files.source.list(`grades/${trial.trial_id}`)) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const candidate = await readCandidate(context, trial, name);
    if (candidate) {
      candidates.push(candidate);
    }
  }
  return candidates.sort(
    (a, b) =>
      b.grade.created_at.localeCompare(a.grade.created_at) ||
      b.grade.grade_id.localeCompare(a.grade.grade_id),
  );
};

type Candidate = Awaited<ReturnType<typeof gradeCandidates>>[number];

const pinnedGrade = (context: CaptureContext, trial: TrialRecord) => {
  const pinned = context.result?.trials.find((entry) => entry.trial_id === trial.trial_id);
  if (pinned && pinned.attempt !== trial.attempt) {
    throw invalid();
  }
  return pinned;
};

/** The grade the published result pins, otherwise the newest. */
const pickGrade = (context: CaptureContext, trial: TrialRecord, candidates: Candidate[]) => {
  const pinned = pinnedGrade(context, trial);
  const chosen = pinned
    ? candidates.find((item) => item.grade.grade_id === pinned.grade_id)
    : candidates[0];
  if (
    (pinned?.grade_id && !chosen) ||
    (context.scope.identity.status === 'completed' && trial.status === 'completed' && !chosen)
  ) {
    throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
  }
  return chosen;
};

/** The chosen grade must check the scenario's frozen requirements; it is retained byte for byte. */
const retainChosen = async (context: CaptureContext, chosen: Candidate, selected: Selection) => {
  const scenario = context.captured.execution.config.scenarios.find(
    (item) => item.id === selected.scenario_id,
  );
  if (!isDeepStrictEqual(chosen.grade.checks.requirements, scenario?.requirements)) {
    throw invalid();
  }
  await context.files.required(chosen.path, chosen.sha256);
};

const chooseGrade = async (context: CaptureContext, trial: TrialRecord, selected: Selection) => {
  const chosen = pickGrade(context, trial, await gradeCandidates(context, trial));
  if (chosen) {
    await retainChosen(context, chosen, selected);
  }
  return chosen;
};

const retainDiagnostics = async (context: CaptureContext, trial: TrialRecord) => {
  if (context.captured.rawDiagnostics && trial.harbor_directory) {
    for (const path of diagnosticFiles) {
      await context.files.add(`${harborPath(trial)}/${path}`, undefined, 'diagnostic');
    }
  }
};

/** Collects one selected attempt: its record, grade, diagnostics, failure cause and recovery. */
export const captureAttempt = async (context: CaptureContext, selected: Selection) => {
  const { files, progress } = context;
  progress.phase = 'trial';
  const recordPath = `trials/${selected.trial_id}/attempts/${String(selected.attempt)}/trial.json`;
  const trial = await readTrial(context, selected, recordPath);
  const chosen = await chooseGrade(context, trial, selected);
  progress.phase = 'grading';
  const { identity } = context.scope;
  const gradeState = await retainGrade(files, identity.execution_id, trial, chosen?.grade ?? null);
  await retainDiagnostics(context, trial);
  progress.phase = 'recovery';
  const failure = await readTrialExecutionFailure({
    read: (path) => files.source.read(path, 'diagnostic'),
    trial,
    harbor: harborPath(trial),
    secrets: context.scope.request.secrets,
  });
  return {
    trial_id: trial.trial_id,
    attempt: trial.attempt,
    status: trial.status,
    record: recordPath,
    grade: chosen?.path ?? null,
    ...(failure ? { failure } : {}),
    ...(gradeState ? { judge_state: gradeState } : {}),
    recovery: await retainRecoveryMinimum(
      files,
      context.captured.execution,
      trial,
      identity.owner_epoch,
    ),
  };
};
