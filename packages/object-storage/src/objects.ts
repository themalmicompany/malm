import { createHash } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import type { z } from 'zod';
import type { OperationTelemetry } from '@malm/contracts';
export { ObjectStoreError } from './object-stream.ts';
import { ObjectStoreError, normalizeObjectError, checkedObjectStream } from './object-stream.ts';
import {
  connectionResetSchema,
  jsonValueSchema,
  metadataLimitSchema,
  objectChunkSchema,
  objectReferenceSchema,
  objectStoreConfigSchema,
  stagedObjectKeySchema,
  verifiedObjectSchema,
} from './objects.schema.ts';

type Reference = z.infer<typeof objectReferenceSchema>;
type Verified = z.infer<typeof verifiedObjectSchema>;
/** Backend storage capabilities; SDK clients and provider credentials are never part of this contract. */
export type ObjectStore = {
  writeStaging(input: Verified, source: Readable, signal?: AbortSignal): Promise<Verified>;
  verify(input: Verified, signal?: AbortSignal): Promise<Verified>;
  seal(input: Verified, stagingKey: string, signal?: AbortSignal): Promise<Verified>;
  deleteStaging(reference: Reference, signal?: AbortSignal): Promise<void>;
  putJson(
    reference: Reference,
    value: z.infer<ReturnType<typeof z.json>>,
    maxBytes?: number,
    signal?: AbortSignal,
  ): Promise<Verified>;
  readJson<T extends z.ZodType>(
    reference: Reference,
    schema: T,
    maxBytes?: number,
    signal?: AbortSignal,
  ): Promise<z.infer<T>>;
  readVerified(input: Verified, signal?: AbortSignal): Promise<Readable>;
  close(): void;
};

// `finished` also rejects on a premature close, as the old for-await loop did.
const drain = (stream: Readable): Promise<void> => finished(stream.resume());

