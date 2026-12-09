import type { z } from 'zod';
import type { Readable } from 'node:stream';
import { isJsonObject, type parseJson } from '@malm/contracts';
import { judgeEvidenceManifestSchema } from '@malm/eval-contracts';
import type {
  Grade,
  TrialRecord,
  JudgeEvidenceManifest,
  judgeCitationSchema,
} from '@malm/eval-contracts';
import { retainedGradingChunkSchema, retainedGradingIdSchema } from './frozen-checks.schema.ts';
import { decodeJson, invalid, type RetainedReader } from './retained.ts';

export type RetainedSnapshot = { snapshot: JudgeEvidenceManifest; directory: string };

const isSnapshotDirectory = (directory: string, trialId: string) => {
  const [root, trial, reviewId, leaf, ...rest] = directory.split('/');
  return (
    rest.length === 0 &&
    root === 'judgments' &&
    trial === trialId &&
    retainedGradingIdSchema.safeParse(reviewId).success &&
    leaf === 'evidence'
  );
};

/** Reads the frozen evidence manifest and verifies every available source it lists. */
export const verifySnapshot = async (
  reader: RetainedReader,
  evidence: NonNullable<NonNullable<Grade['basis']>['evidence']>,
  scope: { execution_id: string; trial: TrialRecord },
): Promise<RetainedSnapshot> => {
  const directory = evidence.path;
  if (!isSnapshotDirectory(directory, scope.trial.trial_id)) {
    throw invalid();
  }
  const snapshot = await reader.read(
    `${directory}/manifest.json`,
    judgeEvidenceManifestSchema,
    evidence.sha256,
  );
  if (snapshot.execution_id !== scope.execution_id || snapshot.trial_id !== scope.trial.trial_id) {
    throw invalid();
  }
  for (const source of snapshot.sources) {
    if (source.status !== 'available') {
      continue;
    }
    const file = reader.fileAt(`${directory}/${source.path}`, source.sha256, source.bytes);
    await reader.verifyFile(file);
  }
  return { snapshot, directory };
};

const countLines = async (stream: Readable) => {
  let count = 0,
    bytes = 0,
    last: number | undefined;
  for await (const value of stream) {
    const chunk = retainedGradingChunkSchema.parse(value);
    bytes += chunk.byteLength;
    if (chunk.byteLength) {
      last = chunk.at(-1);
    }
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, at + 1)) {
      count++;
    }
  }
  return bytes > 0 && last !== 10 ? count + 1 : count;
};

const pointerStep = (value: ReturnType<typeof parseJson>, part: string) => {
  const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
  if (Array.isArray(value)) {
    return /^(?:0|[1-9]\d*)$/u.test(key) ? value[Number(key)] : undefined;
  }
  return isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
};

const isPointer = (pointer: string) =>
  (pointer === '' || pointer.startsWith('/')) && !/~(?:[^01]|$)/u.test(pointer);

const citedSource = (ref: z.infer<typeof judgeCitationSchema>, snapshot: JudgeEvidenceManifest) => {
  const source = snapshot.sources.find((item) => item.source_id === ref.source_id);
  if (!source || source.status !== 'available') {
    throw invalid();
  }
  if (ref.line !== null && source.format === 'binary') {
    throw invalid();
  }
  if (ref.pointer !== null && (source.format !== 'json' || !isPointer(ref.pointer))) {
    throw invalid();
  }
  return source;
};

/** A review citation must name an available source and resolve to a real line or JSON value. */
export const verifyCitation = async (
  reader: RetainedReader,
  ref: z.infer<typeof judgeCitationSchema>,
  scope: RetainedSnapshot & { budget: { remaining: number } },
) => {
  if (scope.budget.remaining-- <= 0) {
    throw invalid();
  }
  const path = `${scope.directory}/${citedSource(ref, scope.snapshot).path}`;
  if (ref.line !== null) {
    const count = await countLines(await reader.stream(reader.fileAt(path)));
    if (ref.line > count) {
      throw invalid();
    }
  }
  if (ref.pointer !== null) {
    let value = decodeJson(await reader.sourceBytes(path));
    for (const part of ref.pointer === '' ? [] : ref.pointer.slice(1).split('/')) {
      const next = pointerStep(value, part);
      if (next === undefined) {
        throw invalid();
      }
      value = next;
    }
  }
};
