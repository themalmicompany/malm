import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ReviewExecutionInput } from '../review-runtime.schema.ts';
import { canonicalJson, toJsonValue, parseJson } from '@malm/contracts';
import type { z } from 'zod';
import { atomicFile, durableDirectory } from '../../../storage/io/atomic-file.ts';
import { engineJson } from '../../../preparation/docker/containers/engine.ts';
import { OwnedContainerError } from '../../../preparation/docker/containers/containers.schema.ts';
import {
  reviewerNameSchema,
  reviewerLaunchIntentSchema,
  reviewerCreatedSchema,
  reviewerStartSchema,
  reviewerStartedSchema,
  reviewerSettledSchema,
  reviewerExistsSchema,
} from './lifecycle.schema.ts';
import { errorCode } from '@malm/os-compat';

const held = () =>
  new Error('Reviewer Docker operation has no durable settlement; preserve ownership and scratch.');
export const forwardedReviewerLifecycle = (
  input: ReviewExecutionInput,
  name: string,
  enabled: boolean,
) =>
  reviewerLifecycle(
    tmpdir(),
    enabled
      ? {
          schema_version: 1,
          execution_id: input.runId ?? '',
          name,
          image_id: input.runtime.image_id,
        }
      : null,
  );
const hash = (value: Parameters<typeof toJsonValue>[0]) => canonicalJson(toJsonValue(value)).hash;
const privateDirectory = async (path: string) => {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077 ||
    (await realpath(path)) !== path
  ) {
    throw held();
  }
};
const read = async <T extends z.ZodType>(directory: string, name: string, schema: T) => {
  await privateDirectory(directory);
  let file;
  try {
    file = await open(
      join(directory, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      info.size > 65536
    ) {
      throw held();
    }
    return schema.parse(parseJson(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
};
const write = async <T extends z.ZodType<object>>(
  directory: string,
  name: string,
  schema: T,
  value: z.input<T>,
) => {
  const parsed = schema.parse(value);
  await atomicFile(join(directory, name), canonicalJson(toJsonValue(parsed)).bytes);
  return parsed;
};
const records = async (directory: string) => {
  const intent = await read(directory, 'intent.json', reviewerLaunchIntentSchema);
  if (!intent) {
    throw held();
  }
  const created = await read(directory, 'created.json', reviewerCreatedSchema);
  const start = await read(directory, 'start.json', reviewerStartSchema);
  const started = await read(directory, 'started.json', reviewerStartedSchema);
  const settled = await read(directory, 'settled.json', reviewerSettledSchema);
  if (
    (created && created.intent_sha256 !== hash(intent)) ||
    (start &&
      (!created ||
        start.created_sha256 !== hash(created) ||
        start.container_id !== created.container_id)) ||
    (started &&
      (!start ||
        started.start_sha256 !== hash(start) ||
        started.container_id !== start.container_id)) ||
    (settled &&
      (!created ||
        settled.intent_sha256 !== hash(intent) ||
        settled.container_id !== created.container_id ||
        (start && !started)))
  ) {
    throw held();
  }
  return { directory, intent, created, start, started, settled };
};
export const assertReviewerAbsent = async (id: string) => {
  try {
    await engineJson('GET', `/v1.56/containers/${id}/json`, null, reviewerExistsSchema);
  } catch (error) {
    if (error instanceof OwnedContainerError && error.status === 404) {
      return;
    }
    throw error;
  }
  throw held();
};
export const settleReviewerLaunch = async (directory: string, absent = assertReviewerAbsent) => {
  const value = await records(directory);
  if (!value.created || (value.start && !value.started)) {
    throw held();
  }
  await absent(value.created.container_id);
  if (!value.settled) {
    await write(directory, 'settled.json', reviewerSettledSchema, {
      intent_sha256: hash(value.intent),
      container_id: value.created.container_id,
    });
  }
};

/** Forwarded review requests stay fenced across lost Docker create/start responses. */
export const reviewerLifecycle = (
  scratch: string,
  intent: z.input<typeof reviewerLaunchIntentSchema> | null,
) => {
  const directory = intent
    ? join(scratch, 'reviewer-launches', reviewerNameSchema.parse(intent.name))
    : null;
  let issued = false;
  return {
    create: async <T extends { stdout: string }>(work: () => Promise<T>) => {
      if (!directory || !intent) {
        return work();
      }
      await durableDirectory(directory);
      await privateDirectory(directory);
      const saved = await write(directory, 'intent.json', reviewerLaunchIntentSchema, intent);
      issued = true;
      const result = await work();
      await write(directory, 'created.json', reviewerCreatedSchema, {
        intent_sha256: hash(saved),
        container_id: result.stdout.trim(),
      });
      return result;
    },
    start: async <T>(work: () => Promise<T>) => {
      if (!directory) {
        return work();
      }
      const value = await records(directory);
      if (!value.created) {
        throw held();
      }
      const start = await write(directory, 'start.json', reviewerStartSchema, {
        created_sha256: hash(value.created),
        container_id: value.created.container_id,
      });
      const result = await work();
      await write(directory, 'started.json', reviewerStartedSchema, {
        start_sha256: hash(start),
        container_id: value.created.container_id,
      });
      return result;
    },
    settle: async (removed: boolean) => {
      if (!issued || !directory) {
        return true;
      }
      if (!removed) {
        return false;
      }
      try {
        await settleReviewerLaunch(directory);
        return true;
      } catch {
        return false;
      }
    },
  };
};
