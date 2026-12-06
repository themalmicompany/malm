import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseJson } from '@malm/contracts';
import { validateModelDestinations } from '../protocols/destinations.ts';
import { operatorModelConfigSchema, operatorModelPathSchema } from './runtime.schema.ts';
import { errorCode } from '@malm/os-compat';
const invalid = () => new Error('Private model gateway configuration is invalid.');
const defaultPath = '/var/lib/malm-private/model/gateway.json';
export const readModelRuntimeConfig = async (filename?: string) => {
  try {
    const path = operatorModelPathSchema.parse(filename ?? defaultPath);
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    let parent = await open('/', flags);
    try {
      for (const part of ['var', 'lib', 'malm-private', 'model']) {
        const next = await open(`/proc/self/fd/${String(parent.fd)}/${part}`, flags);
        await parent.close();
        parent = next;
      }
      const directory = await parent.stat();
      const uid = process.getuid?.();
      if (directory.uid !== uid || (directory.mode & 0o7777) !== 0o700) {
        throw invalid();
      }
      const file = await open(
        `/proc/self/fd/${String(parent.fd)}/${basename(path)}`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const before = await file.stat();
        if (
          !before.isFile() ||
          before.uid !== uid ||
          (before.mode & 0o7777) !== 0o600 ||
          before.size > 16384
        ) {
          throw invalid();
        }
        const bytes = Buffer.alloc(16385);
        let length = 0;
        while (length < bytes.length) {
          const result = await file.read(bytes, length, bytes.length - length, length);
          if (!result.bytesRead) {
            break;
          }
          length += result.bytesRead;
        }
        const after = await file.stat();
        if (
          length > 16384 ||
          length !== before.size ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs
        ) {
          throw invalid();
        }
        const config = operatorModelConfigSchema.parse(
          parseJson(bytes.subarray(0, length).toString('utf8')),
        );
        validateModelDestinations(config);
        return config;
      } finally {
        await file.close();
      }
    } finally {
      await parent.close();
    }
  } catch (error) {
    if (filename === undefined && errorCode(error) === 'ENOENT') {
      return null;
    }
    throw invalid();
  }
};
