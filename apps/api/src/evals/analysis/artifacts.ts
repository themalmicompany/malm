import type { z } from 'zod';
import {
  ApiError,
  canonicalJson,
  objectChunkSchema,
  parseJson,
  toJsonValue,
} from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import { analysisCheckpointSchema, analysisSourceIdentity } from '@malm/eval-contracts';
import type { analysisRowSchema } from './analysis.schema.ts';
import { capturePrefix } from '../execution-workers/evidence/allocation.ts';

export const analysisPrefix = (
  row: { org_id: string; evaluation_id: string; execution_id: string },
  id: string,
) =>
  `${capturePrefix({ org_id: row.org_id, evaluation_id: row.evaluation_id, id: row.execution_id })}/analyses/${id}`;

/** Read only the acknowledged manifest for this exact tenant, source and settings. */
export const readAnalysisCheckpoint = async (
  store: ObjectStore,
  bucket: string,
  row: z.infer<typeof analysisRowSchema>,
  signal: AbortSignal,
) => {
  const id = row.reused_analysis_id ?? row.id;
  const prefix = analysisPrefix(row, id);
  if (
    !row.output ||
    !row.released_at ||
    !['completed', 'error', 'cancelled'].includes(row.status) ||
    row.output.bytes > 1024 ** 2 ||
    row.output.key !== `${prefix}/manifests/${row.output.sha256}`
  ) {
    throw new ApiError(
      409,
      'ANALYSIS_OUTPUT_UNAVAILABLE',
      'Analysis output is not completely acknowledged and released. Preserve its request.',
    );
  }
  const stream = await store.readVerified({ bucket, ...row.output }, signal);
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const part of stream) {
      const chunk = Buffer.from(objectChunkSchema.parse(part));
      bytes += chunk.length;
      if (bytes > row.output.bytes) {
        throw new Error('Analysis metadata exceeds its inventory.');
      }
      chunks.push(chunk);
    }
  } finally {
    stream.destroy();
  }
  const manifest = analysisCheckpointSchema.parse(
    parseJson(Buffer.concat(chunks).toString('utf8')),
  );
  const identity = analysisSourceIdentity(row.source);
  if (
    bytes !== row.output.bytes ||
    canonicalJson(toJsonValue(manifest)).hash !== row.output.sha256 ||
    manifest.analysis_id !== id ||
    manifest.org_id !== row.org_id ||
    manifest.evaluation_id !== row.evaluation_id ||
    manifest.execution_id !== row.execution_id ||
    manifest.source_request_id !== identity.request_id ||
    manifest.source_sha256 !== identity.sha256 ||
    manifest.input_sha256 !== row.input_sha256 ||
    manifest.settings_sha256 !== row.settings_sha256 ||
    (manifest.status !== row.status &&
      !(row.status === 'cancelled' && manifest.status === 'completed'))
  ) {
    throw new ApiError(
      409,
      'ANALYSIS_OUTPUT_INVALID',
      'Analysis output differs from its accepted source. Preserve the retained files.',
    );
  }
  return { manifest, prefix };
};
