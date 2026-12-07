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

// The API sends no `observation`; the controller's per-trial release counts are the evidence.
const resourceRelease = (execution: z.infer<typeof executionSchema>) => {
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

export const watchExecution = async (
  accountOptions: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof watchOptionsSchema>,
  signal?: AbortSignal,
  onUpdate?: (execution: z.infer<typeof executionSchema>) => void,
) => {
  const parsed = watchOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw apiClientError(
      'EXECUTION_OPTIONS_INVALID',
      'Select valid IDs, a 1–30 second interval and, if supplied, a timer-safe timeout.',
    );
  }
  const options = parsed.data;
  const observation = AbortSignal.any([
    ...(signal ? [signal] : []),
    ...(options.timeout === undefined ? [] : [AbortSignal.timeout(options.timeout * 1000)]),
  ]);
  let last: z.infer<typeof executionSchema> | null = null;
  let expectedRequest = options.request;
  let continuationOptions = accountOptions.apiOrigin
    ? ['--api-origin', accountOptions.apiOrigin, '--profile', accountOptions.profile]
    : ['--profile', accountOptions.profile];
  const finish = (
    reason: 'once' | 'terminal' | 'unknown' | 'timeout' | 'interrupted' | 'action_changed',
    exitCode: number,
    grading = 'not_checked',
    next?: { message: string; next_action: { argv: string[]; cwd: string } },
  ) => ({
    data: {
      execution: last && !options.details ? executionSummary(last) : last,
      observation: {
        reason,
        grading,
        resource_release: last ? resourceRelease(last) : 'unverified',
        message:
          next?.message ??
          (reason === 'timeout'
            ? 'Observation timed out; execution may still be running. This command did not cancel or resubmit work.'
            : reason === 'interrupted'
              ? 'Observation interrupted; cloud work was not cancelled.'
              : reason === 'terminal' && grading === 'incomplete'
                ? 'Execution finished with incomplete grading. Read the saved results for details.'
                : 'Observation ended; execution outcome and grade remain separate.'),
        next_action: next?.next_action ?? {
          argv: [
            'malm',
            ...continuationOptions,
            'execution',
            reason === 'terminal' && grading === 'incomplete' ? 'results' : 'watch',
            '--evaluation',
            options.evaluation,
            '--execution',
            options.execution,
            ...(expectedRequest && (reason !== 'terminal' || grading !== 'incomplete')
              ? ['--request', expectedRequest]
              : []),
          ],
          cwd: process.cwd(),
        },
      },
    },
    exitCode,
  });
  const cleanupPlanSecret = async () => {
    if (!(await readPlanSecretRecord(options.execution))) {
      return;
    }
    await deleteRecordedPlanSecret(accountOptions, options.execution).catch(() => false);
  };
  try {
    const account = await loadAccount(accountOptions, observation);
    continuationOptions = accountArguments(account);
    for (;;) {
      observation.throwIfAborted();
      const current = await readExecution(
        account,
        { evaluation: options.evaluation, execution: options.execution },
        observation,
        { captureWait: true, captureStatus: true },
      );
      expectedRequest ??= current.work_request.request_id;
      if (current.work_request.request_id !== expectedRequest) {
        return finish('action_changed', 3);
      }
      last = current;
      onUpdate?.(last);
      if (options.once) {
        if (['completed', 'failed', 'cancelled'].includes(last.status)) {
          await cleanupPlanSecret();
        }
        return finish('once', 0);
      }
      if (last.status === 'unknown') {
        return finish('unknown', 3);
      }
      // A terminal top-level status can still report cleanup that is explicitly
      // pending; keep observing until the acknowledgement or reviewer cleanup clears.
      const waitCode = last.kubernetes_status?.wait?.code;
      const cleanupPending =
        waitCode === 'awaiting_receipt' ||
        waitCode === 'awaiting_reviewer_cleanup' ||
        (last.kubernetes_status?.release.pending_receipt ?? 0) > 0 ||
        (last.kubernetes_status?.review_release.pending ?? 0) > 0;
      if (!cleanupPending && last.status === 'completed') {
        await cleanupPlanSecret();
        const result = await readResults(
          accountOptions,
          { evaluation: options.evaluation, execution: options.execution, check: true },
          observation,
          last.work_request,
        );
        const { verdict, message, next_action } = result.data;
        return finish(
          'terminal',
          result.exitCode,
          verdict,
          message && next_action ? { message, next_action } : undefined,
        );
      }
      if (!cleanupPending && ['failed', 'cancelled'].includes(last.status)) {
        await cleanupPlanSecret();
        return finish('terminal', 3);
      }
      await setTimeout(options.interval * 1000, undefined, { signal: observation });
    }
  } catch (error) {
    if (observation.aborted) {
      if (signal?.aborted && (await readPlanSecretRecord(options.execution))) {
        // A CLI-owned plan Secret dies with its local observation.
        await cancelExecution(accountOptions, {
          evaluation: options.evaluation,
          execution: options.execution,
        }).catch(() => undefined);
        await cleanupPlanSecret();
      }
      return finish(signal?.aborted ? 'interrupted' : 'timeout', signal?.aborted ? 130 : 1);
    }
    if (error instanceof CliError) {
      if (error.code === 'RESULT_CHANGED') {
        return finish('action_changed', 3);
      }
      throw error;
    }
    throw executionReadError(error instanceof Error ? error : new Error());
  }
};
