import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseJson, type RuntimeValue } from '@malm/contracts';
import { writeFileAtomic } from './files.ts';

/** Render CLI-owned JSON as readable files with one stable trailing newline. */
export const formatJson = (value: RuntimeValue): string => {
  return `${JSON.stringify(value, null, 2)}\n`;
};

/** Format one editable Malm workflow file without changing its data. */
export const formatWorkflowJson = async (path: string): Promise<void> => {
  if (basename(path) !== 'eval.json') {
    throw new TypeError('Only eval.json can be formatted');
  }
  const value = parseJson(await readFile(path, 'utf8'));
  await writeFileAtomic(path, formatJson(value));
};
