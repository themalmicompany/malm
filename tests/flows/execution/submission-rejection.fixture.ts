import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import type { submissionReceiptSchema } from '../../../apps/cli/src/api-client/evals/submission/submission.schema.ts';
import type { z } from 'zod';
import {
  evaluation,
  id,
  otherKey,
  reference,
  type SubmissionServer,
} from './submission.fixture.ts';

/** Registers the rejection tests; the first needs the receipt the accepted tests produced. */
export const rejectedSubmissionTests = (
  server: SubmissionServer,
  accepted: () => z.infer<typeof submissionReceiptSchema> | undefined,
) => {
  const { cli, failureOf, receiptFor, writeReceipt } = server;

  test('a reused request id with different inputs is rejected without changes', async () => {
    const receipt = accepted();
    expect.assert(receipt, 'needs the acceptance tests; run this file in order');
    const { admin } = server;
    const request = receipt.request;
    const rows = (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows;
    const conflictPath = await writeReceipt(
      'conflict.json',
      receiptFor({ ...request, expected_revision: 2 }),
    );
    const rejected = await cli([
      'eval',
      'execute',
      '--evaluation',
      evaluation,
      '--resume',
      conflictPath,
    ]);
    expect({ code: rejected.code, stderr: rejected.stderr }).toStrictEqual({ code: 1, stderr: '' });
    const { output, correlation } = failureOf(rejected.stdout);
    expect(output).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'EXECUTION_REJECTED',
        message: 'Request ID already belongs to different inputs.',
        retryable: false,
        hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
        details: {
          request_id: request.request_id,
          receipt_path: conflictPath,
          outcome_uncertain: false,
          status: 409,
          api_error: {
            code: 'EXECUTION_REQUEST_CONFLICT',
            message: 'Request ID already belongs to different inputs.',
            hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
            status: 409,
            request_id: correlation,
          },
        },
      },
    });
    expect(
      (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
    ).toStrictEqual(rows);
  });

  test.each([
    ['expected_revision', 2, reference.sha256],
    ['input_sha256', 1, 'b'.repeat(64)],
  ] as const)('rejects a stale %s before creating work', async (field, revision, input) => {
    const { admin } = server;
    const request = {
      evaluation_id: evaluation,
      request_id: id(field === 'expected_revision' ? 5 : 6),
      expected_revision: revision,
      input_sha256: input,
    };
    const path = await writeReceipt(`${field}.json`, receiptFor(request));
    const before = (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows;
    const result = await cli(['eval', 'execute', '--evaluation', evaluation, '--resume', path]);
    expect({ code: result.code, stderr: result.stderr }).toStrictEqual({ code: 1, stderr: '' });
    const { output: failed, correlation } = failureOf(result.stdout);
    expect(failed).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'EXECUTION_REJECTED',
        message: 'Seal the current evaluation inputs before submission.',
        retryable: false,
        hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
        details: {
          request_id: request.request_id,
          receipt_path: path,
          outcome_uncertain: false,
          status: 409,
          api_error: {
            code: 'EVALUATION_INPUTS_STALE',
            message: 'Seal the current evaluation inputs before submission.',
            hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
            status: 409,
            request_id: correlation,
          },
        },
      },
    });
    expect(
      (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
    ).toStrictEqual(before);
  });

  test("another organization's key cannot see the evaluation", async () => {
    const { admin } = server;
    const before = (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows;
    const result = await cli(['eval', 'execute', '--evaluation', evaluation], otherKey);
    expect({ code: result.code, stderr: result.stderr }).toStrictEqual({ code: 1, stderr: '' });
    const { output: failed, correlation } = failureOf(result.stdout);
    expect(failed).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'Evaluation not found.',
        retryable: false,
        hint: 'Check the resource ID within the selected organization.',
        details: { status: 404, request_id: correlation },
      },
    });
    expect(
      (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
    ).toStrictEqual(before);
  });
};
