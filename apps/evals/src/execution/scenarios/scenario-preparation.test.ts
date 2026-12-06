import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalConfigSchema } from '@malm/eval-contracts';
import { expect, onTestFinished, test } from 'vitest';
import { config } from '../rerun.fixture.ts';
import { readScenarioPreparation } from './scenario-preparation.ts';

const scenarioWith = (preparation: { directory?: string; script?: string }) => {
  const scenario = config.scenarios[0];
  expect.assert(scenario);
  return evalConfigSchema.parse({
    ...config,
    scenarios: [{ ...scenario, id: 'prepare', preparation }],
  }).scenarios[0];
};

const createDirectory = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-scenario-preparation-'));
  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
};

test('preparation.directory keeps its internal files folder and script name', async () => {
  const directory = await createDirectory();
  await mkdir(join(directory, 'inputs/nested'), { recursive: true });
  await writeFile(join(directory, 'inputs/a.txt'), 'a');
  await writeFile(join(directory, 'inputs/nested/b.txt'), 'b');
  await writeFile(join(directory, 'prepare.sh'), '#!/usr/bin/env bash\n');
  const scenario = scenarioWith({ directory: 'inputs', script: 'prepare.sh' });
  expect.assert(scenario);

  const entries = await readScenarioPreparation(directory, scenario);

  expect(
    entries
      .map(({ path, bytes }) => ({ path, text: bytes?.toString('utf8') ?? null }))
      .sort((left, right) => left.path.localeCompare(right.path)),
  ).toStrictEqual([
    { path: 'files', text: null },
    { path: 'files/a.txt', text: 'a' },
    { path: 'files/nested', text: null },
    { path: 'files/nested/b.txt', text: 'b' },
    { path: 'script.sh', text: '#!/usr/bin/env bash\n' },
  ]);
});

test('the reserved script names still point at preparation.directory', async () => {
  const directory = await createDirectory();
  await mkdir(join(directory, 'inputs'));
  await writeFile(join(directory, 'inputs/setup.sh'), '#!/usr/bin/env bash\n');
  const scenario = scenarioWith({ directory: 'inputs' });
  expect.assert(scenario);

  await expect(readScenarioPreparation(directory, scenario)).rejects.toThrow(
    'Move the script outside preparation.directory and declare it with preparation.script.',
  );
});
