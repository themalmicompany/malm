import type { z } from 'zod';
import { parseJson, ApiError } from '@malm/contracts';
import { inputPathSchema } from '@malm/eval-contracts';
import type {
  Grade,
  TrialRecord,
  EvalConfig,
  workerCheckpointSchema,
  checkpointFileSchema,
} from '@malm/eval-contracts';
import type { ObjectStore } from '@malm/object-storage';
import { retainedGradingChunkSchema } from './frozen-checks.schema.ts';

export const invalid = () =>
  new ApiError(
    409,
    'TRIAL_CHECKPOINT_GRADE_INVALID',
    'Retained grading does not match its frozen trial evidence.',
  );
export const decodeJson = (bytes: Buffer) => {
  try {
    return parseJson(bytes.toString('utf8'));
  } catch {
    throw invalid();
  }
};

export type RetainedManifest = Pick<
  z.infer<typeof workerCheckpointSchema>,
  'files' | 'config_sha256' | 'input_sha256'
>;

/** Reads retained files only through the checkpoint manifest, each capped at 1 MiB. */
export const retainedReader = (options: {
  store: ObjectStore;
  bucket: string;
  prefix: string;
  manifest: RetainedManifest;
  signal: AbortSignal;
}) => {
  const { store, bucket, prefix, manifest, signal } = options;
  const fileAt = (path: string, sha256?: string, bytes?: number) => {
    if (!inputPathSchema.safeParse(path).success) {
      throw invalid();
    }
    const file = manifest.files.find((item) => item.path === path);
    if (
      !file ||
      (sha256 !== undefined && file.sha256 !== sha256) ||
      (bytes !== undefined && file.bytes !== bytes)
    ) {
      throw invalid();
    }
    return file;
  };
  const verified = new Set<string>();
  const verifyFile = async (file: z.infer<typeof checkpointFileSchema>) => {
    const key = `${prefix}/objects/${file.sha256}`,
      identity = `${file.sha256}:${String(file.bytes)}`;
    if (!verified.has(identity)) {
      await store.verify({ bucket, key, ...file }, signal);
      verified.add(identity);
    }
    return key;
  };
  const read = async <T extends z.ZodType>(path: string, schema: T, sha256?: string) => {
    const file = fileAt(path, sha256);
    if (file.bytes > 1024 ** 2) {
      throw invalid();
    }
    const key = await verifyFile(file);
    return store.readJson({ bucket, key }, schema, { maxBytes: 1024 ** 2, signal });
  };
  const stream = (file: z.infer<typeof checkpointFileSchema>) =>
    store.readVerified({ bucket, key: `${prefix}/objects/${file.sha256}`, ...file }, signal);
  const sourceBytes = async (path: string) => {
    const file = fileAt(path);
    if (file.bytes > 1024 ** 2) {
      throw invalid();
    }
    const chunks = await stream(file);
    const parts: Buffer[] = [];
    let bytes = 0;
    for await (const value of chunks) {
      const chunk = retainedGradingChunkSchema.parse(value);
      bytes += chunk.byteLength;
      if (bytes > 1024 ** 2) {
        chunks.destroy();
        throw invalid();
      }
      parts.push(Buffer.from(chunk));
    }
    return Buffer.concat(parts);
  };
  return { manifest, fileAt, verifyFile, read, stream, sourceBytes };
};
export type RetainedReader = ReturnType<typeof retainedReader>;

/** What every grading step needs once the grade, trial and scenario agree. */
export type RetainedGrading = {
  reader: RetainedReader;
  org_id: string;
  grade: Grade;
  basis: NonNullable<Grade['basis']>;
  trial: TrialRecord;
  scenario: EvalConfig['scenarios'][number];
};
