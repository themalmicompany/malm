import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { addAbortSignal } from 'node:stream';
import { S3ServiceException } from '@aws-sdk/client-s3';
import type { z } from 'zod';
import type { verifiedObjectSchema } from './objects.schema.ts';
import { objectChunkSchema } from './objects.schema.ts';

export { ObjectStoreError } from '@malm/contracts';
import { ObjectStoreError } from '@malm/contracts';
export const normalizeObjectError = (error: Error, signal?: AbortSignal) => {
  if (signal?.aborted) {
    return new ObjectStoreError(
      signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
        ? 'object_store_timeout'
        : 'object_store_cancelled',
    );
  }
  if (error instanceof ObjectStoreError) {
    return error;
  }
  if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
    return new ObjectStoreError('object_not_found');
  }
  return new ObjectStoreError('object_store_unavailable');
};
// Hold the final block until validation so a bad stream cannot complete a PUT.
export const checkedObjectStream = async function* (
  source: Readable,
  expected: z.infer<typeof verifiedObjectSchema>,
  signal?: AbortSignal,
) {
  if (signal) {
    addAbortSignal(signal, source);
  }
  try {
    let bytes = 0;
    const hash = createHash('sha256');
    let tail = Buffer.alloc(0);
    for await (const value of source) {
      const chunk = objectChunkSchema.parse(value);
      bytes += chunk.byteLength;
      if (bytes > expected.bytes) {
        throw new ObjectStoreError('object_size_mismatch');
      }
      hash.update(chunk);
      for (let offset = 0; offset < chunk.byteLength; offset += 65536) {
        if (tail.byteLength) {
          yield tail;
        }
        tail = Buffer.from(chunk.subarray(offset, offset + 65536));
      }
    }
    if (bytes !== expected.bytes) {
      throw new ObjectStoreError('object_size_mismatch');
    }
    if (hash.digest('hex') !== expected.sha256) {
      throw new ObjectStoreError('object_hash_mismatch');
    }
    if (tail.byteLength) {
      yield tail;
    }
  } catch (error) {
    throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
  } finally {
    source.destroy();
  }
};
