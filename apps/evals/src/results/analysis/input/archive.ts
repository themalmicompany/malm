import type { z } from 'zod';
import { analysisHash } from '../settings.ts';
import type { analysisPacketSchema } from './packet.schema.ts';

/** Keep the model's entry point small while retaining every source in its read-only mount. */
export const archiveAnalysisPacket = (packet: z.infer<typeof analysisPacketSchema>) => {
  const files = packet.observations.map((observation, index) => {
    const evidence = packet.evidence.filter((item) => item.trial_id === observation.trial_id);
    const text = JSON.stringify({ ...observation, evidence }, null, 2);
    return {
      path: `catalogs/trial-${String(index)}.json`,
      text,
      trial_id: observation.trial_id,
      execution_id: observation.execution_id,
      source_trial_id: observation.source_trial_id,
      evidence_count: evidence.length,
      support_counts: Object.fromEntries(
        ['recorded_result', 'interaction', 'agent_reported'].map((support) => [
          support,
          evidence.filter((entry) => entry.support === support).length,
        ]),
      ),
      trace_coverage: !observation.trace
        ? 'unavailable'
        : observation.trace.truncated
          ? 'partial'
          : 'complete',
      sha256: analysisHash(text),
    };
  });
  const sourceFile = { path: 'sources/results.json', text: JSON.stringify(packet.source) };
  const text = JSON.stringify({
    evaluation_id: packet.evaluation_id,
    execution_id: packet.execution_id,
    source_sha256: packet.source_sha256,
    sources: packet.sources,
    source_file: sourceFile.path,
    facts: packet.facts,
    measurements: packet.measurements,
    criteria: packet.criteria,
    omissions: packet.omissions,
    evidence_catalogs: files.map(({ text: contents, ...metadata }) => ({
      ...metadata,
      bytes: Buffer.byteLength(contents),
    })),
  });
  const bytes =
    Buffer.byteLength(text) +
    files.reduce((total, file) => total + Buffer.byteLength(file.text), 0) +
    Buffer.byteLength(sourceFile.text);
  if (Buffer.byteLength(text) > 2 * 1024 * 1024 || bytes > 128 * 1024 * 1024) {
    throw new Error(
      'Analysis evidence exceeds the 2 MiB index or 128 MiB archive limit. No source was silently omitted. Select a smaller explicit set of executions.',
    );
  }
  return {
    text,
    files: [...files.map(({ path, text: contents }) => ({ path, text: contents })), sourceFile],
    bytes,
  };
};
