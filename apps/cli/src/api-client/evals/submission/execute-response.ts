import { toJsonValue } from '@malm/contracts';
import { executionSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { requestApiJson, readApiJson, apiClientError } from '../../client.ts';
import { writeLocalJson } from '../../files/local.ts';
import type { Submission } from './execute-request.ts';

export type Execution = z.infer<typeof executionSchema>;

const EXECUTION_MAX_BYTES = 2 * 1024 ** 2;

const readExecution = ({ account, binding, receipt }: Submission) =>
  receipt.execution_id
    ? readApiJson(
        account.origin,
        account.key,
        `/v1/orgs/${binding.organization_id}/executions/${receipt.execution_id}`,
        executionSchema,
        EXECUTION_MAX_BYTES,
      )
    : requestApiJson(
        account.origin,
        account.key,
        `/v1/orgs/${binding.organization_id}/executions`,
        executionSchema,
        {
          method: 'POST',
          json: toJsonValue(receipt.request),
          statuses: [200, 202],
          maxBytes: EXECUTION_MAX_BYTES,
        },
      );

const matchesSubmission = (execution: Execution, { binding, id, receipt }: Submission): boolean =>
  execution.org_id === binding.organization_id &&
  execution.evaluation_id === id &&
  execution.work_request.request_id === receipt.request.request_id &&
  execution.work_request.request_hash === receipt.request_sha256 &&
  execution.input_manifest.sha256 === receipt.request.input_sha256 &&
  execution.input_manifest.revision === receipt.request.expected_revision &&
  (!receipt.execution_id || execution.id === receipt.execution_id);

export const acceptExecution = async (submission: Submission): Promise<Execution> => {
  const execution = await readExecution(submission);
  if (!matchesSubmission(execution, submission)) {
    throw apiClientError(
      'EXECUTION_SCOPE_INVALID',
      'The execution response differs from the saved submission.',
    );
  }
  await writeLocalJson(
    submission.receiptPath,
    toJsonValue({ ...submission.receipt, execution_id: execution.id }),
  );
  return execution;
};