export const createObjectStore = (
  input: z.input<typeof objectStoreConfigSchema>,
  observations?: OperationTelemetry,
) => {
  const config = objectStoreConfigSchema.parse(input);
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  const scope = (signal?: AbortSignal) => {
    if (config.operationTimeoutMs === undefined) {
      return signal ?? new AbortController().signal;
    }
    const deadline = AbortSignal.timeout(config.operationTimeoutMs);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  };

  const get = async (
    reference: z.infer<typeof objectReferenceSchema>,
    signal: AbortSignal,
    retryOnReset = false,
  ) => {
    const ref = objectReferenceSchema.parse(reference);
    const request = () =>
      client.send(new GetObjectCommand({ Bucket: ref.bucket, Key: ref.key }), {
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

  const readVerifiedUnobserved = async (
    input: z.infer<typeof verifiedObjectSchema>,
    caller?: AbortSignal,
    retryOnReset = false,
  ) => {
    const ref = verifiedObjectSchema.parse(input);
    const signal = scope(caller);
    const response = await get(ref, signal, retryOnReset);
    if (response.bytes !== ref.bytes) {
      response.body.destroy();
      throw new ObjectStoreError('object_size_mismatch');
    }
    const body = Readable.from(checkedObjectStream(response.body, ref, signal));
    const abort = () => {
      body.destroy(normalizeObjectError(new Error(), signal));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
    }
    body.on('error', () => {});
    body.on('close', () => {
      signal.removeEventListener('abort', abort);
      response.body.destroy();
    });
    return body;
  };
  const readVerified = (...args: Parameters<typeof readVerifiedUnobserved>) =>
    observations
      ? observations.stream('storage.read', () => readVerifiedUnobserved(...args))
      : readVerifiedUnobserved(...args);

  const verify = async (
    input: z.infer<typeof verifiedObjectSchema>,
    caller?: AbortSignal,
    retryOnReset = false,
  ) => {
    const ref = verifiedObjectSchema.parse(input);
    const body = await readVerified(ref, caller, retryOnReset);
    await drain(body);
    return ref;
  };

  const putUnobserved = async (
    input: z.infer<typeof verifiedObjectSchema>,
    source: Readable,
    caller?: AbortSignal,
  ) => {
    const signal = scope(caller);
    addAbortSignal(signal, source);
    const ref = verifiedObjectSchema.parse(input);
    if (ref.bytes === 0) {
      await drain(Readable.from(checkedObjectStream(source, ref, signal)));
    }
    const controller = new AbortController();
    const body =
      ref.bytes === 0 ? Buffer.alloc(0) : Readable.from(checkedObjectStream(source, ref, signal));
    let streamError: Error | undefined;
    if (body instanceof Readable) {
      body.on('error', (error: Error) => {
        streamError = error;
        controller.abort();
      });
    }
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: ref.bucket,
          Key: ref.key,
          Body: body,
          ContentLength: ref.bytes,
          IfNoneMatch: '*',
          ContentType: 'application/octet-stream',
        }),
        { abortSignal: AbortSignal.any([signal, controller.signal]) },
      );
      await verify(ref, signal);
      return ref;
    } catch (error) {
      if (streamError) {
        throw normalizeObjectError(streamError, signal);
      }
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412) {
        try {
          return await verify(ref, signal, true);
        } catch (verificationError) {
          if (
            verificationError instanceof ObjectStoreError &&
            !verificationError.code.startsWith('object_store_')
          ) {
            throw new ObjectStoreError('object_conflict');
          }
          throw verificationError;
        }
      }
      throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
    } finally {
      if (body instanceof Readable) {
        body.destroy();
      }
      source.destroy();
    }
  };
  const put = (...args: Parameters<typeof putUnobserved>) =>
    observations
      ? observations.run('storage.put', () => putUnobserved(...args))
      : putUnobserved(...args);

  const writeStaging = async (
    input: z.infer<typeof verifiedObjectSchema>,
    source: Readable,
    signal?: AbortSignal,
  ) => {
    const ref = verifiedObjectSchema.parse(input);
    if (!ref.key.split('/').includes('staging')) {
      source.destroy();
      throw new ObjectStoreError('object_conflict');
    }
    return put(ref, source, signal);
  };

  const seal = async (
    input: z.infer<typeof verifiedObjectSchema>,
    stagingKey: string,
    caller?: AbortSignal,
  ) => {
    const signal = scope(caller);
    const ref = verifiedObjectSchema.parse(input);
    if (!stagingKey.split('/').includes('staging') || ref.key.split('/').includes('staging')) {
      throw new ObjectStoreError('object_conflict');
    }
    const body = await readVerified({ ...ref, key: stagingKey }, signal);
    return put(ref, body, signal);
  };

  const putJson = async (
    reference: z.infer<typeof objectReferenceSchema>,
    value: z.infer<typeof jsonValueSchema>,
    maxBytes = 262144,
    signal?: AbortSignal,
  ) => {
    const ref = objectReferenceSchema.parse(reference);
    const limit = metadataLimitSchema.parse(maxBytes);
    const body = Buffer.from(JSON.stringify(jsonValueSchema.parse(value)));
    if (body.byteLength > limit) {
      throw new ObjectStoreError('object_metadata_too_large');
    }
    return put(
      { ...ref, bytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex') },
      Readable.from([body]),
      signal,
    );
  };

  const readJson = async <T extends z.ZodType>(
    reference: z.infer<typeof objectReferenceSchema>,
    schema: T,
    maxBytes = 262144,
    caller?: AbortSignal,
  ): Promise<z.infer<T>> => {
    const signal = scope(caller);
    const limit = metadataLimitSchema.parse(maxBytes);
    const response = await get(reference, signal);
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      if (response.bytes === undefined || response.bytes > limit) {
        throw new ObjectStoreError('object_metadata_too_large');
      }
      for await (const value of response.body) {
        const chunk = objectChunkSchema.parse(value);
        bytes += chunk.byteLength;
        if (bytes > limit) {
          throw new ObjectStoreError('object_metadata_too_large');
        }
        chunks.push(Buffer.from(chunk));
      }
      try {
        return schema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        throw new ObjectStoreError('object_metadata_corrupt');
      }
    } catch (error) {
      throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
    } finally {
      response.body.destroy();
    }
  };

  return {
    async listPrefix(
      input: { bucket: string; prefix: string },
      caller?: AbortSignal,
    ): Promise<{ key: string; modified: number }[]> {
      if (input.prefix !== 'staged/' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(input.bucket)) {
        throw new ObjectStoreError('object_conflict');
      }
      const signal = scope(caller);
      const objects: { key: string; modified: number }[] = [];
      try {
        let token: string | undefined;
        do {
          const page = await client.send(
            new ListObjectsV2Command({
              Bucket: input.bucket,
              Prefix: input.prefix,
              ContinuationToken: token,
            }),
            { abortSignal: signal },
          );
          for (const item of page.Contents ?? []) {
            if (item.Key && stagedObjectKeySchema.safeParse(item.Key).success) {
              objects.push({ key: item.Key, modified: item.LastModified?.getTime() ?? 0 });
            }
          }
          token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token);
      } catch (error) {
        throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
      }
      return objects;
    },
    async deleteObjects(
      input: { bucket: string; keys: readonly string[] },
      caller?: AbortSignal,
    ): Promise<void> {
      const keys = input.keys.slice(0, 1000);
      if (
        keys.length !== input.keys.length ||
        keys.some((key) => !stagedObjectKeySchema.safeParse(key).success)
      ) {
        throw new ObjectStoreError('object_conflict');
      }
      if (keys.length === 0) {
        return;
      }
      const signal = scope(caller);
      try {
        await client.send(
          new DeleteObjectsCommand({
            Bucket: input.bucket,
            Delete: { Objects: keys.map((key) => ({ Key: key })), Quiet: true },
          }),
          { abortSignal: signal },
        );
      } catch (error) {
        throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
      }
    },
    async deleteStaging(input: z.input<typeof objectReferenceSchema>, caller?: AbortSignal) {
      const { bucket, key } = objectReferenceSchema.parse(input);
      if (
        !/^orgs\/[A-Za-z0-9_-]+\/evaluations\/[A-Za-z0-9_-]+\/executions\/[A-Za-z0-9_-]+\/staging\/trials\/[A-Za-z0-9_-]+\/\d+\/[a-f0-9]{64}\/\d+\/[A-Za-z0-9_-]+$/u.test(
          key,
        )
      ) {
        throw new ObjectStoreError('object_metadata_corrupt');
      }
      const signal = scope(caller);
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: signal,
        });
      } catch (error) {
        throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
      }
    },
    writeStaging,
    verify: (input: z.infer<typeof verifiedObjectSchema>, caller?: AbortSignal) =>
      verify(input, caller),
    seal,
    putJson,
    // TypeScript 7 does not infer T through Parameters<typeof readJson<T>>, so the tuple is spelled out.
    readJson: <T extends z.ZodType>(
      ...args: [
        reference: z.infer<typeof objectReferenceSchema>,
        schema: T,
        maxBytes?: number,
        caller?: AbortSignal,
      ]
    ) =>
      observations ? observations.run('storage.json', () => readJson(...args)) : readJson(...args),
    readVerified: (input: z.infer<typeof verifiedObjectSchema>, caller?: AbortSignal) =>
      readVerified(input, caller),
    close: () => {
      client.destroy();
    },
  };
};
