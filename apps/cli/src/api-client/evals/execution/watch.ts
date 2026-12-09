import { setTimeout } from 'node:timers/promises';
import { CliError } from '../../../errors.ts';
import type { z } from 'zod';
import type { executionSchema } from '@malm/eval-contracts';
import { loadAccount, accountArguments } from '../../account.ts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { apiClientError } from '../../client.ts';
import { executionReadError, readExecution, executionSummary, cancelExecution } from './access.ts';
import { watchOptionsSchema } from './execution.schema.ts';
import { readResults } from '../results/results.ts';
import { deleteRecordedPlanSecret, readPlanSecretRecord } from '../submission/plan-secret.ts';

type Execution = z.infer<typeof executionSchema>;
type WatchReason = 'once' | 'terminal' | 'unknown' | 'timeout' | 'interrupted' | 'action_changed';
type NextAction = { message: string; next_action: { argv: string[]; cwd: string } };

/** An optional outer signal and a callback for every execution read. */
type WatchObserver = {
  signal?: AbortSignal;
  onUpdate?: (execution: Execution) => void;
};

/** What one watch knows so far; the result reads it when the watch ends. */
type WatchState = {
  accountOptions: z.infer<typeof accountOptionsSchema>;
  options: z.infer<typeof watchOptionsSchema>;
  signal: AbortSignal | undefined;
  observation: AbortSignal;
  last: Execution | null;
  expectedRequest: string | undefined;
  continuationOptions: string[];
};

type WatchEnd = {
  reason: WatchReason;
  exitCode: number;
  grading?: string;
  next?: NextAction | undefined;
};

// The API sends no `observation`; the controller's per-trial release counts are the evidence.
const resourceRelease = (execution: Execution) => {
  const status = execution.kubernetes_status;
  if (!status) {
    return execution.observation?.release ?? 'unverified';
  }
  const { verified, not_started, pending_receipt, unreleased, unverified } = status.release;
  return !status.wait &&
    verified + not_started === status.total &&
    pending_receipt + unreleased + unverified + status.review_release.pending === 0
    ? 'acknowledged'
    : 'unverified';
};

const observationMessage = (reason: WatchReason, grading: string) =>
  reason === 'timeout'
    ? 'Observation timed out; execution may still be running. This command did not cancel or resubmit work.'
    : reason === 'interrupted'
      ? 'Observation interrupted; cloud work was not cancelled.'
      : reason === 'terminal' && grading === 'incomplete'
        ? 'Execution finished with incomplete grading. Read the saved results for details.'
        : 'Observation ended; execution outcome and grade remain separate.';

const continuationAction = (state: WatchState, reason: WatchReason, grading: string) => {
  const incomplete = reason === 'terminal' && grading === 'incomplete';
  return {
    argv: [
      'malm',
      ...state.continuationOptions,
      'execution',
      incomplete ? 'results' : 'watch',
      '--evaluation',
      state.options.evaluation,
      '--execution',
      state.options.execution,
      ...(state.expectedRequest && !incomplete ? ['--request', state.expectedRequest] : []),
    ],
    cwd: process.cwd(),
  };
};

const watchedExecution = (state: WatchState) =>
  state.last && !state.options.details ? executionSummary(state.last) : state.last;

const watchResult = (state: WatchState, end: WatchEnd) => {
  const { last } = state;
  const grading = end.grading ?? 'not_checked';
  return {
    data: {
      execution: watchedExecution(state),
      observation: {
        reason: end.reason,
        grading,
        resource_release: last ? resourceRelease(last) : 'unverified',
        message: end.next?.message ?? observationMessage(end.reason, grading),
        next_action: end.next?.next_action ?? continuationAction(state, end.reason, grading),
      },
    },
    exitCode: end.exitCode,
  };
};

const cleanupPlanSecret = async (state: WatchState) => {
  if (!(await readPlanSecretRecord(state.options.execution))) {
    return;
  }
  await deleteRecordedPlanSecret(state.accountOptions, state.options.execution).catch(() => false);
};

// A terminal top-level status can still report cleanup that is explicitly
// pending; keep observing until the acknowledgement or reviewer cleanup clears.
const releasePending = (status: Execution['kubernetes_status']) =>
  (status?.release.pending_receipt ?? 0) > 0 || (status?.review_release.pending ?? 0) > 0;

const cleanupPending = (execution: Execution) => {
  const status = execution.kubernetes_status;
  const waitCode = status?.wait?.code;
  return (
    waitCode === 'awaiting_receipt' ||
    waitCode === 'awaiting_reviewer_cleanup' ||
    releasePending(status)
  );
};

