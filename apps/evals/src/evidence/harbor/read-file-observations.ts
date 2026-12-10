import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { posix } from 'node:path';
import type { EvalRequirement } from '@malm/eval-contracts';
import type { FileObservation } from '../observations.schema.ts';
import {
  readArtifact,
  readEvidenceJson,
  resolveEvidencePath,
  type EvidenceSource,
} from '../utils/read-evidence-file.ts';
import {
  harborArtifactManifestSchema,
  harborSkippedEntriesSchema,
} from './schemas/artifact-manifest.schema.ts';
import { harborArtifactPath } from './read-harbor-evidence.ts';

/**
 * The file is missing from a host directory copy that exists; pending or unreadable reads are not
 * absence, and neither is a path at or under an entry the download skipped (a symlink may lead to it).
 */
const absentFromCopy = async (
  directory: string,
  artifact: EvidenceSource<Buffer>,
  copy: string,
): Promise<boolean> => {
  if (artifact.status !== 'unavailable' || artifact.reason !== 'missing') {
    return false;
  }
  const suffix = posix.relative(copy, artifact.path);
  const skipped = await readEvidenceJson(
    directory,
    `${copy}.skipped.json`,
    harborSkippedEntriesSchema,
    false,
  );
  const hidden =
    skipped.status === 'available'
      ? skipped.data.some((entry) => suffix === entry || suffix.startsWith(`${entry}/`))
      : skipped.status !== 'unavailable' || skipped.reason !== 'missing';
  return (
    !hidden &&
    (await resolveEvidencePath(directory, copy)
      .then(stat)
      .then(
        (metadata) => metadata.isDirectory(),
        () => false,
      ))
  );
};

/**
 * A missing host artifact proves absence only inside a directory Harbor reports
 * as collected: its download tars the whole directory and fails on any partial
 * copy, so an `ok` entry holds every regular file, and the symlinks and special
 * files it skipped are listed beside the copy. Anything else stays unknown.
 */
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
        let absent: FileObservation | null = null;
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
            const copy = harborArtifactPath(manifestPath, entry.destination);
            if (await absentFromCopy(directory, artifact, copy)) {
              absent = {
                ...file,
                exists: false,
                limitation: null,
                evidence: [{ path: manifestPath, pointer: `/${String(index)}` }, { path: copy }],
              };
            }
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
        return absent ?? file;
      }),
  );
};
