import { describe, expect, test } from 'vitest';
import { ApiError } from '@malm/contracts';
import { finalizedReportExists, readySourceError } from './submit.ts';

describe('finalized report existence', () => {
  test.each(['TRIAL_CHECKPOINT_UNAVAILABLE', 'NOT_FOUND'] as const)(
    'a %s lookup means no finalized report',
    async (code) => {
      await expect(
        finalizedReportExists(() => Promise.reject(new ApiError(409, code, 'no report'))),
      ).resolves.toBe(false);
    },
  );

  test('any other lookup failure is rethrown', async () => {
    const original = new ApiError(409, 'TRIAL_CHECKPOINT_CONFLICT', 'database failed');
    await expect(finalizedReportExists(() => Promise.reject(original))).rejects.toBe(original);
  });

  test('a resolved report exists and a null result does not', async () => {
    await expect(finalizedReportExists(() => Promise.resolve({ ref: 'report' }))).resolves.toBe(
      true,
    );
    await expect(finalizedReportExists(() => Promise.resolve(null))).resolves.toBe(false);
  });
});

describe('ready analysis submit source resolution', () => {
  test('a changed ready digest with no finalized report is stale', async () => {
    const error = await readySourceError(
      'a'.repeat(64),
      'b'.repeat(64),
      () => Promise.resolve(false),
      new ApiError(404, 'NOT_FOUND', 'Saved parent evidence not found.'),
    );
    expect(error && { status: error.status, code: error.code }).toStrictEqual({
      status: 409,
      code: 'ANALYSIS_SOURCE_STALE',
    });
  });

  test('a finalized lookup error is rethrown when a finalized report exists', async () => {
    const original = new ApiError(404, 'NOT_FOUND', 'Saved parent evidence not found.');
    const error = await readySourceError(
      'a'.repeat(64),
      'b'.repeat(64),
      () => Promise.resolve(true),
      original,
    );
    expect(error).toBe(original);
    expect(error && { status: error.status, code: error.code }).toStrictEqual({
      status: 404,
      code: 'NOT_FOUND',
    });
  });

  test('an unchanged ready digest has no source error', async () => {
    expect(
      await readySourceError(
        'a'.repeat(64),
        'a'.repeat(64),
        () => Promise.reject(new Error('unexpected lookup')),
        undefined,
      ),
    ).toBeNull();
  });
});
