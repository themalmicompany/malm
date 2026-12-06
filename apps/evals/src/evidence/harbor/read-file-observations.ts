import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { EvalRequirement } from '@malm/eval-contracts';
import type { FileObservation } from '../observations.schema.ts';
import { readArtifact, readEvidenceJson } from '../utils/read-evidence-file.ts';
import { harborArtifactManifestSchema } from './schemas/artifact-manifest.schema.ts';
import { harborArtifactPath } from './read-harbor-evidence.ts';

/** Never infer container-file absence from a missing host artifact. Collection may have failed. */
export const readFileObservations = async (
  directory: string,
  manifestPath: string,
  requirements: EvalRequirement[],
  workingDirectory: string,
  active: boolean,
): Promise<FileObservation[]> => {
  const manifest = await readEvidenceJson(
    directory,
    manifestPath,
    harborArtifactManifestSchema,
    active,
  );
  return Promise.all(
    requirements
      .filter((requirement) => requirement.kind === 'file')
      .map(async (requirement) => {
        const file: FileObservation = {
          path: requirement.path,
          exists: null,
          bytes: null,
          sha256: null,
          evidence: [{ path: manifestPath }],
          limitation:
            'The requested file was not verifiably collected. Its existence in the container is unknown.',
        };
        if (manifest.status !== 'available') {
          return file;
        }
        const requested = posix.resolve(workingDirectory, requirement.path);
        for (const [index, entry] of manifest.data.entries()) {
          if (entry.service && entry.service !== 'main') {
            continue;
          }
          const source = posix.resolve(workingDirectory, entry.source);
          const suffix = posix.relative(source, requested);
          const matches =
            source === requested ||
            (entry.type === 'directory' &&
              suffix !== '..' &&
              !suffix.startsWith('../') &&
              !posix.isAbsolute(suffix));
          if (!matches || entry.status !== 'ok' || !entry.destination) {
            continue;
          }
          const path = harborArtifactPath(manifestPath, posix.join(entry.destination, suffix));
          const artifact = await readArtifact(directory, path, active);
          if (artifact.status !== 'available') {
            continue;
          }
          return {
            ...file,
            exists: true,
            bytes: artifact.data.length,
            sha256: createHash('sha256').update(artifact.data).digest('hex'),
            limitation: null,
            evidence: [{ path: manifestPath, pointer: `/${String(index)}` }, { path }],
          };
        }
        return file;
      }),
  );
};
