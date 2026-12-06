import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { parseJson } from '@malm/contracts';
import { evaluationTraceArtifactSchema } from './evaluation-trace-artifact.schema.ts';

test('the public evaluation trace example matches its contract', async () => {
  const example = parseJson(
    await readFile(new URL('./examples/evaluation-trace.json', import.meta.url), 'utf8'),
  );

  expect(evaluationTraceArtifactSchema.parse(example)).toStrictEqual(example);
});
