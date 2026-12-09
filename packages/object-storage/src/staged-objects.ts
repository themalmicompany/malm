import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import type { ListObjectsV2CommandOutput } from '@aws-sdk/client-s3';
import type { z } from 'zod';
import { ObjectStoreError, normalizeObjectError } from './object-stream.ts';
import { objectReferenceSchema, stagedObjectKeySchema } from './objects.schema.ts';
import { scope, type ObjectContext } from './object-context.ts';

const stagedKeys = (page: ListObjectsV2CommandOutput) =>
  (page.Contents ?? []).flatMap((item) =>
    item.Key && stagedObjectKeySchema.safeParse(item.Key).success
      ? [{ key: item.Key, modified: item.LastModified?.getTime() ?? 0 }]
      : [],
  );

export const listPrefix = async (
  context: ObjectContext,
  input: { bucket: string; prefix: string },
  caller?: AbortSignal,
): Promise<{ key: string; modified: number }[]> => {
  if (input.prefix !== 'staged/' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(input.bucket)) {
    throw new ObjectStoreError('object_conflict');
  }
  const signal = scope(context, caller);
  const objects: { key: string; modified: number }[] = [];
  try {
    let token: string | undefined;
    do {
      const page = await context.client.send(
        new ListObjectsV2Command({
          Bucket: input.bucket,
          Prefix: input.prefix,
          ContinuationToken: token,
        }),
        { abortSignal: signal },
      );
      objects.push(...stagedKeys(page));
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  } catch (error) {
    throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
  }
  return objects;
};

export const deleteObjects = async (
  context: ObjectContext,
  input: { bucket: string; keys: readonly string[] },
  caller?: AbortSignal,
): Promise<void> => {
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
  const signal = scope(context, caller);
  try {
    await context.client.send(
      new DeleteObjectsCommand({
        Bucket: input.bucket,
        Delete: { Objects: keys.map((key) => ({ Key: key })), Quiet: true },
      }),
      { abortSignal: signal },
    );
  } catch (error) {
    throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
  }
};

export const deleteStaging = async (
  context: ObjectContext,
  input: z.input<typeof objectReferenceSchema>,
  caller?: AbortSignal,
) => {
  const { bucket, key } = objectReferenceSchema.parse(input);
  if (
    !/^orgs\/[A-Za-z0-9_-]+\/evaluations\/[A-Za-z0-9_-]+\/executions\/[A-Za-z0-9_-]+\/staging\/trials\/[A-Za-z0-9_-]+\/\d+\/[a-f0-9]{64}\/\d+\/[A-Za-z0-9_-]+$/u.test(
      key,
    )
  ) {
    throw new ObjectStoreError('object_metadata_corrupt');
  }
  const signal = scope(context, caller);
  try {
    await context.client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: signal,
    });
  } catch (error) {
    throw normalizeObjectError(error instanceof Error ? error : new Error(), signal);
  }
};
