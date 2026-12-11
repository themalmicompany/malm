import { join } from 'node:path';
import type { Database } from '../../../database/connection.ts';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  MTEST_OBSERVATION_DIRECTORY,
  automaticJudgmentStateSchema,
  gradeMtestObservation,
  inputPathSchema,
  mtestObservationEvidencePaths,
  trialForId,
  type EvalConfig,
} from '@malm/eval-contracts';
import { controllerReleaseReceiptSchema } from './capture/capture.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { observationPlanFor } from './observation-lifecycle.ts';
import { readSealedObservationPair, type Plan } from './observation-phase.ts';
import { LinearObservationError } from './observation.ts';
import {
  placeSealedCopies,
  readNoFollow,
  reuseBaselineCopies,
  type CheckpointFile,
  type SealedCopies,
} from './observation-grading-copies.ts';
import {
  assertBoundToRelease,
  assertReleasedTrial,
  committedReleaseArtifact,
  type ReleaseReceipt,
} from './observation-grading-release.ts';
import { controllerAttemptDirectory } from './runtime.ts';
import { optionalControllerFact } from './state.ts';

type ActionScope = {
  org_id: string;
  evaluation_id: string;
  execution_id: string;
  request_id: string;
  controller_id: string;
  action_revision: number;
};

type GradingWork = {
  config: EvalConfig;
  input_manifest: { sha256: string };
};

type AttemptReference = { judge_state?: { path: string; sha256: string } | undefined };

/** The frozen plan fields the controller can derive before it reads the committed release. */
type ReleasePlan = Omit<Plan, 'artifact_sha256'>;

/** Everything the controller staged, or the fixed paths that must stay uncited. */
export type ControllerObservationExpectation =
  SealedCopies | { status: 'incomplete'; paths: [string, string] | null };

const observationCopyPattern = new RegExp(
  `(?:^|/)${MTEST_OBSERVATION_DIRECTORY}/(?:before|after)\\.json$`,
  'u',
);

/**
 * Resolve the frozen observation plan for one saved trial. A scenario that does not
 * declare the check is inert; a declaring scenario without its allocated issue is a
 * frozen-config contradiction, not a missing verdict. The artifact binding is read from
 * the committed release afterwards, not from the current controller runtime.
 */
const observationGradingPlan = (input: {
  work: GradingWork;
  scope: ActionScope;
  trial: { trial_id: string; attempt: number };
}) => {
  const selected = trialForId(input.scope.execution_id, input.work.config, input.trial.trial_id);
  if (!selected) {
    throw new Error('Saved trial is outside its frozen matrix.');
  }
  const scenario = input.work.config.scenarios.find((entry) => entry.id === selected.scenario_id);
  if (!scenario?.requirements?.some((requirement) => requirement.kind === 'linear-observation')) {
    return null;
  }
  const planned = observationPlanFor(input.work.config, selected);
  if (!planned) {
    throw new Error('A declaring scenario has no frozen MTEST observation allocation.');
  }
  const plan: ReleasePlan = {
    issue_id: planned.issue_id,
    source_sha256: input.work.input_manifest.sha256,
    config_sha256: canonicalJson(toJsonValue(input.work.config)).hash,
  };
  return { plan, trial: selected };
};

/** The snapshot directory is named only by the sealed judge state; never guess it. */
const observationSnapshot = async (input: {
  target: string;
  attempt: AttemptReference;
  scope: ActionScope;
  trial: { trial_id: string };
}) => {
  const reference = input.attempt.judge_state;
  if (!reference) {
    return null;
  }
  const bytes = await readNoFollow(join(input.target, reference.path));
  if (sha256(bytes) !== reference.sha256) {
    throw new Error('Saved judge state changed before observation staging.');
  }
  const state = automaticJudgmentStateSchema.parse(parseJson(bytes.toString('utf8')));
  if (state.execution_id !== input.scope.execution_id || state.trial_id !== input.trial.trial_id) {
    throw new Error('Saved judge state belongs to another trial.');
  }
  const path = state.snapshot?.path;
  if (!path) {
    return null;
  }
  const parsed = inputPathSchema.safeParse(path);
  if (!parsed.success) {
    throw new Error('Saved observation snapshot path is unsafe.');
  }
  return parsed.data;
};
type StageInput = {
  config: ExecutionControllerConfig;
  pool: Database;
  scope: ActionScope;
  work: GradingWork;
  trial: { trial_id: string; attempt: number };
  attempt: AttemptReference;
  target: string;
  baseline: { files: ReadonlyArray<CheckpointFile> } | null;
};

type SealedPair = NonNullable<Awaited<ReturnType<typeof readSealedObservationPair>>>;

