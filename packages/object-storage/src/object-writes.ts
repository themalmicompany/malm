import { addAbortSignal, Readable } from 'node:stream';
import { PutObjectCommand, S3ServiceException } from '@aws-sdk/client-s3';
import type { z } from 'zod';
import { ObjectStoreError, normalizeObjectError, checkedObjectStream } from './object-stream.ts';
import { verifiedObjectSchema } from './objects.schema.ts';
import { drain, scope, type ObjectContext } from './object-context.ts';
import { readVerified, verify } from './object-reads.ts';

type Verified = z.infer<typeof verifiedObjectSchema>;

/** The checked upload body; a stream failure is recorded and aborts the PUT. */
const uploadBody = (source: Readable, ref: Verified, signal: AbortSignal) => {
  const controller = new AbortController();
  const failure: { error?: Error } = {};
  const body =
    ref.bytes === 0 ? Buffer.alloc(0) : Readable.from(checkedObjectStream(source, ref, signal));
  if (body instanceof Readable) {
    body.on('error', (error: Error) => {
      failure.error = error;
      controller.abort();
    });
  }
  return { body, aborted: controller.signal, failure };
};

/** A conditional PUT lost to an existing object succeeds only when that object matches. */
const verifyExisting = async (context: ObjectContext, ref: Verified, signal: AbortSignal) => {
  try {
    return await verify(context, ref, { signal, retryOnReset: true });
  } catch (verificationError) {
    if (
      verificationError instanceof ObjectStoreError &&
      !verificationError.code.startsWith('object_store_')
    ) {
      throw new ObjectStoreError('object_conflict');
    }
    throw verificationError;
  }
};

const putUnobserved = async (
  context: ObjectContext,
  input: Verified,
  options: { source: Readable; signal?: AbortSignal | undefined },
) => {
  const { source } = options;
  const signal = scope(context, options.signal);
  addAbortSignal(signal, source);
  const ref = verifiedObjectSchema.parse(input);
  if (ref.bytes === 0) {
    await drain(Readable.from(checkedObjectStream(source, ref, signal)));
  }
  const upload = uploadBody(source, ref, signal);
  try {
    await context.client.send(
      new PutObjectCommand({
        Bucket: ref.bucket,
        Key: ref.key,
        Body: upload.body,
        ContentLength: ref.bytes,
        IfNoneMatch: '*',
        ContentType: 'application/octet-stream',
      }),
      { abortSignal: AbortSignal.any([signal, upload.aborted]) },
    );
    await verify(context, ref, { signal });
    return ref;
  } catch (error) {
    if (upload.failure.error) {
      throw normalizeObjectError(upload.failure.error, signal);
    }
    if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412) {
      return await verifyExisting(context, ref, signal);
    }
    throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
  } finally {
    if (upload.body instanceof Readable) {
      upload.body.destroy();
    }
    source.destroy();
  }
};

export const put = (
  context: ObjectContext,
  input: Verified,
  options: { source: Readable; signal?: AbortSignal | undefined },
) =>
  context.observations
    ? context.observations.run('storage.put', () => putUnobserved(context, input, options))
    : putUnobserved(context, input, options);

export const writeStaging = async (
  context: ObjectContext,
  input: Verified,
  options: { source: Readable; signal?: AbortSignal | undefined },
) => {
  const ref = verifiedObjectSchema.parse(input);
  if (!ref.key.split('/').includes('staging')) {
    options.source.destroy();
    throw new ObjectStoreError('object_conflict');
  }
  return put(context, ref, options);
};

export const seal = async (
  context: ObjectContext,
  input: Verified,
  options: { stagingKey: string; signal?: AbortSignal | undefined },
) => {
  const { stagingKey } = options;
  const signal = scope(context, options.signal);
  const ref = verifiedObjectSchema.parse(input);
  if (!stagingKey.split('/').includes('staging') || ref.key.split('/').includes('staging')) {
    throw new ObjectStoreError('object_conflict');
  }
  const body = await readVerified(context, { ...ref, key: stagingKey }, { signal });
  return put(context, ref, { source: body, signal });
};
