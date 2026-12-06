import { expect, test } from 'vitest';
import { redisUpMetric } from './redis-readiness.ts';

test('reports Redis reachable when PING answers', async () => {
  expect(await redisUpMetric({ ping: () => Promise.resolve('PONG') })).toStrictEqual(
    '# TYPE malm_redis_up gauge\nmalm_redis_up 1\n',
  );
});

test('reports Redis unreachable when PING fails', async () => {
  expect(
    await redisUpMetric({ ping: () => Promise.reject(new Error('Connection is closed.')) }),
  ).toStrictEqual('# TYPE malm_redis_up gauge\nmalm_redis_up 0\n');
});
