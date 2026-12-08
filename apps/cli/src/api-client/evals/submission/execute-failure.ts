import { CliError } from '../../../errors.ts';
import { shellArgument } from '../../../presentation.ts';
import { accountArguments } from '../../account.ts';
import { ApiHttpError, unsupportedCliVersion } from '../../client.ts';
import { apiErrorDetails, submissionOutcomeUncertain } from '../outcome.ts';
import type { Submission } from './execute-request.ts';

export const isReportedAsIs = (error: unknown): boolean =>
  (error instanceof CliError && error.code === 'CLAUDE_PLAN_SECRET_FAILED') ||
  unsupportedCliVersion(error);

const resumeHint = ({ account, id, receiptPath }: Submission): string =>
  `Resume the same request with ${[
    'malm',
    ...accountArguments(account),
    'eval',
    'execute',
    '--evaluation',
    id,
    '--resume',
    receiptPath,
  ]
    .map(shellArgument)
    .join(' ')}.`;

/** The API's generic conflict hint does not say how to add a provider, so the CLI owns this one. */
export const aiProviderMissingHint =
  'Run malm ai-providers to add an API key or a Claude plan, then retry.';

const failureHint = (error: unknown, uncertain: boolean, submission: Submission): string => {
  if (uncertain) {
    return resumeHint(submission);
  }
  if (!(error instanceof ApiHttpError)) {
    return '';
  }
  if (error.code === 'AI_PROVIDER_MISSING') {
    return aiProviderMissingHint;
  }
  return error.status === 429 ? `${error.hint} ${resumeHint(submission)}` : error.hint;
};

/** The caller can act on a missing provider directly, so it keeps the API's code. */
const failureCode = (error: unknown) =>
  error instanceof ApiHttpError && error.code === 'AI_PROVIDER_MISSING'
    ? error.code
    : 'EXECUTION_REJECTED';

const failureMessage = (error: unknown, uncertain: boolean): string => {
  if (uncertain) {
    return 'The API may have accepted the execution. Do not create a replacement request.';
  }
  return error instanceof ApiHttpError
    ? error.message
    : 'The API rejected the execution submission.';
};

export const submissionFailure = (error: unknown, submission: Submission): CliError => {
  const uncertain = submissionOutcomeUncertain(error);
  return new CliError({
    code: uncertain ? 'SUBMISSION_UNCERTAIN' : failureCode(error),
    message: failureMessage(error, uncertain),
    hint: failureHint(error, uncertain, submission),
    retryable: uncertain || (error instanceof ApiHttpError && error.status === 429),
    details: {
      request_id: submission.receipt.request.request_id,
      receipt_path: submission.receiptPath,
      outcome_uncertain: uncertain,
      ...apiErrorDetails(error),
    },
  });
};
