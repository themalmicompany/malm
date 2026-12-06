import { expect, test } from 'vitest';
import { openDatabase } from './connection.ts';

// Port 1 never accepts a connection; the pool is only built here, never connected.
const url = 'postgresql://unused:unused@127.0.0.1:1/unused';

test('openDatabase keeps the service defaults and disables timeouts when overridden for migrations', () => {
  const service = openDatabase(url);
  const migration = openDatabase(url, { statementTimeout: 0, queryTimeout: 0 });

  // Every ordinary caller keeps the hard 5s statement / 7s query limits.
  expect(service.$client.options.statement_timeout).toBe(5000);
  expect(service.$client.options.query_timeout).toBe(7000);

  // The migration runner disables both so long DDL is not killed mid-flight.
  expect(migration.$client.options.statement_timeout).toBe(0);
  expect(migration.$client.options.query_timeout).toBe(0);
});
