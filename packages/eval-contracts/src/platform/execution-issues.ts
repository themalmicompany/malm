import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { EvalConfig } from '../config/eval-config.schema.ts';
import type { TrialSelectionManifest } from './selection/manifest.schema.ts';
import { trialSelectionBatch } from './selection/manifest.ts';
import { trialMatrixSize } from '../execution/enumerate-trials.ts';

type TrialSelection = {
  trial_id: string;
  scenario_id: string;
  coding_agent_index: number;
  repetition: number;
  attempt: number;
};
type ExecutionSelection = {
  id: string;
  progress?:
    | {
        total: number;
        requested_concurrency?: number | undefined;
        effective_concurrency?: number | undefined;
      }
    | undefined;
  config_snapshot: EvalConfig;
  selected_trials: TrialSelection[];
  selection_manifest?: TrialSelectionManifest | undefined;
  resources: { concurrency: number };
};
type ExecutionIssue = { path: string[]; message: string };

const progressMatches = (execution: ExecutionSelection) => {
  const { progress, selection_manifest: manifest, config_snapshot: config } = execution;
  if (!progress) {
    return true;
  }
  const requested = config.settings.concurrency;
  const allowance = Math.min(requested, execution.resources.concurrency);
  return (
    progress.total === (manifest?.count ?? execution.selected_trials.length) &&
    (progress.requested_concurrency ?? requested) === requested &&
    (progress.effective_concurrency ?? allowance) <= allowance
  );
};

/** The first 64 trials the frozen manifest selects, or none past that size. */
const expectedSelection = (execution: ExecutionSelection, manifest: TrialSelectionManifest) =>
  manifest.count > 64
    ? []
    : trialSelectionBatch(execution.id, execution.config_snapshot, manifest, 0, 64).map(
        ({ trial_id, scenario_id, coding_agent_index, repetition, attempt }) => ({
          trial_id,
          scenario_id,
          coding_agent_index,
          repetition,
          attempt,
        }),
      );

const selectionIssue = (execution: ExecutionSelection): ExecutionIssue | undefined => {
  const manifest = execution.selection_manifest;
  if (!manifest) {
    return execution.selected_trials.length
      ? undefined
      : { path: ['selected_trials'], message: 'Execution requires a frozen selection.' };
  }
  if (
    manifest.config_sha256 !== canonicalJson(toJsonValue(execution.config_snapshot)).hash ||
    manifest.matrix_size !== trialMatrixSize(execution.config_snapshot)
  ) {
    return {
      path: ['selection_manifest'],
      message: 'Selection differs from the frozen configuration.',
    };
  }
  const expected = canonicalJson(toJsonValue(expectedSelection(execution, manifest))).hash;
  return expected === canonicalJson(toJsonValue(execution.selected_trials)).hash
    ? undefined
    : {
        path: ['selection_manifest'],
        message: 'Execution selection differs from its frozen configuration.',
      };
};

const progressIssue: ExecutionIssue = {
  path: ['progress'],
  message: 'Progress differs from the accepted selection or concurrency allowance.',
};

/** Progress and selection issues of one execution record, in the order they are reported. */
export const executionIssues = (execution: ExecutionSelection): ExecutionIssue[] => {
  const selection = selectionIssue(execution);
  return [
    ...(progressMatches(execution) ? [] : [progressIssue]),
    ...(selection ? [selection] : []),
  ];
};
