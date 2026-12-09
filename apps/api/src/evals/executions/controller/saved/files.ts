import type { z } from 'zod';
import { objectChunkSchema, parseJson } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../../database/connection.ts';
import type { checkpointFileSchema, controllerActionClaimSchema } from '@malm/eval-contracts';
import { capturePrefix } from '../../../execution-workers/evidence/allocation.ts';
import {
  grantControllerSavedTransfer,
  recoverControllerSavedTransfer,
} from '../actions/saved-grade.ts';
import { stageCapturedFiles, uploadCapturedFile } from '../capture/transfers.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
/** The saved action's database, storage and claim; the controller run context satisfies it. */
type SavedStorage = {
  pool: Database;
  store: ObjectStore;
  config: { S3_BUCKET: string };
  scope: Scope;
};
type CheckpointFile = z.infer<typeof checkpointFileSchema>;

/**
 * Fresh transfers need the live owner and lease. A recovered original output is charged
 * under its own review's sealed invocation fingerprint instead.
 */
export type SavedTransferAuthorization =
  | { kind: 'fresh'; trial?: string }
  | { kind: 'recovered-original'; trial: string; invocation: string };

const grantFor = ({ pool, scope }: SavedStorage, authorization: SavedTransferAuthorization) => {
  if (authorization.kind === 'recovered-original') {
    return (bytes: number, operations: number) =>
      recoverControllerSavedTransfer(
        pool,
        { scope, trial: authorization.trial },
        { invocation: authorization.invocation, bytes, operations },
      );
  }
  return (bytes: number, operations: number) =>
    grantControllerSavedTransfer(
      pool,
      { scope, trial: authorization.trial },
      { bytes, operations },
    );
};

/** Reuse the native verifier with real hash-checked storage reads and durable transfer charges. */
export const controllerSavedStore = (
  storage: SavedStorage,
  pinned: { files: CheckpointFile[]; authorization: SavedTransferAuthorization },
) => {
  const { store, scope } = storage;
  const bucket = storage.config.S3_BUCKET;
  const prefix =
    capturePrefix({
      org_id: scope.org_id,
      evaluation_id: scope.evaluation_id,
      id: scope.execution_id,
    }) + '/objects/';
  const inventory = new Map(pinned.files.map((file) => [prefix + file.sha256, file]));
  const grant = grantFor(storage, pinned.authorization);
  const check = (reference: { bucket: string; key: string }) => {
    const file = inventory.get(reference.key);
    if (reference.bucket !== bucket || !file) {
      throw new Error('Saved grading may only read its pinned evidence inventory.');
    }
    return file;
  };
  const protectedStore: ObjectStore = {
    ...store,
    verify: async (reference, signal) => {
      const file = check(reference);
      if (reference.bytes !== file.bytes || reference.sha256 !== file.sha256) {
        throw new Error('Saved verification changed its source inventory.');
      }
      await grant(file.bytes, 1);
      return store.verify(reference, signal);
    },
    readVerified: async (reference, signal) => {
      const file = check(reference);
      if (reference.bytes !== file.bytes || reference.sha256 !== file.sha256) {
        throw new Error('Saved read changed its source inventory.');
      }
      await grant(file.bytes, 1);
      return store.readVerified(reference, signal);
    },
    readJson: async <S extends z.ZodType>(
      reference: Parameters<ObjectStore['readJson']>[0],
      schema: S,
      options: Parameters<ObjectStore['readJson']>[2] = {},
    ): Promise<z.infer<S>> => {
      const { maxBytes = 262144, signal } = options;
      const file = check(reference);
      if (file.bytes > maxBytes) {
        throw new Error('Saved metadata exceeds its pinned read bound.');
      }
      await grant(file.bytes, 1);
      const source = await store.readVerified({ bucket, key: reference.key, ...file }, signal);
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const part of source) {
          const bytes = Buffer.from(objectChunkSchema.parse(part));
          size += bytes.length;
          if (size > file.bytes) {
            throw new Error('Saved metadata bytes changed.');
          }
          chunks.push(bytes);
        }
        if (size !== file.bytes) {
          throw new Error('Saved metadata was truncated.');
        }
        return schema.parse(parseJson(Buffer.concat(chunks).toString('utf8')));
      } finally {
        source.destroy();
      }
    },
  };
  return protectedStore;
};

const transfer = (
  storage: SavedStorage,
  target: { staging: string | undefined; authorization: SavedTransferAuthorization },
) => ({
  prefix: capturePrefix({
    org_id: storage.scope.org_id,
    evaluation_id: storage.scope.evaluation_id,
    id: storage.scope.execution_id,
  }),
  staging: 'saved/' + storage.scope.request_id + (target.staging ? '/' + target.staging : ''),
  grant: grantFor(storage, target.authorization),
});
export const stageControllerSavedFiles = (
  storage: SavedStorage,
  target: { directory: string; files: CheckpointFile[]; authorization: SavedTransferAuthorization },
  signal: AbortSignal,
) =>
  stageCapturedFiles(
    storage.store,
    storage.config.S3_BUCKET,
    transfer(storage, { staging: undefined, authorization: target.authorization }),
    target.directory,
    target.files,
    signal,
  );
export const uploadControllerSavedFile = (
  storage: SavedStorage,
  target: {
    directory: string;
    file: CheckpointFile;
    staging: string | undefined;
    authorization: SavedTransferAuthorization;
  },
  signal: AbortSignal,
) =>
  uploadCapturedFile(
    storage.store,
    storage.config.S3_BUCKET,
    transfer(storage, target),
    target.directory,
    target.file,
    signal,
  );
