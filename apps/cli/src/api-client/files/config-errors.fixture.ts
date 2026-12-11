import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ZodError } from 'zod';
import { toJsonValue } from '@malm/contracts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import type { ErrorDetails } from '../../errors.ts';
import { readLocalJson, writeLocalJson } from './local.ts';

export type CliFailure = Error & { details?: ErrorDetails };

export const isCliFailure = (error: unknown): error is CliFailure =>
  error instanceof Error && error.name === 'CliError';

let directory = '';

/** The eval.json path in the current scratch directory. */
export const scratchEvalPath = () => join(directory, 'eval.json');

/** Start a fresh scratch directory and return its eval.json path. */
export const newScratchEvalPath = async () => {
  directory = await mkdtemp(join(tmpdir(), 'malm-config-errors-'));
  return scratchEvalPath();
};

export const removeScratch = async () => {
  if (directory) {
    await rm(directory, { recursive: true, force: true });
  }
};

export const validConfig = () => ({
  name: 'Config error fixture',
  company: {
    id: 'fixture',
    name: 'Fixture',
    logo_url: 'https://example.test/logo.png',
    product: { id: 'fixture', name: 'Fixture' },
  },
  interface: { kind: 'cli', command: 'fixture-cli' },
  source: { kind: 'npm', package: 'fixture-cli', version: '1.0.0' },
  env: { OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' } },
  agents: [
    {
      kind: 'codex' as const,
      model: 'gpt-5',
      auth: { kind: 'api-key' as const, key_env: 'OPENAI_API_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'scenario',
      prompt: 'Do the task.',
      requirements: [
        { id: 'output-file', kind: 'file', path: 'out.txt', expect: { exists: true } },
      ],
    },
  ],
});

export const rejectedConfig = async (config: object): Promise<CliFailure> => {
  const path = await newScratchEvalPath();
  await writeLocalJson(path, toJsonValue(config));
  try {
    await readLocalJson(path, evaluationSetupConfigSchema);
  } catch (error) {
    if (isCliFailure(error)) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the invalid configuration to be rejected.');
};

export const schemaError = (config: object): ZodError => {
  const result = evaluationSetupConfigSchema.safeParse(config);
  if (result.success) {
    throw new Error('Expected the invalid configuration to be rejected.');
  }
  return result.error;
};
