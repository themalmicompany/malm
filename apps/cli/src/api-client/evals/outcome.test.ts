import { expect, test } from 'vitest';
import { CliError } from '../../errors.ts';
import { ApiHttpError } from '../client.ts';
import { apiErrorDetails, submissionOutcomeUncertain } from './outcome.ts';

test.each([400, 404, 409, 422, 429])('HTTP %i is a definitive submission rejection', (status) => {
  expect(submissionOutcomeUncertain(new ApiHttpError(status))).toBe(false);
});

test.each([408, 500, 502, 503, 504])('HTTP %i preserves submission uncertainty', (status) => {
  expect(submissionOutcomeUncertain(new ApiHttpError(status))).toBe(true);
});

test('transport failure preserves submission uncertainty', () => {
  expect(submissionOutcomeUncertain(new Error('socket hang up'))).toBe(true);
});

test('response-scope mismatch preserves submission uncertainty', () => {
  expect(
    submissionOutcomeUncertain(
      new CliError({
        code: 'EXECUTION_SCOPE_INVALID',
        message: 'Response differs.',
        hint: 'Check the execution ID.',
      }),
    ),
  ).toBe(true);
});

test('an API error contributes its status and API fields to the details', () => {
  expect(
    apiErrorDetails(
      new ApiHttpError(422, undefined, {
        code: 'EVALUATION_INVALID',
        message: 'The evaluation is invalid.',
        retryable: false,
        request_id: 'req_123',
        hint: 'Check the definition.',
        details: { field: 'grading' },
      }),
    ),
  ).toStrictEqual({
    status: 422,
    api_error: {
      code: 'EVALUATION_INVALID',
      message: 'The evaluation is invalid.',
      hint: 'Check the definition.',
      field: 'grading',
      status: 422,
      request_id: 'req_123',
    },
  });
});

test('a local failure contributes no API details', () => {
  expect(apiErrorDetails(new Error('socket hang up'))).toStrictEqual({});
});
