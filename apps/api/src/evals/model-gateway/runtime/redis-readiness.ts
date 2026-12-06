const redisUp = '# TYPE malm_redis_up gauge\nmalm_redis_up 1\n';
const redisDown = '# TYPE malm_redis_up gauge\nmalm_redis_up 0\n';

/**
 * Probe the gateway's existing connection, whose `commandTimeout` bounds the PING.
 * Collection never waits longer than that for Redis.
 */
export const redisUpMetric = async (redis: { ping: () => Promise<unknown> }) => {
  try {
    await redis.ping();
    return redisUp;
  } catch {
    return redisDown;
  }
};
