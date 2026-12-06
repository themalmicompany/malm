import type { Readable } from 'node:stream';
import { addAbortSignal } from 'node:stream';
import type { z } from 'zod';
import type { modelErrorCodeSchema } from './gateway.schema.ts';
import { modelChunkSchema } from './gateway.schema.ts';
export class ModelError extends Error {
  readonly code: z.infer<typeof modelErrorCodeSchema>;
  /** Set only for a definitive provider refusal; `message` is already sanitized. */
  readonly provider: { status: number; message: string } | undefined;
  constructor(
    code: z.infer<typeof modelErrorCodeSchema>,
    options?: ErrorOptions & { provider?: { status: number; message: string } },
  ) {
    super(code, options);
    this.code = code;
    this.provider = options?.provider;
  }
}
export const modelFailure = (signal: AbortSignal) =>
  new ModelError(
    signal.aborted
      ? signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
        ? 'MODEL_TIMEOUT'
        : 'MODEL_CANCELLED'
      : 'MODEL_UNAVAILABLE',
  );
export const readModelBody = async (body: Readable, signal: AbortSignal) => {
  addAbortSignal(signal, body);
  const chunks: Buffer[] = [];
  try {
    for await (const value of body) {
      const chunk = modelChunkSchema.parse(value);
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (error instanceof ModelError) {
      throw error;
    }
    throw modelFailure(signal);
  } finally {
    body.destroy();
  }
};
