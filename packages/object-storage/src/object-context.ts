import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { z } from 'zod';
import type { OperationTelemetry } from '@malm/contracts';
import { ObjectStoreError, normalizeObjectError } from './object-stream.ts';
import {
  connectionResetSchema,
  objectReferenceSchema,
  objectStoreConfigSchema,
} from './objects.schema.ts';

/** One store's S3 client, operation deadline and telemetry, shared by every operation. */
export type ObjectContext = {
  client: S3Client;
  operationTimeoutMs?: number | undefined;
  observations?: OperationTelemetry | undefined;
};

export const createObjectContext = (
  input: z.input<typeof objectStoreConfigSchema>,
  observations?: OperationTelemetry,
): ObjectContext => {
  const config = objectStoreConfigSchema.parse(input);
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  return { client, operationTimeoutMs: config.operationTimeoutMs, observations };
};

export const scope = (context: ObjectContext, signal?: AbortSignal): AbortSignal => {
  if (context.operationTimeoutMs === undefined) {
    return signal ?? new AbortController().signal;
  }
  const deadline = AbortSignal.timeout(context.operationTimeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
};

// `finished` also rejects on a premature close, as the old for-await loop did.
export const drain = (stream: Readable): Promise<void> => finished(stream.resume());

export const getObject = async (
  context: ObjectContext,
  reference: z.infer<typeof objectReferenceSchema>,
  options: { signal: AbortSignal; retryOnReset?: boolean | undefined },
) => {
  const { signal, retryOnReset = false } = options;
  const ref = objectReferenceSchema.parse(reference);
  const request = () =>
    context.client.send(new GetObjectCommand({ Bucket: ref.bucket, Key: ref.key }), {
      abortSignal: signal,
    });
  try {
    const response = await request().catch((error: unknown) => {
      if (retryOnReset && !signal.aborted && connectionResetSchema.safeParse(error).success) {
        return request();
      }
      throw error;
    });
    if (!(response.Body instanceof Readable)) {
      throw new ObjectStoreError('object_store_unavailable');
    }
    return { body: addAbortSignal(signal, response.Body), bytes: response.ContentLength };
  } catch (error) {
    throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
  }
};
