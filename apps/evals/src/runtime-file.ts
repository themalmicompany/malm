import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { errorCode } from '@malm/os-compat';

declare const MALM_EVAL_RUNTIME_URL: string | undefined;

/** Source execution can point at the built runtime assets without changing the sealed release layout. */
const sourceRuntimeBase = (): URL => {
  const override = process.env['MALM_EVAL_RUNTIME_DIR'];
  return override ? pathToFileURL(`${resolve(override)}${sep}`) : new URL('./', import.meta.url);
};

/** Resolve a non-TypeScript runtime file in source and in the packaged CLI. */
export const evaluationRuntimeFile = (path: string): string =>
  fileURLToPath(
    new URL(
      path,
      typeof MALM_EVAL_RUNTIME_URL === 'undefined'
        ? sourceRuntimeBase()
        : new URL(MALM_EVAL_RUNTIME_URL, import.meta.url),
    ),
  );

/** Read a compiled runtime program, falling back to its TypeScript source during local development. */
export const evaluationRuntimeProgram = async (name: string): Promise<string> => {
  try {
    return await readFile(evaluationRuntimeFile(`${name}.js`), 'utf8');
  } catch (error) {
    // A sealed release always ships the compiled program, so only a source run may fall back.
    if (typeof MALM_EVAL_RUNTIME_URL !== 'undefined' || errorCode(error) !== 'ENOENT') {
      throw error;
    }
    return readFile(evaluationRuntimeFile(`${name}.ts`), 'utf8');
  }
};
