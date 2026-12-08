import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { evaluationRuntimeNode } from '@malm/eval-contracts';

test('every Node base image runs the runtime Node the release manifest records', async () => {
  const dockerfiles = execFileSync('git', ['ls-files', '*Dockerfile*'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const pins = new Set<string>();
  for (const path of dockerfiles) {
    for (const [, version] of (await readFile(path, 'utf8')).matchAll(
      /library\/node:([\d.]+)-/gu,
    )) {
      pins.add(String(version));
    }
  }
  expect([...pins]).toStrictEqual([evaluationRuntimeNode]);
});
