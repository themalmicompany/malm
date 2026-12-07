import { Redis } from 'ioredis';
import { assertRestrictedRole, type Database } from '../../../database/connection.ts';
import { readModelRuntimeConfig } from './config.ts';
import { createModelGateway } from '../gateway.ts';
import { createModelBudgetCleanup } from '../budget.ts';
import { requireModelRedis } from '../redis.ts';
import type { createOperationTelemetry } from '../../../observability/operations.ts';
import { syncPrices, type PriceSyncMode } from '../prices.ts';
import { redisUpMetric } from './redis-readiness.ts';
import { safeErrorCause } from './error-cause.ts';
export const startModelRuntime = async (
  pool: Database,
  redisUrl: string,
  filename?: string,
  observations?: ReturnType<typeof createOperationTelemetry>,
  controllerPool?: Database,
  priceSync: PriceSyncMode = 'online',
) => {
  const config = await readModelRuntimeConfig(filename);
  if (!config) {
    return null;
  }
  let connection: Redis | undefined;
  try {
    if (controllerPool) {
      await assertRestrictedRole(controllerPool, 'malm_gateway');
    }
    const redis = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      commandTimeout: 1000,
      connectTimeout: 1000,
    });
    connection = redis;
    redis.on('error', () => {});
    await redis.connect();
    await requireModelRedis(redis);
    const gateway = createModelGateway(pool, redis, config, observations, controllerPool);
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
    let cleanupTimer: ReturnType<typeof setInterval> | undefined;
    let cleaning: Promise<void> | undefined;
    if (controllerPool) {
      const cleanup = createModelBudgetCleanup(controllerPool, redis);
      const tick = () => {
        cleaning ??= cleanup()
          .catch((error: unknown) => {
            console.error(
              JSON.stringify({ event: 'model_budget_cleanup_failed', ...safeErrorCause(error) }),
            );
          })
          .finally(() => {
            cleaning = undefined;
          });
      };
      cleanupTimer = setInterval(tick, 30000);
      tick();
    }
    return {
      gateway,
      redisUp: () => redisUpMetric(redis),
      close: async () => {
        clearInterval(cleanupTimer);
        clearInterval(priceTimer);
        await syncing;
        await cleaning;
        try {
          await redis.quit();
        } finally {
          redis.disconnect();
        }
      },
    };
  } catch {
    connection?.disconnect();
    throw new Error('Private model gateway startup failed.');
  }
};
