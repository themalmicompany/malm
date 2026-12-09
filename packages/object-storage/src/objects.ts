import type { Readable } from 'node:stream';
import type { z } from 'zod';
import type { OperationTelemetry } from '@malm/contracts';
export { ObjectStoreError } from './object-stream.ts';
import type {
  objectReferenceSchema,
  objectStoreConfigSchema,
  verifiedObjectSchema,
} from './objects.schema.ts';
import { createObjectContext } from './object-context.ts';
import { readVerified, verify } from './object-reads.ts';
import { seal, writeStaging } from './object-writes.ts';
import { putJson, readJson } from './object-json.ts';
import { deleteObjects, deleteStaging, listPrefix } from './staged-objects.ts';

type Reference = z.infer<typeof objectReferenceSchema>;
type Verified = z.infer<typeof verifiedObjectSchema>;
/** JSON objects are capped at 256 KiB unless the caller sets a limit up to 2 MiB. */
export type JsonOptions = { maxBytes?: number | undefined; signal?: AbortSignal | undefined };
/** Backend storage capabilities; SDK clients and provider credentials are never part of this contract. */
export type ObjectStore = {
  writeStaging(input: Verified, source: Readable, signal?: AbortSignal): Promise<Verified>;
  verify(input: Verified, signal?: AbortSignal): Promise<Verified>;
  seal(input: Verified, stagingKey: string, signal?: AbortSignal): Promise<Verified>;
  deleteStaging(reference: Reference, signal?: AbortSignal): Promise<void>;
  putJson(
    reference: Reference,
    value: z.infer<ReturnType<typeof z.json>>,
    options?: JsonOptions,
  ): Promise<Verified>;
  readJson<T extends z.ZodType>(
    reference: Reference,
    schema: T,
    options?: JsonOptions,
  ): Promise<z.infer<T>>;
  readVerified(input: Verified, signal?: AbortSignal): Promise<Readable>;
  close(): void;
};

export const createObjectStore = (
  input: z.input<typeof objectStoreConfigSchema>,
  observations?: OperationTelemetry,
) => {
  const context = createObjectContext(input, observations);
  return {
    listPrefix: (input: { bucket: string; prefix: string }, caller?: AbortSignal) =>
      listPrefix(context, input, caller),
    deleteObjects: (input: { bucket: string; keys: readonly string[] }, caller?: AbortSignal) =>
      deleteObjects(context, input, caller),
    deleteStaging: (input: z.input<typeof objectReferenceSchema>, caller?: AbortSignal) =>
      deleteStaging(context, input, caller),
    writeStaging: (input: Verified, source: Readable, signal?: AbortSignal) =>
      writeStaging(context, input, { source, signal }),
    verify: (input: Verified, caller?: AbortSignal) => verify(context, input, { signal: caller }),
    seal: (input: Verified, stagingKey: string, signal?: AbortSignal) =>
      seal(context, input, { stagingKey, signal }),
    putJson: (
      reference: Reference,
      value: z.infer<ReturnType<typeof z.json>>,
      options?: JsonOptions,
    ) => putJson(context, { reference, value }, options),
    readJson: <T extends z.ZodType>(reference: Reference, schema: T, options?: JsonOptions) =>
      readJson(context, { reference, schema }, options),
    readVerified: (input: Verified, caller?: AbortSignal) =>
      readVerified(context, input, { signal: caller }),
    close: () => {
      context.client.destroy();
    },
  };
};
