import type { FastifyReply } from 'fastify';
import { ObjectStoreError } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import { controllerInteractiveReportFileSchema } from '@malm/eval-contracts';
import { controllerReportKey } from '../../executions/controller/actions/report.ts';
import type { readControllerExecutionResultRow } from '../controller-execution.ts';

type ControllerReportRow = NonNullable<
  Awaited<ReturnType<typeof readControllerExecutionResultRow>>
>;
type ReportFile = { path: string; bytes: number; sha256: string };
type ReportStorage = { store: ObjectStore; bucket: string };

/** The one verified reader for the rendered HTML report of a finalized controller execution. */
export const readInteractiveReportFile = (
  { store, bucket }: ReportStorage,
  row: ControllerReportRow,
  signal: AbortSignal,
) =>
  store
    .readJson(
      { bucket, key: controllerReportKey(row.scope, row.ref.sha256, 'interactive') },
      controllerInteractiveReportFileSchema,
      { maxBytes: 4096, signal },
    )
    .catch((error: unknown) => {
      if (error instanceof ObjectStoreError && error.code === 'object_not_found') {
        return null;
      }
      throw error;
    });

/**
 * The frame policy keeps the report in an opaque origin while allowing its one inline
 * script and the Print/Save PDF button. The iframe `sandbox` attribute is the primary
 * boundary; this header is defence in depth.
 */
export const frameContentSecurityPolicy =
  "sandbox allow-scripts allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/**
 * Headers for the inline report. The route requires an explicit iframe destination,
 * and the `sandbox` CSP keeps the report in an opaque origin.
 */
export const frameReportHeaders = (bytes: number): Record<string, string> => ({
  'content-type': 'text/html; charset=utf-8',
  'content-length': String(bytes),
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex',
  'referrer-policy': 'no-referrer',
  'content-security-policy': frameContentSecurityPolicy,
});

export type InteractiveReportDisposition = 'attachment' | 'frame';

export const sendInteractiveReportFile = async (
  reply: FastifyReply,
  { store, bucket }: ReportStorage,
  report: {
    prefix: ControllerReportRow['prefix'];
    file: ReportFile;
    signal: AbortSignal;
    disposition?: InteractiveReportDisposition;
    filename?: string;
  },
) => {
  const { prefix, file, signal, disposition = 'attachment', filename = 'report.html' } = report;
  const stream = await store.readVerified(
    { bucket, key: `${prefix}/objects/${file.sha256}`, ...file },
    signal,
  );
  const response = reply.header('X-Content-SHA256', file.sha256);
  if (disposition === 'frame') {
    return response.headers(frameReportHeaders(file.bytes)).send(stream);
  }
  return response
    .header('Content-Length', file.bytes)
    .header('Cache-Control', 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .type('application/octet-stream')
    .header('Content-Disposition', `attachment; filename="${filename}"`)
    .header('Content-Security-Policy', "default-src 'none'; sandbox")
    .send(stream);
};
