import type { Redis } from 'ioredis';
import {
  modelRedisPersistenceSchema,
  modelRedisEpochSchema,
  redisConfigValuesSchema,
  modelRedisServerTimeSchema,
  modelRedisUptimeSchema,
} from './gateway.schema.ts';
import { ModelError } from './limits.ts';
export const requireModelRedis = async (redis: Redis, expectedEpoch?: string) => {
  try {
    const values = redisConfigValuesSchema.parse(
      await redis.call(
        'CONFIG',
        'GET',
        'appendonly',
        'appendfsync',
        'maxmemory',
        'maxmemory-policy',
      ),
    );
    const entries = [];
    for (let i = 0; i < values.length; i += 2) {
      entries.push([values[i], values[i + 1]]);
    }
    modelRedisPersistenceSchema.parse(Object.fromEntries(entries));
    const info = await redis.info('server');
    const epoch = modelRedisEpochSchema.parse(
      info
        .split(/\r?\n/u)
        .find((line) => line.startsWith('run_id:'))
        ?.slice(7),
    );
    if (expectedEpoch !== undefined && epoch !== expectedEpoch) {
      throw new Error();
    }
    return epoch;
  } catch {
    throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
  }
};

/**
 * Whether a grant was issued after Redis booted, failing closed near the boot. Redis truncates
 * its start time and uptime to whole seconds, so `server time - uptime` can fall up to a second
 * before the boot; add that second, plus 0.1 s for the coarse clock behind `time()`, which can
 * record the start a tick early. Redis and PostgreSQL share the product host clock.
 */
export const issuedAfterRedisBoot = (
  issuedAt: number,
  serverTimeUsec: number,
  uptimeSeconds: number,
) => issuedAt > (serverTimeUsec - uptimeSeconds * 1_000_000 + 1_100_000) / 1_000_000;

/** A pending SQL snapshot cannot refill an older credential after Redis restart or data loss. */
export const requireFreshControllerModelGrant = async (redis: Redis, issuedAt: number) => {
  try {
    const info = await redis.info('server');
    const uptime = modelRedisUptimeSchema.parse(
      info
        .split(/\r?\n/u)
        .find((line) => line.startsWith('uptime_in_seconds:'))
        ?.slice('uptime_in_seconds:'.length),
    );
    const time = modelRedisServerTimeSchema.parse(
      info
        .split(/\r?\n/u)
        .find((line) => line.startsWith('server_time_usec:'))
        ?.slice('server_time_usec:'.length),
    );
    if (!issuedAfterRedisBoot(issuedAt, time, uptime)) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    return modelRedisEpochSchema.parse(
      info
        .split(/\r?\n/u)
        .find((line) => line.startsWith('run_id:'))
        ?.slice(7),
    );
  } catch {
    throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
  }
};
