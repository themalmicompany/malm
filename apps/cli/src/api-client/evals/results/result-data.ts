import {
  isControlCheckpoint,
  type controllerExecutionCheckpointSchema,
  type executionSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { accountArguments } from '../../account.ts';
import { apiClientError } from '../../client.ts';
import { jsonHash } from '../setup/definition.ts';
import { unchanged, type loadEvidence } from './context.ts';
import { readControllerResultPage } from './controller.ts';
import { readNativeTrials } from './native-trials.ts';

type Evidence = Awaited<ReturnType<typeof loadEvidence>>;
type ControllerManifest = z.infer<typeof controllerExecutionCheckpointSchema>;
type Verdict = 'passed' | 'failed' | 'incomplete';

/** Optional caller scope for reading results: an outer signal and the action it expects. */
export type ResultRead = {
  signal?: AbortSignal;
  expectedAction?: Pick<
    z.infer<typeof executionSchema>['work_request'],
    'request_id' | 'action_revision'
  >;
};

const judgePreview = (context: Evidence, trialId: string) => ({
  message:
    'Independent reviews are incomplete. Preview recovery using this trial’s saved evidence.',
  next_action: {
    argv: [
      'malm',
      ...accountArguments(context.account),
      'execution',
      'review',
      '--evaluation',
      context.execution.evaluation_id,
      '--execution',
      context.execution.id,
      '--trial',
      trialId,
      '--dry-run',
    ],
    cwd: process.cwd(),
  },
});

/** Name the first indexed trial whose final verdict is still incomplete; stop at the first match. */
const firstIncompleteTrial = async (
  context: Evidence,
  manifest: ControllerManifest,
  signal: AbortSignal,
) => {
  const baseline = jsonHash(manifest);
  let reference = manifest.result_pages;
  let entries = 0;
  while (reference) {
    const page = await readControllerResultPage({ context, manifest, reference, baseline, signal });
    entries += page.entries.length;
    if (entries > manifest.result_entries) {
      throw apiClientError(
        'RESULT_SCOPE_INVALID',
        'The parent result page differs from its frozen checkpoint.',
      );
    }
    const entry = page.entries.find(
      (item) =>
        (item.grading_revision?.verdict ?? item.grading?.verdict ?? 'incomplete') ===
          'incomplete' &&
        // Only a trial with independent reviews can be recovered by `malm execution review`.
        Boolean(
          context.execution.config_snapshot.scenarios.find(
            (scenario) => scenario.id === item.scenario_id,
          )?.expectations?.length,
        ),
    );
    if (entry) {
      return entry.trial_id;
    }
    reference = page.next;
  }
  return undefined;
};

/** The controller-recorded launch causes for failed or incomplete trials, when any exist. */
const failureCauses = (execution: z.infer<typeof executionSchema>) =>
  execution.kubernetes_status?.trial_failures.length
    ? execution.kubernetes_status.trial_failures
    : undefined;

const preparationFailure = (execution: z.infer<typeof executionSchema>) =>
  execution.kubernetes_status?.preparation_failure ?? undefined;

// Trial and reviewer processes must both be proven stopped; anything unproven stays unverified.
const processStop = (
  execution: z.infer<typeof executionSchema>,
): 'verified' | 'not_started' | 'unverified' => {
  const status = execution.kubernetes_status;
  if (!status || status.review_release.pending > 0) {
    return 'unverified';
  }
  const { stop } = status;
  const total = stop.verified + stop.not_started + stop.unverified;
  if (total === 0 || stop.unverified > 0) {
    return 'unverified';
  }
  return stop.verified > 0 ? 'verified' : 'not_started';
};

const failureFields = (execution: z.infer<typeof executionSchema>) => ({
  ...(failureCauses(execution) ? { trial_failures: failureCauses(execution) } : {}),
  ...(preparationFailure(execution) ? { preparation_failure: preparationFailure(execution) } : {}),
});

const resultHeader = (context: Evidence) => ({
  evaluation_id: context.execution.evaluation_id,
  execution_id: context.execution.id,
  current_request_id: context.execution.work_request.request_id,
  action_revision: context.execution.work_request.action_revision,
  status: context.execution.status,
  checkpoint_sha256: context.hash,
});

const resultSource = (context: Evidence) =>
  context.source ? { result_source: context.source } : {};

export const verdictExitCode = (check: boolean | undefined, verdict: Verdict) => {
  if (!check) {
    return 0;
  }
  return verdict === 'passed' ? 0 : verdict === 'failed' ? 2 : 3;
};

export const assertExpectedAction = (
  execution: Evidence['execution'],
  expectedAction: ResultRead['expectedAction'],
) => {
  if (
    expectedAction &&
    (execution.work_request.request_id !== expectedAction.request_id ||
      execution.work_request.action_revision !== expectedAction.action_revision)
  ) {
    throw apiClientError(
      'RESULT_CHANGED',
      'The action changed while reading its results. Watch the new action explicitly; no execution was retried.',
    );
  }
};

const controllerVerdict = (
  context: Evidence,
  manifest: ControllerManifest,
  grading: { failed: number; incomplete: number },
): Verdict => {
  if (
    !context.current ||
    context.execution.status !== 'completed' ||
    manifest.status !== 'completed' ||
    grading.incomplete
  ) {
    return 'incomplete';
  }
  return grading.failed ? 'failed' : 'passed';
};

const settledExecuteAction = (context: Evidence) =>
  context.current &&
  context.execution.status === 'completed' &&
  context.execution.work_request.action === 'execute';

const reviewableCheckpoint = (manifest: ControllerManifest) =>
  manifest.status === 'completed' &&
  manifest.redaction_checked &&
  manifest.grading?.incomplete &&
  manifest.progress.completed === manifest.progress.total;

/** Only a settled, fully captured execution with a frozen selection gets a review hint. */
const reviewRecoverable = (context: Evidence, manifest: ControllerManifest, verdict: Verdict) =>
  verdict === 'incomplete' &&
  settledExecuteAction(context) &&
  reviewableCheckpoint(manifest) &&
  context.execution.selection_manifest;

export const controllerResults = async (
  context: Evidence,
  manifest: ControllerManifest,
  deadline: AbortSignal,
) => {
  const { execution } = context;
  const grading = manifest.grading ?? {
    total: manifest.progress.total,
    passed: 0,
    failed: 0,
    incomplete: manifest.progress.total,
  };
  const verdict = controllerVerdict(context, manifest, grading);
  let reviewTrial: string | undefined;
  if (reviewRecoverable(context, manifest, verdict)) {
    reviewTrial = await firstIncompleteTrial(context, manifest, deadline);
  }
  await unchanged(context, deadline);
  return {
    ...resultHeader(context),
    evidence: 'available',
    verdict,
    grading,
    ...failureFields(execution),
    ...(reviewTrial ? judgePreview(context, reviewTrial) : {}),
    ...resultSource(context),
    trial_index: { entries: manifest.result_entries, page_size: 100 },
    process_stop: processStop(execution),
  };
};

const nativeCheckpointSettled = (
  context: Evidence,
  manifest: Exclude<Evidence['manifest'], ControllerManifest>,
) =>
  context.current && context.execution.status === 'completed' && manifest?.status === 'completed';

/** A control checkpoint or missing evidence holds no native trials to verify. */
const readManifestTrials = async (
  context: Evidence,
  manifest: Exclude<Evidence['manifest'], ControllerManifest>,
  deadline: AbortSignal,
) =>
  manifest && !isControlCheckpoint(manifest)
    ? await readNativeTrials({ context, manifest, signal: deadline })
    : { trials: [], pendingReviewTrial: undefined, complete: true };

const trialsVerdict = (complete: boolean, trials: { failed: boolean }[]): Verdict => {
  if (!complete) {
    return 'incomplete';
  }
  return trials.some((trial) => trial.failed) ? 'failed' : 'passed';
};

export const nativeResults = async (
  context: Evidence,
  manifest: Exclude<Evidence['manifest'], ControllerManifest>,
  deadline: AbortSignal,
) => {
  const { execution } = context;
  const settled = nativeCheckpointSettled(context, manifest);
  const native = await readManifestTrials(context, manifest, deadline);
  const verdict = trialsVerdict(settled && native.complete, native.trials);
  return {
    ...resultHeader(context),
    evidence: manifest ? 'available' : 'unavailable',
    ...resultSource(context),
    verdict,
    ...(native.pendingReviewTrial ? judgePreview(context, native.pendingReviewTrial) : {}),
    ...failureFields(execution),
    trials: native.trials,
    process_stop: processStop(execution),
    ...(execution.observation ? { observation: execution.observation } : {}),
  };
};
