import { dirname } from 'node:path';
import { canonicalJson } from '@malm/contracts';
import type { JsonValue } from '@malm/contracts';
import { durableDirectory } from './journal.ts';
import { atomicFile } from '../storage/io/atomic-file.ts';

export const markerPath = '/var/lib/malm/control/globalactive.json';
export const writePrivateJson = async (path: string, value: JsonValue, exclusive = false) => {
  if (path.startsWith('/var/lib/malm/work/')) {
    await durableDirectory(dirname(path));
  } else if (path !== markerPath) {
    throw new Error('Invalid supervisor state path.');
  }
  await atomicFile(path, canonicalJson(value).bytes, !exclusive);
};
