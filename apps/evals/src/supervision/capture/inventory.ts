import type { z } from 'zod';
import { parseJson } from '@malm/contracts';
import { inputPathSchema } from '@malm/eval-contracts';
import type { reader } from './files.ts';
import { digest } from './files.ts';
import { CaptureError } from './capture.schema.ts';

export const inventory = (source: Awaited<ReturnType<typeof reader>>) => {
  const files = new Map<string, Buffer>();
  const remember = (path: string, body: Buffer) => {
    inputPathSchema.parse(path);
    if (files.has(path)) {
      throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
    }
    files.set(path, body);
    return body;
  };
  const add = async (path: string, hash?: string, optional: boolean | 'diagnostic' = false) => {
    const body = files.get(path) ?? (await source.read(path, optional));
    if (!body) {
      return null;
    }
    if (hash && digest(body) !== hash) {
      throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
    }
    if (!files.has(path)) {
      remember(path, body);
    }
    return body;
  };
  const required = async (path: string, hash?: string) => {
    const body = await add(path, hash);
    if (!body) {
      throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
    }
    return body;
  };
  return {
    files,
    generated: remember,
    source,
    add,
    required,
    json: async <T extends z.ZodType>(
      path: string,
      schema: T,
      hash?: string,
    ): Promise<z.infer<T>> =>
      schema.parse(parseJson((await required(path, hash)).toString('utf8'))),
  };
};
