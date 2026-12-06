import { Readable } from 'node:stream';
import { toJsonValue } from '@malm/contracts';
import {
  inputPlanRequestSchema,
  inputReferenceSchema,
  inputUploadPlanSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { loadAccount } from '../../account.ts';
import { ApiHttpError, apiClientError, readApiJson, requestApiJson } from '../../client.ts';
import type { openInputs } from './files.ts';
import type { setupOperationSchema } from './setup.schema.ts';
import { uploadFileReplySchema } from './setup.schema.ts';
import { evaluationPath, jsonHash } from './definition.ts';

export const uploadInputs = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  operation: z.infer<typeof setupOperationSchema>,
  files: Awaited<ReturnType<typeof openInputs>>,
  savePlan: (id: string) => Promise<void>,
  progress?: (stage: string, input?: { path: string; index: number }) => void,
) => {
  if (!operation.evaluation_id || !operation.expected_revision) {
    throw new Error('Definition must be saved before inputs.');
  }
  const org = account.identity.organization.id;
  const root = evaluationPath(org, operation.evaluation_id);
  const readPlan = async (id: string) => {
    try {
      return await readApiJson(
        account.origin,
        account.key,
        `/v1/orgs/${org}/uploads/${id}`,
        inputUploadPlanSchema,
      );
    } catch (error) {
      if (error instanceof ApiHttpError && error.status === 404) {
        return null;
      }
      throw error;
    }
  };
  progress?.('read_upload_plan');
  let plan: z.infer<typeof inputUploadPlanSchema> | null = operation.upload_id
    ? await readPlan(operation.upload_id)
    : null;
  const request = inputPlanRequestSchema.parse({
    expected_revision: operation.expected_revision,
    files: operation.files,
  });
  if (
    operation.upload_id &&
    (plan?.id !== operation.upload_id || jsonHash(plan.files) !== jsonHash(request.files))
  ) {
    throw apiClientError(
      'UPLOAD_CONFLICT',
      'The saved upload plan is missing or changed. Preserve the receipt and resolve it before setup.',
    );
  }
  if (plan?.state === 'sealed' && jsonHash(plan.files) !== jsonHash(request.files)) {
    plan = null;
  }
  if (
    plan &&
    (plan.revision !== request.expected_revision ||
      jsonHash(plan.files) !== jsonHash(request.files))
  ) {
    throw apiClientError(
      'UPLOAD_CONFLICT',
      'Another upload plan has different inputs. Finish or resolve it before setup.',
    );
  }
  progress?.('create_upload_plan');
  if (!plan) {
    try {
      plan = await requestApiJson(
        account.origin,
        account.key,
        `${root}/uploads`,
        inputUploadPlanSchema,
        { method: 'POST', json: toJsonValue(request), statuses: [201] },
      );
    } catch (error) {
      const activeUpload =
        error instanceof ApiHttpError &&
        error.code === 'EVALUATION_UPLOAD_ACTIVE' &&
        typeof error.details?.['upload_id'] === 'string'
          ? await readPlan(error.details['upload_id'])
          : null;
      if (!activeUpload) {
        throw error;
      }
      plan = activeUpload;
    }
  }
  if (
    plan.revision !== request.expected_revision ||
    jsonHash(plan.files) !== jsonHash(request.files)
  ) {
    throw apiClientError(
      'UPLOAD_CONFLICT',
      'The upload response differs from the declared inventory.',
    );
  }
  await savePlan(plan.id);
  if (plan.state === 'open') {
    for (const [index, item] of files.entries()) {
      if (plan.completed.includes(index)) {
        continue;
      }
      const stream =
        item.descriptor.bytes === 0
          ? Readable.from([])
          : item.file.createReadStream({
              autoClose: false,
              start: 0,
              end: item.descriptor.bytes - 1,
            });
      progress?.('upload_input', { path: item.descriptor.path, index });
      const uploaded = await requestApiJson(
        account.origin,
        account.key,
        `/v1/orgs/${org}/uploads/${plan.id}/files/${String(index)}`,
        uploadFileReplySchema,
        { method: 'PUT', stream, bytes: item.descriptor.bytes },
      );
      if (uploaded.uploaded !== index || uploaded.sha256 !== item.descriptor.sha256) {
        throw apiClientError('UPLOAD_INVALID', 'The upload acknowledgement differs from its file.');
      }
    }
  }
  progress?.('seal_inputs');
  const reference = await requestApiJson(
    account.origin,
    account.key,
    `/v1/orgs/${org}/uploads/${plan.id}/complete`,
    inputReferenceSchema,
    { method: 'POST' },
  );
  if (reference.revision !== operation.expected_revision) {
    throw apiClientError('UPLOAD_CONFLICT', 'The sealed inputs belong to another revision.');
  }
  return reference;
};
