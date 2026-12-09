import type { z } from 'zod';
import { CliError } from '../../../errors.ts';
import { toJsonValue } from '@malm/contracts';
import { executionSchema } from '@malm/eval-contracts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { loadAccount, accountArguments } from '../../account.ts';
import {
  ApiHttpError,
  apiClientError,
  requestApiJson,
  unsupportedCliVersion,
} from '../../client.ts';
import { writeLocalJson } from '../../files/local.ts';
import { scopeFor } from '../setup/definition.ts';
import { apiErrorDetails, submissionOutcomeUncertain } from '../outcome.ts';
import { scopedExecution } from '../execution/access.ts';
import { loadEvidence } from '../results/context.ts';
import {
  prepareSavedReceipt,
  resumeSavedReceipt,
  savedErrorPrefix,
  type SavedAction,
  type SavedRequest,
} from './request-receipt.ts';
import { savedResponseDiffers } from './request-response.ts';
import { savedActionOptionsSchema, type savedActionReceiptSchema } from './saved.schema.ts';

type SavedSubmission = {
  action: SavedAction;
  accountOptions: z.infer<typeof accountOptionsSchema>;
  raw: z.input<typeof savedActionOptionsSchema>;
  signal: AbortSignal;
};

type SavedReceipt = {
  receipt: z.infer<typeof savedActionReceiptSchema>;
  receiptPath: string;
};

type SavedPost = SavedRequest & { account: Awaited<ReturnType<typeof loadAccount>> };

const savedActionFailure = (saved: SavedPost, prepared: SavedReceipt, error: unknown) => {
  const label = saved.action === 'judge' ? 'review' : saved.action;
  const uncertain = submissionOutcomeUncertain(error);
  return new CliError({
    code: uncertain ? `${saved.errorPrefix}_UNCERTAIN` : `${saved.errorPrefix}_REJECTED`,
    message: uncertain
      ? `The API may have accepted ${label}. Do not create a replacement request.`
      : `The API rejected ${label}.`,
    hint: `Resume the same request with execution ${label} using the same IDs and --resume <receipt_path>. A retired request must be read as history.`,
    retryable: uncertain || (error instanceof ApiHttpError && error.status === 429),
    details: {
      request_id: prepared.receipt.request.request_id,
      receipt_path: prepared.receiptPath,
      outcome_uncertain: uncertain,
      ...apiErrorDetails(error),
    },
  });
};

/** Submit the receipt's request and record the revision the API accepted. */
const postSavedAction = async (saved: SavedPost, prepared: SavedReceipt) => {
  const { action, account, binding, options } = saved;
  const { receipt, receiptPath } = prepared;
  const label = action === 'judge' ? 'review' : action;
  try {
    const execution = scopedExecution(
      await requestApiJson(
        account.origin,
        account.key,
        `/v1/orgs/${binding.organization_id}/executions/${options.execution}/${label}`,
        executionSchema,
        {
          method: 'POST',
          json: toJsonValue(receipt.request),
          statuses: [200, 202],
          maxBytes: 2 * 1024 ** 2,
          ...(action === 'judge' ? { timeoutMs: null } : {}),
          signal: saved.signal,
        },
      ),
      binding.organization_id,
      options.evaluation,
      options.execution,
    );
    if (savedResponseDiffers(execution, receipt, action)) {
      throw apiClientError(
        `${saved.errorPrefix}_SCOPE_INVALID`,
        'The response differs from the saved action or its selected attempts.',
      );
    }
    await writeLocalJson(
      receiptPath,
      toJsonValue({ ...receipt, accepted_action_revision: execution.work_request.action_revision }),
    );
    return {
      execution,
      receipt_path: receiptPath,
      resumed: Boolean(options.resume),
      next_action: {
        argv: [
          'malm',
          ...accountArguments(account),
          'execution',
          'watch',
          '--evaluation',
          execution.evaluation_id,
          '--execution',
          execution.id,
          '--request',
          execution.work_request.request_id,
        ],
        cwd: process.cwd(),
      },
    };
  } catch (error) {
    if (unsupportedCliVersion(error)) {
      throw error;
    }
    throw savedActionFailure(saved, prepared, error);
  }
};

const submitSavedAction = async (submission: SavedSubmission) => {
  const { action, accountOptions, signal } = submission;
  const options = savedActionOptionsSchema.parse(submission.raw);
  const errorPrefix = savedErrorPrefix(action);
  if (options.baseline && action !== 'judge') {
    throw apiClientError(
      'SAVED_OPTIONS_INVALID',
      'Only review accepts an explicit recovery baseline.',
    );
  }
  const context = options.resume
    ? null
    : await loadEvidence(accountOptions, options, signal, options.baseline);
  const account = context?.account ?? (await loadAccount(accountOptions, signal));
  const binding = scopeFor(account);
  const scope = {
    orgId: binding.organization_id,
    evaluationId: options.evaluation,
    executionId: options.execution,
  };
  const saved = { action, errorPrefix, options, binding, scope, signal };
  const prepared = options.resume
    ? await resumeSavedReceipt(saved, options.resume)
    : await prepareSavedReceipt(saved, context);
  if ('dry_run' in prepared) {
    return prepared;
  }
  return postSavedAction({ ...saved, account }, prepared);
};

export const requestSavedEvaluation = async (
  action: SavedAction,
  accountOptions: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof savedActionOptionsSchema>,
) => {
  const controller = new AbortController();
  const interrupt = () => {
    controller.abort();
  };
  process.once('SIGINT', interrupt);
  try {
    return await submitSavedAction({ action, accountOptions, raw, signal: controller.signal });
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw apiClientError(
      `${savedErrorPrefix(action)}_UNAVAILABLE`,
      'Could not validate the saved selection or receipt. No replacement request was created.',
    );
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
};
