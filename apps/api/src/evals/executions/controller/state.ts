import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import { controllerFactSchema } from './config.schema.ts';
import { errorCode } from '@malm/os-compat';

/** Publish a durable new fact once; an interrupted file never authorizes replay. */
export const saveControllerFact = async (path: string, value: object) => {
  const pending = path + '.' + randomUUID() + '.pending';
  const temporary = await open(pending, 'wx', 0o600);
  let failed = false;
  try {
    try {
      await temporary.writeFile(JSON.stringify(toJsonValue(value)) + '\n');
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    try {
      await link(pending, path);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
      const existing = await readControllerFact(path, controllerFactSchema);
      if (canonicalJson(toJsonValue(existing)).hash !== canonicalJson(toJsonValue(value)).hash) {
        throw new Error('Controller fact conflicts with its original durable value.', {
          cause: error,
        });
      }
    }
    // New execution directories must survive alongside the fact they contain.
    for (let directory = dirname(path); ; directory = dirname(directory)) {
      const parent = await open(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
      if (directory === dirname(directory)) {
        break;
      }
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // A thrown write or sync must not leave the unpublished fact behind, and
    // its error must survive a failing cleanup. Only a cleanup that fails on
    // its own turns into the reported failure; ENOENT means nothing to remove.
    await unlink(pending).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT' && !failed) {
        throw error;
      }
    });
  }
};

/** Private coordinator facts are separate from files writable by eval children. */
export const readControllerFact = async <S extends z.ZodType>(
  path: string,
  schema: S,
): Promise<z.infer<S>> => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) {
      throw new Error('Controller fact is unowned or writable.');
    }
    return schema.parse(JSON.parse(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
};

export const optionalControllerFact = async <S extends z.ZodType>(path: string, schema: S) => {
  try {
    return await readControllerFact(path, schema);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
};
