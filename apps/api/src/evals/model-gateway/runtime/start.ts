import { assertRestrictedRole, type Database } from '../../../database/connection.ts';
import { readModelRuntimeConfig } from './config.ts';
import { createModelGateway } from '../gateway.ts';
import type { createOperationTelemetry } from '../../../observability/operations.ts';
import { syncPrices, type PriceSyncMode } from '../prices.ts';
export const startModelRuntime = async (
  pool: Database,
  options: {
    filename?: string | undefined;
    observations?: ReturnType<typeof createOperationTelemetry> | undefined;
    controllerPool?: Database | undefined;
    priceSync?: PriceSyncMode | undefined;
  } = {},
) => {
  const { filename, observations, controllerPool, priceSync = 'online' } = options;
  const config = await readModelRuntimeConfig(filename);
  if (!config) {
    return null;
  }
  try {
    if (controllerPool) {
      await assertRestrictedRole(controllerPool, 'malm_gateway');
    }
    const gateway = createModelGateway(pool, config, { observations, controllerPool });
    let syncing: Promise<void> | undefined;
    const sync = () => {
      syncing ??= syncPrices(pool, { mode: priceSync })
        .then(() => {})
        .catch(() => {
          console.error(JSON.stringify({ event: 'model_price_sync_failed' }));
        })
        .finally(() => {
          syncing = undefined;
        });
    };
    const priceTimer = setInterval(sync, 24 * 60 * 60 * 1000);
    sync();
    return {
      gateway,
      close: async () => {
        clearInterval(priceTimer);
        await syncing;
      },
    };
  } catch {
    throw new Error('Private model gateway startup failed.');
  }
};
