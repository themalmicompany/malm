import { dirname, join } from 'node:path';
import { readEvidenceJson } from '../utils/read-evidence-file.ts';
import { harborEvidenceLayout } from './evidence-layout.ts';
import { harborResultSchema } from './schemas/result.schema.ts';
import { harborArtifactManifestSchema } from './schemas/artifact-manifest.schema.ts';
import { harborTrajectorySchema } from './schemas/trajectory.schema.ts';

export const readHarborEvidence = async (
  executionDirectory: string,
  trialPath: string,
  active: boolean,
) => {
  const resultPath = join(trialPath, harborEvidenceLayout.result);
  const [result, taskTrajectory, taskArtifacts, debriefArtifacts] = await Promise.all([
    readEvidenceJson(executionDirectory, resultPath, harborResultSchema, active),
    readEvidenceJson(
      executionDirectory,
      join(trialPath, harborEvidenceLayout.taskTrajectory),
      harborTrajectorySchema,
      active,
    ),
    readEvidenceJson(
      executionDirectory,
      join(trialPath, harborEvidenceLayout.taskArtifacts),
      harborArtifactManifestSchema,
      active,
    ),
    readEvidenceJson(
      executionDirectory,
      join(trialPath, harborEvidenceLayout.debriefArtifacts),
      harborArtifactManifestSchema,
      active,
    ),
  ]);
  return {
    result,
    taskTrajectory,
    taskArtifacts,
    debriefArtifacts,
    references: Object.fromEntries(
      Object.entries(harborEvidenceLayout).map(([name, path]) => [name, join(trialPath, path)]),
    ),
    coverage: {
      taskArtifacts:
        taskArtifacts.status === 'available' &&
        taskArtifacts.data.some((entry) => entry.status === 'failed' || entry.status === 'skipped')
          ? 'partial'
          : taskArtifacts.status,
      debriefArtifacts:
        debriefArtifacts.status === 'available' &&
        debriefArtifacts.data.some(
          (entry) => entry.status === 'failed' || entry.status === 'skipped',
        )
          ? 'partial'
          : debriefArtifacts.status,
    },
  };
};

export const readHarborTrajectory = async (
  executionDirectory: string,
  path: string,
  active = false,
) => {
  const source = await readEvidenceJson(executionDirectory, path, harborTrajectorySchema, active);
  if (source.status !== 'available') {
    return source;
  }
  return {
    ...source,
    data: {
      ...source.data,
      steps: source.data.steps.map((step, index) => ({
        ...step,
        reference: { path, pointer: `/steps/${String(index)}` },
      })),
    },
  };
};

/** Manifest destinations are relative to the step, not to the manifest directory. */
export const harborArtifactPath = (manifestPath: string, destination: string): string =>
  join(dirname(dirname(manifestPath)), destination);
