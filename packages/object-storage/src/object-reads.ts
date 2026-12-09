import { Readable } from 'node:stream';
import type { z } from 'zod';
import { ObjectStoreError, normalizeObjectError, checkedObjectStream } from './object-stream.ts';
import { verifiedObjectSchema } from './objects.schema.ts';
import { drain, getObject, scope, type ObjectContext } from './object-context.ts';

type ReadOptions = { signal?: AbortSignal | undefined; retryOnReset?: boolean | undefined };

const readVerifiedUnobserved = async (
  context: ObjectContext,
  input: z.infer<typeof verifiedObjectSchema>,
  options: ReadOptions,
) => {
  const ref = verifiedObjectSchema.parse(input);
  const signal = scope(context, options.signal);
  const response = await getObject(context, ref, { signal, retryOnReset: options.retryOnReset });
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

export const readVerified = (
  context: ObjectContext,
  input: z.infer<typeof verifiedObjectSchema>,
  options: ReadOptions = {},
) =>
  context.observations
    ? context.observations.stream('storage.read', () =>
        readVerifiedUnobserved(context, input, options),
      )
    : readVerifiedUnobserved(context, input, options);

export const verify = async (
  context: ObjectContext,
  input: z.infer<typeof verifiedObjectSchema>,
  options: ReadOptions = {},
) => {
  const ref = verifiedObjectSchema.parse(input);
  const body = await readVerified(context, ref, options);
  await drain(body);
  return ref;
};
