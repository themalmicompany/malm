import { describe, expect, test, vi } from 'vitest';
import type * as FileSystem from 'node:fs/promises';
import { join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionSummarySchema,
  controllerTrialCheckpointSchema,
  nativeCheckpointLimits,
} from '@malm/eval-contracts';
import { trialCaptureKey } from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { controllerReportKey } from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  checkpoints,
  directory,
  entryWith,
  listing,
  page,
  pageWith,
  prepare,
  scope,
  stage,
  store,
  storePage,
  summary,
  useReportEvidence,
} from './controller-report-evidence.fixture.ts';
import {
  bucket,
  controllerId,
  evaluation,
  org,
  trialIds,
} from './controller-report-evidence.seed.fixture.ts';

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

describe.skipIf(!dbUrl)(
  'controller report evidence refuses escaped or divergent references',
  () => {
    useReportEvidence(host);

    test('refuses a result page key that escaped its frozen execution', async () => {
      const other = controllerReportKey(
        {
          org_id: org,
          evaluation_id: evaluation,
          execution_id: scope.execution_id,
          request_id: randomUUID(),
          controller_id: controllerId,
          action_revision: 1,
        },
        'd'.repeat(64),
        'page',
      );
      const input = controllerExecutionSummarySchema.parse({
        ...summary,
        result_pages: { key: other, bytes: 64, sha256: 'd'.repeat(64) },
      });
      await expect(stage(input, join(directory, 'escaped-page'))).rejects.toThrow(
        'Report page escaped its frozen execution.',
      );
    });

    test('refuses a checkpoint key outside the capture prefix', async () => {
      const first = page.entries[0];
      expect.assert(first);
      const reference = await pageWith((entry, index) =>
        index === 0
          ? entryWith(entry, {
              key: `orgs/${randomUUID()}/trial-checkpoints/escaped/1/${'e'.repeat(64)}/manifest.json`,
              bytes: 128,
              sha256: 'e'.repeat(64),
            })
          : entry,
      );
      const input = controllerExecutionSummarySchema.parse({ ...summary, result_pages: reference });
      await expect(stage(input, join(directory, 'escaped-checkpoint'))).rejects.toThrow(
        'Trial checkpoint escaped its frozen execution.',
      );
    });

    test('refuses a checkpoint that differs from the indexed trial', async () => {
      const indexed = checkpoints[0];
      expect.assert(indexed);
      const attempt = indexed.attempts[0];
      expect.assert(attempt);
      const otherTrial = trialIds[1];
      const otherRecord = `trials/${otherTrial}/attempts/1/trial.json`;
      const divergence = [
        {
          name: 'trial',
          manifest: controllerTrialCheckpointSchema.parse({
            ...indexed,
            trial_id: otherTrial,
            attempts: [{ ...attempt, trial_id: otherTrial, record: otherRecord }],
            files: indexed.files.map((file) =>
              file.path === attempt.record ? { ...file, path: otherRecord } : file,
            ),
          }),
        },
        {
          name: 'config',
          manifest: controllerTrialCheckpointSchema.parse({
            ...indexed,
            config_sha256: 'f'.repeat(64),
          }),
        },
      ];
      for (const variant of divergence) {
        const encoded = canonicalJson(toJsonValue(variant.manifest));
        const saved = await store.putJson(
          {
            bucket,
            key: trialCaptureKey(variant.manifest, encoded.hash),
          },
          parseJson(Buffer.from(encoded.bytes).toString('utf8')),
          { maxBytes: nativeCheckpointLimits.metadata },
        );
        const reference = await pageWith((entry, index) =>
          index === 0
            ? entryWith(entry, { key: saved.key, bytes: saved.bytes, sha256: saved.sha256 })
            : entry,
        );
        const input = controllerExecutionSummarySchema.parse({
          ...summary,
          result_pages: reference,
        });
        await expect(stage(input, join(directory, `differs-${variant.name}`))).rejects.toThrow(
          'Report checkpoint differs from the indexed trial.',
        );
      }
    });

    test('refuses a result page from another selection', async () => {
      const reference = await storePage({ ...page, selection_sha256: 'a'.repeat(64) });
      const input = controllerExecutionSummarySchema.parse({ ...summary, result_pages: reference });
      await expect(stage(input, join(directory, 'other-selection'))).rejects.toThrow(
        'Report page differs from its frozen selection.',
      );
    });

    test('refuses entries out of their selected order', async () => {
      const reference = await pageWith((entry, index) => ({ ...entry, ordinal: index + 1 }));
      const input = controllerExecutionSummarySchema.parse({ ...summary, result_pages: reference });
      await expect(stage(input, join(directory, 'reordered'))).rejects.toThrow(
        'Report evidence differs from its selected ordinals.',
      );
    });

    test('refuses a summary that selects more trials than its pages hold', async () => {
      const input = controllerExecutionSummarySchema.parse({
        ...summary,
        result_entries: 3,
        progress: { ...summary.progress, total: 3, failed: summary.progress.failed + 1 },
        grading: undefined,
      });
      await expect(stage(input, join(directory, 'missing'))).rejects.toThrow(
        'Report evidence is missing selected trials.',
      );
    });

    test('stages nothing when a selected attempt never started', async () => {
      const reference = await pageWith((entry, index) =>
        index === 1
          ? {
              ...entry,
              status: 'failed',
              task_may_have_started: false,
              checkpoint: null,
              grading: undefined,
            }
          : entry,
      );
      const target = await prepare('unstarted');
      const input = controllerExecutionSummarySchema.parse({ ...summary, result_pages: reference });
      expect(await stage(input, target)).toStrictEqual(false);
      expect(await listing(target)).toStrictEqual([]);
    });
  },
);
