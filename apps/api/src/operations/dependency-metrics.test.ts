import { afterEach, expect, test, vi } from 'vitest';
import { postgresUpMetric } from './dependency-metrics.ts';

afterEach(() => {
  vi.useRealTimers();
});

test('reports PostgreSQL reachable when the check succeeds', async () => {
  expect(await postgresUpMetric(() => Promise.resolve({ rows: [] }))).toStrictEqual(
    '# TYPE malm_postgres_up gauge\nmalm_postgres_up 1\n',
  );
});

test('reports PostgreSQL unreachable when the check fails', async () => {
  expect(
    await postgresUpMetric(() => Promise.reject(new Error('connection refused'))),
  ).toStrictEqual('# TYPE malm_postgres_up gauge\nmalm_postgres_up 0\n');
});

test('reports PostgreSQL unreachable when the check times out', async () => {
  vi.useFakeTimers();
  const metric = postgresUpMetric(() => new Promise(() => {}), 2000);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await metric).toStrictEqual('# TYPE malm_postgres_up gauge\nmalm_postgres_up 0\n');
});
