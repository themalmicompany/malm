import { ApiHttpError } from '../client.ts';

/**
 * A submission's outcome is uncertain unless the API definitively rejected it.
 * Ordinary 4xx responses, including 429, are definitive; HTTP 408, HTTP 5xx,
 * transport failures and local response-scope mismatches are not.
 */
export const submissionOutcomeUncertain = (error: unknown): boolean =>
  !(
    error instanceof ApiHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );

/** Surface the API's own error fields in a submission failure's details. */
export const apiErrorDetails = (error: unknown) =>
  error instanceof ApiHttpError
    ? {
        status: error.status,
        api_error: {
          code: error.code,
          message: error.message,
          hint: error.hint,
          ...error.details,
        },
      }
    : {};