const completedResult = async (state: WatchState, execution: Execution) => {
  await cleanupPlanSecret(state);
  const result = await readResults(
    state.accountOptions,
    { evaluation: state.options.evaluation, execution: state.options.execution, check: true },
    { signal: state.observation, expectedAction: execution.work_request },
  );
  const { verdict, message, next_action } = result.data;
  return watchResult(state, {
    reason: 'terminal',
    exitCode: result.exitCode,
    grading: verdict,
    next: message && next_action ? { message, next_action } : undefined,
  });
};

/** The terminal result once cleanup has settled, or null to keep observing. */
const settledResult = async (state: WatchState, execution: Execution) => {
  const pending = cleanupPending(execution);
  if (!pending && execution.status === 'completed') {
    return await completedResult(state, execution);
  }
  if (!pending && ['failed', 'cancelled'].includes(execution.status)) {
    await cleanupPlanSecret(state);
    return watchResult(state, { reason: 'terminal', exitCode: 3 });
  }
  return null;
};

/** Read the execution once; return the result when the watch ends, otherwise null. */
const watchStep = async (
  state: WatchState,
  account: Awaited<ReturnType<typeof loadAccount>>,
  onUpdate: WatchObserver['onUpdate'],
) => {
  const { options } = state;
  const current = await readExecution(
    account,
    { evaluation: options.evaluation, execution: options.execution },
    state.observation,
    { captureWait: true, captureStatus: true },
  );
  state.expectedRequest ??= current.work_request.request_id;
  if (current.work_request.request_id !== state.expectedRequest) {
    return watchResult(state, { reason: 'action_changed', exitCode: 3 });
  }
  state.last = current;
  onUpdate?.(current);
  if (options.once) {
    if (['completed', 'failed', 'cancelled'].includes(current.status)) {
      await cleanupPlanSecret(state);
    }
    return watchResult(state, { reason: 'once', exitCode: 0 });
  }
  if (current.status === 'unknown') {
    return watchResult(state, { reason: 'unknown', exitCode: 3 });
  }
  return await settledResult(state, current);
};

const abortedResult = async (state: WatchState) => {
  const { options } = state;
  if (state.signal?.aborted && (await readPlanSecretRecord(options.execution))) {
    // A CLI-owned plan Secret dies with its local observation.
    await cancelExecution(state.accountOptions, {
      evaluation: options.evaluation,
      execution: options.execution,
    }).catch(() => undefined);
    await cleanupPlanSecret(state);
  }
  return watchResult(state, {
    reason: state.signal?.aborted ? 'interrupted' : 'timeout',
    exitCode: state.signal?.aborted ? 130 : 1,
  });
};

const watchFailure = async (state: WatchState, error: unknown) => {
  if (state.observation.aborted) {
    return await abortedResult(state);
  }
  if (error instanceof CliError) {
    if (error.code === 'RESULT_CHANGED') {
      return watchResult(state, { reason: 'action_changed', exitCode: 3 });
    }
    throw error;
  }
  throw executionReadError(error instanceof Error ? error : new Error());
};

const observationSignal = (signal: AbortSignal | undefined, timeout: number | undefined) =>
  AbortSignal.any([
    ...(signal ? [signal] : []),
    ...(timeout === undefined ? [] : [AbortSignal.timeout(timeout * 1000)]),
  ]);

export const watchExecution = async (
  accountOptions: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof watchOptionsSchema>,
  observer: WatchObserver = {},
) => {
  const parsed = watchOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw apiClientError(
      'EXECUTION_OPTIONS_INVALID',
      'Select valid IDs, a 1–30 second interval and, if supplied, a timer-safe timeout.',
    );
  }
  const options = parsed.data;
  const { signal } = observer;
  const observation = observationSignal(signal, options.timeout);
  const state: WatchState = {
    accountOptions,
    options,
    signal,
    observation,
    last: null,
    expectedRequest: options.request,
    continuationOptions: accountOptions.apiOrigin
      ? ['--api-origin', accountOptions.apiOrigin, '--profile', accountOptions.profile]
      : ['--profile', accountOptions.profile],
  };
  try {
    const account = await loadAccount(accountOptions, observation);
    state.continuationOptions = accountArguments(account);
    for (;;) {
      observation.throwIfAborted();
      const result = await watchStep(state, account, observer.onUpdate);
      if (result) {
        return result;
      }
      await setTimeout(options.interval * 1000, undefined, { signal: observation });
    }
  } catch (error) {
    return await watchFailure(state, error);
  }
};
