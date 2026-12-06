import type { z } from 'zod';
import { analysisSourceIdentity } from '@malm/eval-contracts';
import type { analysisPreparationSchema } from '@malm/eval-contracts';
import type { AnalysisStoredSource } from './analysis.schema.ts';

/**
 * A ready source is an intentionally partial frozen snapshot. It stays current while the execution
 * still owns the request that selected it; later trials or a later finalized report do not stale it.
 * A finalized source stays current only while it is both the request and the acknowledged result head.
 */
export const analysisSourceCurrent = (
  source: AnalysisStoredSource,
  current: {
    result_head: { manifest_sha256: string } | null;
    work_request: { request_id: string };
  },
) => {
  const identity = analysisSourceIdentity(source);
  return 'kind' in source
    ? current.work_request.request_id === identity.request_id
    : current.result_head?.manifest_sha256 === identity.sha256 &&
        current.work_request.request_id === identity.request_id;
};

/** The prepared source omits `config`, which is already a sibling field of the preparation. */
export const analysisPreparationSource = (
  source: AnalysisStoredSource,
): z.infer<typeof analysisPreparationSchema>['source'] =>
  'kind' in source
    ? { kind: 'ready', scope: source.scope, selection: source.selection, entries: source.entries }
    : source.manifest;
