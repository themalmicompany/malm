import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { z } from 'zod';
import { parseJson } from '@malm/contracts';
import { ObjectStoreError, normalizeObjectError } from './object-stream.ts';
import {
  jsonValueSchema,
  metadataLimitSchema,
  objectChunkSchema,
  objectReferenceSchema,
} from './objects.schema.ts';
import { getObject, scope, type ObjectContext } from './object-context.ts';
import { put } from './object-writes.ts';

type Reference = z.infer<typeof objectReferenceSchema>;
/** JSON objects are capped at 256 KiB unless the caller sets a limit up to 2 MiB. */
export type JsonOptions = { maxBytes?: number | undefined; signal?: AbortSignal | undefined };

const metadataLimit = (options: JsonOptions) =>
  metadataLimitSchema.parse(options.maxBytes ?? 262144);

export const putJson = async (
  context: ObjectContext,
  target: { reference: Reference; value: z.infer<typeof jsonValueSchema> },
  options: JsonOptions = {},
) => {
  const ref = objectReferenceSchema.parse(target.reference);
  const limit = metadataLimit(options);
  const body = Buffer.from(JSON.stringify(jsonValueSchema.parse(target.value)));
  if (body.byteLength > limit) {
    throw new ObjectStoreError('object_metadata_too_large');
  }
  return put(
    context,
    { ...ref, bytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex') },
    { source: Readable.from([body]), signal: options.signal },
  );
};

const readLimited = async (
  response: { body: Readable; bytes?: number | undefined },
  limit: number,
) => {
  if (response.bytes === undefined || response.bytes > limit) {
    throw new ObjectStoreError('object_metadata_too_large');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const value of response.body) {
    const chunk = objectChunkSchema.parse(value);
    bytes += chunk.byteLength;
    if (bytes > limit) {
      throw new ObjectStoreError('object_metadata_too_large');
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

const readJsonUnobserved = async <T extends z.ZodType>(
  context: ObjectContext,
  source: { reference: Reference; schema: T },
  options: JsonOptions,
): Promise<z.infer<T>> => {
  const signal = scope(context, options.signal);
  const limit = metadataLimit(options);
  const response = await getObject(context, source.reference, { signal });
  try {
    const body = await readLimited(response, limit);
    try {
      return source.schema.parse(parseJson(body.toString('utf8')));
    } catch {
      throw new ObjectStoreError('object_metadata_corrupt');
    }
  } catch (error) {
    throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
  } finally {
    response.body.destroy();
  }
};

export const readJson = <T extends z.ZodType>(
  context: ObjectContext,
  source: { reference: Reference; schema: T },
  options: JsonOptions = {},
) =>
  context.observations
    ? context.observations.run('storage.json', () => readJsonUnobserved(context, source, options))
    : readJsonUnobserved(context, source, options);
