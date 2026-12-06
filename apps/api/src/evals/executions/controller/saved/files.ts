import type { z } from 'zod';
import { objectChunkSchema, parseJson } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../../database/connection.ts';
import type { checkpointFileSchema, controllerActionClaimSchema } from '@malm/eval-contracts';
import { capturePrefix } from '../../../execution-workers/evidence/allocation.ts';
import { grantControllerSavedTransfer, recoverControllerSavedTransfer } from '../actions/saved.ts';
import { stageCapturedFiles, uploadCapturedFile } from '../capture/transfers.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;

/**
 * Fresh transfers need the live owner and lease. A recovered original output is charged
 * under its own review's sealed invocation fingerprint instead.
 */
export type SavedTransferAuthorization =
  | { kind: 'fresh'; trial?: string }
  | { kind: 'recovered-original'; trial: string; invocation: string };

const grantFor = (pool: Database, scope: Scope, authorization: SavedTransferAuthorization) => {
  if (authorization.kind === 'recovered-original') {
    return (bytes: number, operations: number) =>
      recoverControllerSavedTransfer(
        pool,
        scope,
        authorization.trial,
        authorization.invocation,
        bytes,
        operations,
      );
  }
  return (bytes: number, operations: number) =>
    grantControllerSavedTransfer(pool, scope, authorization.trial, bytes, operations);
};

/** Reuse the native verifier with real hash-checked storage reads and durable transfer charges. */
export const controllerSavedStore = (
  pool: Database,
  store: ObjectStore,
  bucket: string,
  scope: Scope,
  files: z.infer<typeof checkpointFileSchema>[],
  authorization: SavedTransferAuthorization,
) => {
  const prefix =
    capturePrefix({
      org_id: scope.org_id,
      evaluation_id: scope.evaluation_id,
      id: scope.execution_id,
    }) + '/objects/';
  const inventory = new Map(files.map((file) => [prefix + file.sha256, file]));
  const grant = grantFor(pool, scope, authorization);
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
      maximum = 262144,
      signal?: AbortSignal,
    ): Promise<z.infer<S>> => {
      const file = check(reference);
      if (file.bytes > maximum) {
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
  pool: Database,
  scope: Scope,
  staging: string | undefined,
  authorization: SavedTransferAuthorization,
) => ({
  prefix: capturePrefix({
    org_id: scope.org_id,
    evaluation_id: scope.evaluation_id,
    id: scope.execution_id,
  }),
  staging: 'saved/' + scope.request_id + (staging ? '/' + staging : ''),
  grant: grantFor(pool, scope, authorization),
});
export const stageControllerSavedFiles = (
  pool: Database,
  store: ObjectStore,
  bucket: string,
  scope: Scope,
  directory: string,
  files: z.infer<typeof checkpointFileSchema>[],
  signal: AbortSignal,
  authorization: SavedTransferAuthorization,
) =>
  stageCapturedFiles(
    store,
    bucket,
    transfer(pool, scope, undefined, authorization),
    directory,
    files,
    signal,
  );
export const uploadControllerSavedFile = (
  pool: Database,
  store: ObjectStore,
  bucket: string,
  scope: Scope,
  directory: string,
  file: z.infer<typeof checkpointFileSchema>,
  signal: AbortSignal,
  staging: string | undefined,
  authorization: SavedTransferAuthorization,
) =>
  uploadCapturedFile(
    store,
    bucket,
    transfer(pool, scope, staging, authorization),
    directory,
    file,
    signal,
  );
