import { describe, expect, test, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { join } from 'node:path';
import { controllerExecutionSummarySchema } from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  checkpoints,
  contents,
  createdMode,
  fileMode,
  listing,
  prepare,
  stage,
  summary,
  useReportEvidence,
} from './controller-report-evidence.fixture.ts';
import { trialIds } from './controller-report-evidence.seed.fixture.ts';

const host = vi.hoisted(() => ({ stagingRoot: '' }));

// The report coordinator stages as root and hands the files to the runtime group. A non-root test
// host cannot chown, so ownership is carried by the directory modes the production writers set.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    chown: (): Promise<void> => Promise.resolve(),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      Object.defineProperty(handle, 'chown', { value: (): Promise<void> => Promise.resolve() });
      return handle;
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const info = await actual.lstat(...args);
      if (host.stagingRoot && String(args[0]).startsWith(host.stagingRoot)) {
        Object.defineProperty(info, 'uid', { value: 0 });
      }
      return info;
    },
  };
});

describe.skipIf(!dbUrl)('controller report evidence over real Postgres and object storage', () => {
  useReportEvidence(host);

  test('stages both released trials with their evidence and one review marker', async () => {
    const target = await prepare('happy');
    expect(summary.result_entries).toBe(2);
    expect(summary.progress.total).toBe(2);
    expect(await stage(summary, target)).toStrictEqual(true);
    const [firstTrial, secondTrial] = trialIds;
    expect(await listing(target)).toStrictEqual([
      '0/checkpoint.json',
      '0/execution.json',
      '0/judge-failed',
      `0/trials/${firstTrial}/attempts/1/trial.json`,
      '1/checkpoint.json',
      '1/execution.json',
      `1/trials/${secondTrial}/attempts/1/trial.json`,
    ]);
    expect(JSON.parse(await readFile(join(target, '0', 'checkpoint.json'), 'utf8'))).toStrictEqual(
      checkpoints[0],
    );
    expect(JSON.parse(await readFile(join(target, '1', 'checkpoint.json'), 'utf8'))).toStrictEqual(
      checkpoints[1],
    );
    expect(await fileMode(join(target, '0', 'checkpoint.json'))).toBe(await createdMode(0o444));
    expect(await fileMode(join(target, '0', 'judge-failed'))).toBe(await createdMode(0o444));
    expect(await readFile(join(target, '0', 'judge-failed'), 'utf8')).toStrictEqual('');
    expect(await fileMode(join(target, '0', 'execution.json'))).toBe(await createdMode(0o440));
    expect(await readFile(join(target, '0', 'execution.json'))).toStrictEqual(contents[0]?.[0]);
    expect(await readFile(join(target, '1', 'execution.json'))).toStrictEqual(contents[1]?.[0]);
  });

  test('refuses an incomplete or mismatched summary without staging anything', async () => {
    const variants = [
      { name: 'unknown', value: { ...summary, status: 'unknown' as const } },
      { name: 'redaction', value: { ...summary, redaction_checked: false } },
      { name: 'entries', value: { ...summary, result_entries: 1 } },
    ];
    for (const variant of variants) {
      const target = await prepare(`refused-${variant.name}`);
      expect(
        await stage(controllerExecutionSummarySchema.parse(variant.value), target),
      ).toStrictEqual(false);
      expect(await listing(target)).toStrictEqual([]);
    }
  });

  test('refuses evidence that does not fit the report disk budget', async () => {
    const target = await prepare('disk');
    expect(await stage(summary, target, 1)).toStrictEqual(false);
    expect(await listing(target)).toStrictEqual([]);
  });
});
