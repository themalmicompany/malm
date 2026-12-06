import { readFile } from 'node:fs/promises';
import { parseJson } from '@malm/contracts';
import { harborArtifactManifestSchema } from '../harbor/schemas/artifact-manifest.schema.ts';

/** A failed export is a capture gap, not evidence that the candidate omitted a deliverable. */
export const artifactCaptureGaps = async (path: string, redact: (value: string) => string) => {
  try {
    const collection = harborArtifactManifestSchema.parse(parseJson(await readFile(path, 'utf8')));
    return collection
      .filter((entry) => entry.status !== 'ok')
      .map((entry) =>
        redact(
          `Artifact collection for ${entry.source}: ${entry.status}. Missing export does not establish file absence.`,
        ),
      );
  } catch {
    return ['The retained artifact collection manifest could not be interpreted.'];
  }
};
