import type { Readable } from 'node:stream';
import type { z } from 'zod';
import type { dependencyOperationSchema } from './operations.schema.ts';

type Operation = z.infer<typeof dependencyOperationSchema>;
/** Dependency telemetry hooks: time operations and streams, and expose Prometheus text. */
export type OperationTelemetry = {
  start(operation: Operation): {
    finish(error?: Error, aborted?: boolean): void;
    watch<T extends Readable>(body: T): T;
  };
  run<T>(operation: Operation, work: () => Promise<T>): Promise<T>;
  stream<T extends Readable>(operation: Operation, work: () => Promise<T>): Promise<T>;
  metrics(): string;
};
