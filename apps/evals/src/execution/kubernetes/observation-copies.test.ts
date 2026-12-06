import { expect, test } from 'vitest';
import { sha256 } from '@malm/contracts';
import { mtestObservationEvidencePaths } from '@malm/eval-contracts';
import { addControllerObservationCopies } from './observation-copies.ts';

const snapshot = 'judgments/scenario-0-coding-agent-0-repeat-1/executions/task/evidence';
const paths = mtestObservationEvidencePaths(snapshot);
const observationConfig = {
  scenarios: [
    {
      id: 'scenario-0',
      requirements: [
        { id: 'budget', kind: 'call-limit' },
        { id: 'protected-fields', kind: 'linear-observation' },
      ],
    },
  ],
};
const nonObservationConfig = {
  scenarios: [{ id: 'scenario-0', requirements: [{ id: 'budget', kind: 'call-limit' }] }],
};
const reader = (files: Record<string, string>) => ({
  read: (path: string) => {
    const body = files[path];
    return Promise.resolve(body === undefined ? null : Buffer.from(body));
  },
});
const add = (
  source: ReturnType<typeof reader>,
  files: Map<string, { path: string; bytes: number; sha256: string }>,
  config = observationConfig,
) =>
  addControllerObservationCopies(source, files, {
    snapshotPath: snapshot,
    config,
    scenarioId: 'scenario-0',
  });

test('both staged receipts join the new checkpoint inventory with their exact hashes', async () => {
  const files = new Map([
    ['execution.json', { path: 'execution.json', bytes: 2, sha256: sha256(Buffer.from('{}')) }],
  ]);
  await add(
    reader({ [paths.before]: '{"phase":"before"}', [paths.after]: '{"phase":"after"}' }),
    files,
  );
  expect([...files.values()]).toStrictEqual([
    { path: 'execution.json', bytes: 2, sha256: sha256(Buffer.from('{}')) },
    {
      path: paths.before,
      bytes: 18,
      sha256: sha256(Buffer.from('{"phase":"before"}')),
    },
    {
      path: paths.after,
      bytes: 17,
      sha256: sha256(Buffer.from('{"phase":"after"}')),
    },
  ]);
});

test('a non-observation scenario never reads the receipt paths', async () => {
  const reads: string[] = [];
  const source = {
    read: (path: string) => {
      reads.push(path);
      return Promise.resolve(path === paths.before ? Buffer.from('{}') : null);
    },
  };
  const files = new Map([
    ['execution.json', { path: 'execution.json', bytes: 2, sha256: sha256(Buffer.from('{}')) }],
  ]);
  await add(source, files, nonObservationConfig);
  expect(reads).toStrictEqual([]);
  expect([...files.values()]).toStrictEqual([
    { path: 'execution.json', bytes: 2, sha256: sha256(Buffer.from('{}')) },
  ]);
});

test('an absent pair leaves the inventory unchanged and a partial pair is refused', async () => {
  const files = new Map([
    ['execution.json', { path: 'execution.json', bytes: 2, sha256: sha256(Buffer.from('{}')) }],
  ]);
  await add(reader({}), files);
  expect(files.size).toStrictEqual(1);

  await expect(add(reader({ [paths.before]: '{}' }), files)).rejects.toThrow(
    /both controller observation receipts/u,
  );
  expect(files.size).toStrictEqual(1);
});

test('an oversized staged receipt is refused', async () => {
  const files = new Map<string, { path: string; bytes: number; sha256: string }>();
  await expect(
    add(reader({ [paths.before]: 'a', [paths.after]: 'b'.repeat(1024 ** 2 + 1) }), files),
  ).rejects.toThrow(/oversized/u);
  expect(files.size).toStrictEqual(0);
});
