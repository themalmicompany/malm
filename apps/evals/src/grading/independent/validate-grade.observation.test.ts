import { expect, test } from 'vitest';
import { gradeIndependentTrial } from './grade-independent-trial.ts';
import { validateIndependentGrade } from './validate-grade.ts';
import { observationFixture, observedIssue } from './observation.fixture.ts';

const passGrade = async () => {
  const current = await observationFixture();
  await current.writeReceipt('before', current.before());
  await current.writeReceipt(
    'after',
    current.after(observedIssue({ title: 'Updated title', updatedAt: '2026-11-01T12:05:00.000Z' })),
  );
  const { grade } = await gradeIndependentTrial(current.directory, current.run, current.trial);
  const validate = (value = grade) =>
    validateIndependentGrade(current.directory, value, current.trial, current.scenario);
  return { current, grade, validate };
};

test('a recomputed observation finding is accepted and every tampering is rejected', async () => {
  const { current, grade, validate } = await passGrade();
  try {
    expect(await validate()).toBe(true);
    const finding = grade.checks.findings[0];
    expect.assert(finding && finding.verdict === 'pass');

    expect(
      await validate({
        ...grade,
        checks: { ...grade.checks, findings: [{ ...finding, verdict: 'fail' }] },
      }),
    ).toBe(false);

    expect(
      await validate({
        ...grade,
        checks: {
          ...grade.checks,
          findings: [
            {
              ...finding,
              evidence: [...finding.evidence, { path: `${current.snapshotPath}/task.json` }],
            },
          ],
        },
      }),
    ).toBe(false);

    expect(
      await validate({
        ...grade,
        checks: {
          ...grade.checks,
          findings: [
            {
              ...finding,
              evidence: [
                { path: 'judgments/scenario-0-coding-agent-0-repeat-1/other/evidence/before.json' },
              ],
            },
          ],
        },
      }),
    ).toBe(false);

    expect(
      await validate({
        ...grade,
        checks: { ...grade.checks, findings: [current.frozenFinding] },
      }),
    ).toBe(false);

    await current.writeReceipt(
      'after',
      current.after(observedIssue({ title: 'Updated title' }), {
        config_sha256: 'd'.repeat(64),
      }),
    );
    expect(await validate()).toBe(false);

    await current.writeReceipt(
      'before',
      current.before(observedIssue({ id: '08b9022e-c2a9-4777-9673-02fd3179ca62' })),
    );
    await current.writeReceipt('after', current.after(observedIssue({ title: 'Updated title' })));
    expect(await validate()).toBe(false);
  } finally {
    await current.cleanup();
  }
});

test('a grade without the observation requirement keeps exact frozen equality', async () => {
  const current = await observationFixture({ declared: false });
  try {
    const { grade } = await gradeIndependentTrial(current.directory, current.run, current.trial);
    expect(grade.checks.findings).toStrictEqual([current.frozenFinding]);
    expect(
      await validateIndependentGrade(current.directory, grade, current.trial, current.scenario),
    ).toBe(true);
  } finally {
    await current.cleanup();
  }
});
