import { describe, expect, test } from 'vitest';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import { controllerExecutionCheckpointSchema, nativeCheckpointLimits } from '@malm/eval-contracts';
import {
  acknowledgeControllerReportPage,
  commitControllerReport,
  controllerReportKey,
  grantControllerReportTransfer,
} from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  controller,
  scope,
  summary,
  useReportEvidence,
} from './controller-report-evidence.fixture.ts';

const conflict = { status: 409, code: 'EXECUTION_REPORT_CONFLICT' };

describe.skipIf(!dbUrl)('controller report actions refuse writes off their cursor', () => {
  useReportEvidence({ stagingRoot: '' });

  test('re-acknowledging the head page is a no-op and another page conflicts', async () => {
    const head = summary.result_pages;
    expect.assert(head);
    await expect(acknowledgeControllerReportPage(controller, scope, head)).resolves.toBeUndefined();
    await expect(
      acknowledgeControllerReportPage(controller, scope, { ...head, sha256: 'f'.repeat(64) }),
    ).rejects.toMatchObject(conflict);
  });

  test('refuses transfers that do not continue the closed page cursor', async () => {
    const hash = 'e'.repeat(64);
    const manifest = { key: controllerReportKey(scope, hash, 'manifest'), bytes: 64, sha256: hash };
    const page = { key: controllerReportKey(scope, hash, 'page'), bytes: 64, sha256: hash };
    const refused: [typeof manifest, 'page' | 'manifest', number, number][] = [
      [page, 'page', 0, 1],
      [page, 'manifest', 0, 0],
      [manifest, 'manifest', 1, 0],
      [{ ...manifest, bytes: nativeCheckpointLimits.metadata + 1 }, 'manifest', 0, 0],
    ];
    for (const [reference, kind, nextOrdinal, entries] of refused) {
      await expect(
        grantControllerReportTransfer(controller, scope, reference, kind, nextOrdinal, entries),
      ).rejects.toMatchObject(conflict);
    }
  });

  test('refuses a parent manifest that was never granted', async () => {
    const html = '<html></html>';
    const manifest = controllerExecutionCheckpointSchema.parse({
      ...summary,
      inline_report_html: html,
      files: [
        { path: 'report.html', bytes: Buffer.byteLength(html), sha256: sha256(Buffer.from(html)) },
      ],
    });
    const body = canonicalJson(toJsonValue(manifest));
    const reference = {
      key: controllerReportKey(scope, body.hash, 'manifest'),
      sha256: body.hash,
      bytes: body.bytes.length,
    };
    await expect(
      commitControllerReport(controller, scope, manifest, reference),
    ).rejects.toMatchObject(conflict);
  });
});
