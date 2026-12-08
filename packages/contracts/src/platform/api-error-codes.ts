import { analysisConnectionErrorCodes } from './api-error-codes/analysis-connection.ts';
import { evaluationExecutionErrorCodes } from './api-error-codes/evaluation-execution.ts';
import { platformErrorCodes } from './api-error-codes/platform.ts';
import { trialErrorCodes } from './api-error-codes/trial.ts';

/**
 * Stable error codes the public API returns in an error body as `error.code`.
 *
 * Each code is declared once with the HTTP status or statuses the API pairs it
 * with and its user-facing meaning. `ApiError` accepts only these codes, the
 * public error handler's own codes are declared here too, and the error-code
 * reference is generated from this registry. Model gateway codes reach only
 * trial pods and live in `modelErrorCodeSchema`.
 */
export const apiErrorCodes = {
  ...analysisConnectionErrorCodes,
  ...evaluationExecutionErrorCodes,
  ...platformErrorCodes,
  ...trialErrorCodes,
} as const;

export type ApiErrorCode = keyof typeof apiErrorCodes;