/** The fixed copy paths exist only when the sealed state names a snapshot. */
const observationCopyPaths = async (input: StageInput) => {
  const snapshot = await observationSnapshot({
    target: input.target,
    attempt: input.attempt,
    scope: input.scope,
    trial: input.trial,
  });
  const paths = snapshot ? mtestObservationEvidencePaths(snapshot) : null;
  const fixed: [string, string] | null = paths ? [paths.before, paths.after] : null;
  return { snapshot, paths, fixed };
};

const baselineOrIncomplete = async (
  input: StageInput,
  fixed: [string, string] | null,
): Promise<ControllerObservationExpectation> =>
  (await reuseBaselineCopies({
    baseline: input.baseline,
    paths: fixed,
    target: input.target,
  })) ?? { status: 'incomplete', paths: fixed };

/** Null when an unresolved marker or conflicting facts mean no sealed pair can exist. */
const sealedPairUnlessUnresolved = async (
  request: Parameters<typeof readSealedObservationPair>[0],
) => {
  try {
    return { pair: await readSealedObservationPair(request) };
  } catch (error) {
    if (
      error instanceof LinearObservationError &&
      (error.code === 'LINEAR_OBSERVATION_UNRESOLVED' ||
        error.code === 'LINEAR_OBSERVATION_CONFLICT')
    ) {
      return null;
    }
    throw error;
  }
};

const assertGradable = (plan: Plan, released: ReleaseReceipt, pair: SealedPair) => {
  const grade = gradeMtestObservation({
    issue_id: plan.issue_id,
    scope: {
      org_id: released.scope.org_id,
      execution_id: released.scope.execution_id,
      trial_id: released.scope.trial_id,
      attempt: released.scope.attempt,
    },
    before: pair.before,
    after: pair.after,
    binding: {
      source_sha256: plan.source_sha256,
      config_sha256: plan.config_sha256,
      artifact_sha256: plan.artifact_sha256,
    },
  });
  if (grade.status !== 'graded') {
    throw new Error(`Saved observation cannot be graded (${grade.reason}).`);
  }
};

/**
 * Place the byte copies the sealed saved grader expects. The controller is the only writer
 * of `controller-observation/`, and it reuses the two receipts it sealed for the released
 * trial instead of reading Linear a second time.
 */
export const stageControllerObservation = async (
  input: StageInput,
): Promise<ControllerObservationExpectation | null> => {
  const trial = input.trial;
  const resolved = observationGradingPlan({
    work: input.work,
    scope: input.scope,
    trial,
  });
  if (!resolved) {
    return null;
  }
  const { snapshot, paths, fixed } = await observationCopyPaths(input);
  const directory = controllerAttemptDirectory(input.config, {
    execution_id: input.scope.execution_id,
    trial_id: trial.trial_id,
    attempt: trial.attempt,
  });
  const released = await optionalControllerFact(
    join(directory, 'capture-released.json'),
    controllerReleaseReceiptSchema,
  );
  if (!released) {
    return baselineOrIncomplete(input, fixed);
  }
  assertReleasedTrial(released, input);
  const { committed, artifact_sha256 } = await committedReleaseArtifact(input.pool, released);
  const plan: Plan = { ...resolved.plan, artifact_sha256 };
  // The saved grader then keeps its frozen ungradable finding instead of failing the
  // action; absent copies are never rescued by a baseline reuse here.
  const sealed = await sealedPairUnlessUnresolved({ directory, scope: released.scope, plan });
  if (!sealed) {
    return { status: 'incomplete', paths: fixed };
  }
  const pair = sealed.pair;
  if (!pair || !snapshot || !paths) {
    return baselineOrIncomplete(input, fixed);
  }
  assertBoundToRelease(pair.after, committed);
  assertGradable(plan, released, pair);
  return placeSealedCopies({ target: input.target, snapshot, paths, pair });
};

const verifySealedCopies = (expectation: SealedCopies, files: ReadonlyArray<CheckpointFile>) => {
  for (const expected of expectation.files) {
    const file = files.find((entry) => entry.path === expected.path);
    if (!file || file.sha256 !== expected.sha256 || file.bytes !== expected.bytes) {
      throw new Error('Saved grading observation copy differs from its sealed receipt.');
    }
  }
};

/**
 * Before upload, reject a checkpoint that cites copies the controller did not seal. A
 * missing pair keeps the frozen ungradable finding and never becomes a pass.
 */
export const verifyControllerObservation = (
  expectation: ControllerObservationExpectation | null,
  files: ReadonlyArray<CheckpointFile>,
) => {
  if (!expectation) {
    return;
  }
  if (expectation.status === 'sealed') {
    verifySealedCopies(expectation, files);
    return;
  }
  const cited = expectation.paths
    ? files.some((entry) => expectation.paths?.includes(entry.path))
    : files.some((entry) => observationCopyPattern.test(entry.path));
  if (cited) {
    throw new Error('Saved grading cites an unsealed controller observation copy.');
  }
};
