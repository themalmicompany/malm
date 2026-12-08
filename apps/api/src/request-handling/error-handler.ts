import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { ApiError, apiErrorResponse } from '@malm/contracts';
import { ObjectStoreError } from '@malm/object-storage';
import { httpStatusSchema } from './request.schema.ts';
import { actorFields, type RequestContext } from './request-context.ts';

const conflictCodes = new Set(['object_size_mismatch', 'object_hash_mismatch', 'object_conflict']);
const nativeCodes = new Map([
  [400, 'INVALID_REQUEST'],
  [413, 'PAYLOAD_TOO_LARGE'],
  [429, 'RATE_LIMITED'],
  [415, 'UNSUPPORTED_MEDIA_TYPE'],
]);

const errorStatus = (error: unknown) => {
  if (error instanceof ObjectStoreError && conflictCodes.has(error.code)) {
    return 409;
  }
  if (error instanceof ApiError) {
    return error.status;
  }
  if (error instanceof ZodError) {
    return 400;
  }
  const parsed = httpStatusSchema.safeParse(error);
  const nativeStatus = parsed.success ? parsed.data.statusCode : 0;
  return [400, 413, 415, 429].includes(nativeStatus) ? nativeStatus : 503;
};

const errorCode = (error: unknown, status: number) => {
  if (error instanceof ObjectStoreError) {
    return error.code.toUpperCase();
  }
  if (error instanceof ApiError) {
    return error.code;
  }
  return nativeCodes.get(status) ?? 'SERVICE_UNAVAILABLE';
};

export const apiErrorHandler =
  ({ principals }: Pick<RequestContext, 'principals'>) =>
  (error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const status = errorStatus(error);
    const code = errorCode(error, status);
    if (status === 429) {
      reply.header('Retry-After', '1');
    }
    const principal = principals.get(request);
    request.log.info({
      event: 'request_rejected',
      code,
      request_id: request.id,
      status,
      ...actorFields(principal),
      org_id: principal ? principal.org_id : undefined,
      ...(code === 'ORG_IDENTITY_UNAVAILABLE' && error instanceof ApiError && error.cause
        ? { identity_cause: error.cause }
        : {}),
    });
    reply
      .code(status)
      .send(
        apiErrorResponse(
          error instanceof Error ? error : new Error(),
          status,
          code,
          request.id,
          ['GET', 'HEAD'].includes(request.method),
        ),
      );
  };
