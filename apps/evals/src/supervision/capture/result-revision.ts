import { parseJson } from '@malm/contracts';
import { evaluationResultsArtifactSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { CaptureError, currentRevisionSchema, resultManifestSchema } from './capture.schema.ts';
import type { inventory } from './inventory.ts';
import { invalid } from './scope.ts';
import type { CaptureScope } from './scope.ts';

type Files = ReturnType<typeof inventory>;
type ResultManifest = z.infer<typeof resultManifestSchema>;

const readManifest = async (scope: CaptureScope, files: Files, path: string) =>
  scope.group
    ? resultManifestSchema.parse(
        parseJson((await files.source.read(path))?.toString('utf8') ?? 'null'),
      )
    : await files.json(path, resultManifestSchema);

/** A runtime group member retains only its own public trace from the shared revision. */
const retainMemberTrace = async (
  files: Files,
  prefix: string,
  input: { manifest: ResultManifest; trialId: string },
) => {
  const trace = input.manifest.files.find((file) => file.path === `traces/${input.trialId}.json`);
  if (trace) {
    await files.required(`${prefix}/${trace.path}`, trace.sha256);
  }
};

/** A whole execution retains the report, its results and every trace the revision declares. */
const retainReport = async (
  scope: CaptureScope,
  files: Files,
  input: { prefix: string; manifest: ResultManifest },
) => {
  const { prefix, manifest } = input;
  for (const file of manifest.files) {
    if (
      !['report.html', 'results.json'].includes(file.path) &&
      !/^traces\/scenario-\d+-coding-agent-\d+-repeat-\d+\.json$/u.test(file.path)
    ) {
      throw invalid();
    }
    await files.required(`${prefix}/${file.path}`, file.sha256);
  }
  if (
    !manifest.files.some((file) => file.path === 'report.html') ||
    !manifest.files.some((file) => file.path === 'results.json')
  ) {
    throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
  }
  const result = await files.json(`${prefix}/results.json`, evaluationResultsArtifactSchema);
  if (
    result.execution.execution_id !== scope.identity.execution_id ||
    result.evaluation_id !== scope.identity.evaluation_id
  ) {
    throw invalid();
  }
  await files.add(`${prefix}/report-state.json`, undefined, true);
};

/** Retains the current result revision, if one was published, and returns its manifest. */
export const captureResultRevision = async (
  scope: CaptureScope,
  files: Files,
): Promise<ResultManifest | null> => {
  const pointer = scope.group
    ? await files.source.read('results/current.json', true)
    : await files.add('results/current.json', undefined, true);
  if (!pointer) {
    return null;
  }
  const current = currentRevisionSchema.parse(parseJson(pointer.toString('utf8')));
  const prefix = `results/revisions/${current.revision}`;
  const manifest = await readManifest(scope, files, `${prefix}/manifest.json`);
  if (
    manifest.revision !== current.revision ||
    manifest.execution_id !== scope.identity.execution_id
  ) {
    throw invalid();
  }
  if (scope.groupTrial) {
    await retainMemberTrace(files, prefix, { manifest, trialId: scope.groupTrial.trial_id });
    return manifest;
  }
  await retainReport(scope, files, { prefix, manifest });
  return manifest;
};
