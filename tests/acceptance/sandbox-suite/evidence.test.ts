import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, test } from 'vitest';

import { harborEvidenceLayout } from '../../../apps/evals/src/evidence/harbor/evidence-layout.ts';
import { inspectDownloadedEvidence, inventoryProblems } from './evidence.ts';

const trialRoot = 'trials/scenario-0-agent-0-repeat-0/attempts/1/evidence/harbor';
const trialName = 'scenario-0-agent-0-repeat-0__a1';
const resultPath = `${trialRoot}/${trialName}/${harborEvidenceLayout.result}`;
const trajectoryPath = `${trialRoot}/${trialName}/${harborEvidenceLayout.taskTrajectory}`;
const invocationPath = `${trialRoot}/${trialName}/${harborEvidenceLayout.taskAgentDirectory}/cli-invocations/1.json`;

const completeInventory = () => [
  { path: resultPath, bytes: 2 },
  { path: trajectoryPath, bytes: 2 },
  { path: invocationPath, bytes: 2 },
];

const writeFileAt = async (root: string, path: string) => {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '{}', 'utf8');
};

const writeTrial = async (
  directory: string,
  inventory: readonly { path: string; bytes: number }[],
  complete = true,
) => {
  const root = join(directory, 'trial-results', '1');
  await mkdir(root, { recursive: true });
  for (const file of inventory) {
    await writeFileAt(root, file.path);
  }
  await writeFile(
    join(root, '.malm-download.json'),
    JSON.stringify({ schema_version: 1, complete, manifest: { files: inventory } }),
    'utf8',
  );
  return root;
};

const withDirectory = async (action: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), 'sandbox-suite-evidence-'));
  try {
    await action(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test('an inventory needs a result, a task trajectory and CLI invocation records', () => {
  expect(inventoryProblems(completeInventory())).toStrictEqual([]);
  expect(inventoryProblems([])).toStrictEqual([
    'no result.json',
    'no task trajectory',
    'no CLI invocation records',
  ]);
  expect(
    inventoryProblems(completeInventory().filter((file) => !file.path.endsWith('trajectory.json'))),
  ).toStrictEqual(['no task trajectory']);
});

test('a complete download has no problems and a missing file is named', async () => {
  await withDirectory(async (directory) => {
    const root = await writeTrial(directory, completeInventory());
    expect(await inspectDownloadedEvidence(directory)).toStrictEqual([]);

    await rm(join(root, trajectoryPath), { force: true });
    expect(await inspectDownloadedEvidence(directory)).toStrictEqual([
      `missing: ${trajectoryPath}`,
    ]);
  });
});

test('an incomplete receipt and a file of the wrong size are problems', async () => {
  await withDirectory(async (directory) => {
    const root = await writeTrial(directory, completeInventory(), false);
    expect(await inspectDownloadedEvidence(directory)).toStrictEqual([
      'download receipt is incomplete',
    ]);

    await writeFileAt(root, 'result-only.json');
    await writeFile(
      join(root, '.malm-download.json'),
      JSON.stringify({
        complete: true,
        manifest: { files: [{ path: 'result-only.json', bytes: 99 }] },
      }),
      'utf8',
    );
    expect(await inspectDownloadedEvidence(directory)).toStrictEqual([
      'no result.json',
      'no task trajectory',
      'no CLI invocation records',
      'size differs: result-only.json',
    ]);
  });
});

test('a download with no trial directory is incomplete', async () => {
  await withDirectory(async (directory) => {
    expect(await inspectDownloadedEvidence(directory)).toStrictEqual([
      'no trial evidence downloaded',
    ]);
  });
});
