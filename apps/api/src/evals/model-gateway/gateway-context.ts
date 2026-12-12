import type { Readable } from 'node:stream';
import type { z } from 'zod';
import type { modelConfigSchema } from '@malm/eval-contracts';
import type { OperationTelemetry } from '@malm/contracts';
import type { Database } from '../../database/connection.ts';
import type { ModelError } from './limits.ts';
import type { beginModelCall } from './metering.ts';

/** What every gateway call reads: the parsed config, the pools and the optional telemetry. */
export type GatewayContext = {
  config: z.infer<typeof modelConfigSchema>;
  pool: Database;
  controllerPool: Database | undefined;
  observations: OperationTelemetry | undefined;
};

type FinishCall = Awaited<ReturnType<typeof beginModelCall>>;

/**
 * End a failed call: record an empty usage row for a call already begun, close
 * the caller's body, report the classified failure and return it to throw.
 */
export const settleFailedCall = async (
  call: {
    finishCall: FinishCall | undefined;
    source: Readable;
    observation: ReturnType<OperationTelemetry['start']> | undefined;
  },
  classify: () => ModelError,
): Promise<ModelError> => {
  if (call.finishCall) {
    await call.finishCall({ usage: null, model: null, tier: null }).catch(() => {
      console.error(JSON.stringify({ event: 'model_usage_capture_failed' }));
    });
  }
  call.source.destroy();
  const failure = classify();
  call.observation?.finish(failure);
  return failure;
};
