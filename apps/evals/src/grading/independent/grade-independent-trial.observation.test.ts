import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  MTEST_OBSERVATION_COLLISION_LIMITATION,
  MTEST_OBSERVATION_MISSING_LIMITATION,
} from '@malm/eval-contracts';
import { gradeIndependentTrial } from './grade-independent-trial.ts';
import { observationFixture, observedIssue } from './observation.fixture.ts';

test('staged receipts replace only the observation finding with both citations', async () => {
  const current = await observationFixture();
  try {
    await current.writeReceipt('before', current.before());
    await current.writeReceipt(
      'after',
      current.after(
        observedIssue({ title: 'Updated title', updatedAt: '2026-11-01T12:05:00.000Z' }),
      ),
    );
    const result = await gradeIndependentTrial(current.directory, current.run, current.trial);
    expect(result.grade.checks.findings).toHaveLength(1);
    const { observation, ...finding } = {
      observation: undefined,
      ...result.grade.checks.findings[0],
    };
    expect(observation).toBeTypeOf('object');
    expect([finding]).toStrictEqual([
      {
        requirement_id: 'protected-fields',
        verdict: 'pass',
        evidence: [
          { path: `${current.snapshotPath}/controller-observation/before.json` },
          { path: `${current.snapshotPath}/controller-observation/after.json` },
        ],
        explanation:
          'Only the issue title and update time changed; every protected Linear field is unchanged.',
      },
    ]);
    expect(result.grade.basis?.checks?.path).toStrictEqual(
      `judgments/${current.trial.trial_id}/executions/${current.trial.harbor_trial_id ?? ''}/checks.json`,
    );
    expect(result.grade.limitations).toStrictEqual([]);
  } finally {
    await current.cleanup();
  }
});

test('missing or unreadable receipts keep the frozen finding and add a limitation', async () => {
  const current = await observationFixture();
  try {
    const missing = await gradeIndependentTrial(current.directory, current.run, current.trial);
    expect(missing.grade.checks.findings).toStrictEqual([current.frozenFinding]);
    expect(missing.grade.limitations).toContain(MTEST_OBSERVATION_MISSING_LIMITATION);

    await current.writeReceipt('before', current.before());
    const oneCopy = await gradeIndependentTrial(current.directory, current.run, current.trial);
    expect(oneCopy.grade.checks.findings).toStrictEqual([current.frozenFinding]);
    expect(oneCopy.grade.limitations).toContain(MTEST_OBSERVATION_MISSING_LIMITATION);

    await writeFile(
      join(current.directory, current.snapshotPath, 'controller-observation/after.json'),
      'not json',
    );
    const corrupted = await gradeIndependentTrial(current.directory, current.run, current.trial);
    expect(corrupted.grade.checks.findings).toStrictEqual([current.frozenFinding]);
  } finally {
    await current.cleanup();
  }
});

test('task evidence at a fixed receipt path blocks the controller pair', async () => {
  const current = await observationFixture({ collide: true });
  try {
    await current.writeReceipt('after', current.after());
    const result = await gradeIndependentTrial(current.directory, current.run, current.trial);
    expect(result.grade.checks.findings).toStrictEqual([current.frozenFinding]);
    expect(result.grade.limitations).toStrictEqual([MTEST_OBSERVATION_COLLISION_LIMITATION]);
  } finally {
    await current.cleanup();
  }
});

test('a receipt from another attempt is never graded as a pass', async () => {
  const current = await observationFixture();
  try {
    await current.writeReceipt('before', current.before());
    await current.writeReceipt(
      'after',
      current.after(observedIssue({ title: 'Updated title' }), {
        scope: { ...current.before().scope, attempt: 2 },
      }),
    );
    const result = await gradeIndependentTrial(current.directory, current.run, current.trial);
    expect(result.grade.checks.findings).toStrictEqual([
      {
        requirement_id: 'protected-fields',
        verdict: 'ungradable',
        observation: { reason: 'SCOPE_MISMATCH' },
        evidence: [],
        explanation:
          'The sealed Linear observation receipts cannot be graded (SCOPE_MISMATCH). This check stays ungradable.',
      },
    ]);
  } finally {
    await current.cleanup();
  }
});
