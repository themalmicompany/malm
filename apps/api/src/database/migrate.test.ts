import { drizzle } from 'drizzle-orm/node-postgres';
import { expect, test, vi } from 'vitest';
import type { Database } from './connection.ts';

vi.mock('./connection.ts', () => ({ withDatabaseSession: vi.fn() }));
vi.mock('./client.ts', () => ({ openDatabase: vi.fn() }));

import { withDatabaseSession } from './connection.ts';
import { openDatabase } from './client.ts';
import { migrate } from './migrate.ts';

test('migrate opens the migration database with statement and query timeouts disabled', async () => {
  const db: Database = drizzle('postgresql://migration:unused@127.0.0.1:1/malm');
  const end = vi.spyOn(db.$client, 'end');
  vi.mocked(openDatabase).mockReturnValue(db);
  vi.mocked(withDatabaseSession).mockResolvedValue(undefined);

  await migrate('postgresql://migration:unused@127.0.0.1:1/malm');

  expect(openDatabase).toHaveBeenCalledWith('postgresql://migration:unused@127.0.0.1:1/malm', {
    statementTimeout: 0,
    queryTimeout: 0,
  });
  expect(end).toHaveBeenCalled();
});
