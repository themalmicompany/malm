import { Pool } from 'pg';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

export type Database = NodePgDatabase & { $client: Pool };
export type Transaction = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];
export type DatabaseSession = NodePgDatabase;

/** Optional connection-session overrides; callers that need long-running work (migrations) disable timeouts with `0`. */
export type DatabaseOptions = {
  /**
   * Server-side statement timeout in milliseconds. `undefined` keeps the `5000` default;
   * `0` is falsy, so node-postgres omits `statement_timeout` from the startup packet and
   * independent server or URL settings stay in effect.
   */
  statementTimeout?: number;
  /**
   * Client-side query read timeout in milliseconds. `undefined` keeps the `7000` default;
   * `0` is falsy, so node-postgres arms no client read timer (no timeout).
   */
  queryTimeout?: number;
};

/** Each service supplies its own restricted role; shared setup does not share credentials. */
export const openDatabase = (connectionString: string, options: DatabaseOptions = {}): Database => {
  const pool = new Pool({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30000,
    statement_timeout: options.statementTimeout ?? 5000,
    query_timeout: options.queryTimeout ?? 7000,
  });
  pool.on('error', () => {
    console.error(JSON.stringify({ event: 'database_idle_connection_lost' }));
  });
  const db = drizzle(pool);
  // Pinned Drizzle acquires before BEGIN's try/finally; pin here so a failed BEGIN cannot leak a connection.
  db.transaction = (work, config) =>
    withDatabaseSession(db, (session) => session.transaction(work, config));
  return db;
};

/** Pin session locks and transactions to one connection; discard it on any failed lifecycle. */
export const withDatabaseSession = async <T>(
  db: Database,
  work: (session: DatabaseSession) => Promise<T>,
  onFailure?: (error: Error) => void,
): Promise<T> => {
  const connection = await db.$client.connect();
  let discard = true;
  let failure: Error | undefined;
  // Checked-out clients emit errors themselves; the pool owns only idle-client errors.
  const failed = (error: Error) => {
    failure ??= error;
    onFailure?.(error);
  };
  connection.on('error', failed);
  try {
    const value = await work(drizzle(connection));
    if (failure) {
      throw failure;
    }
    discard = false;
    return value;
  } finally {
    connection.release(discard);
    connection.removeListener('error', failed);
  }
};

/** The pool is not connected as its service's dedicated restricted role. */
export class RestrictedRoleError extends Error {
  constructor(role: string) {
    super(`This service requires its restricted database role (${role}).`);
    this.name = 'RestrictedRoleError';
  }
}

/** The pool must connect as exactly `role`, with no superuser, bypass, create or inherited privileges. */
export const assertRestrictedRole = async (pool: Database, role: string) => {
  const result = await pool.execute(
    sql`SELECT current_user = ${role}::text AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = pg_roles.oid) AS safe FROM pg_roles WHERE rolname = current_user`,
  );
  if (result.rows[0]?.['safe'] !== true) {
    throw new RestrictedRoleError(role);
  }
};
