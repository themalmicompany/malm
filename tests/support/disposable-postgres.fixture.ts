import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';

/** The loopback PostgreSQL cluster every database suite shares; suites skip when it is unset. */
export const dbUrl = process.env['MALM_TEST_DATABASE_URL'];

/** Roles are cluster-wide, so every suite on the cluster sets the same login password. */
const rolePassword = 'malm-test-only';

/**
 * Creates an empty database named for the suite on the cluster at MALM_TEST_DATABASE_URL and
 * drops it again on `drop`.
 */
export const createSuiteDatabase = async (suite: string) => {
  expect.assert(dbUrl, 'Set MALM_TEST_DATABASE_URL to a loopback PostgreSQL cluster.');
  expect(new URL(dbUrl).hostname).toBe('127.0.0.1');
  const name = `malm_${suite.replaceAll('-', '_')}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const server = openDatabase(dbUrl);
  try {
    await server.execute(sql`CREATE DATABASE ${sql.identifier(name)}`);
  } catch (error) {
    await server.$client.end();
    throw error;
  }
  const target = new URL(dbUrl);
  target.pathname = `/${name}`;
  return {
    url: target.toString(),
    drop: async () => {
      try {
        await server.execute(sql`DROP DATABASE ${sql.identifier(name)} WITH (FORCE)`);
      } finally {
        await server.$client.end();
      }
    },
  };
};

export type SuiteDatabase = Awaited<ReturnType<typeof createSuiteDatabase>>;

/**
 * Creates a database for the suite, migrates it (twice, to cover the replay path) and opens one
 * pool per runtime role.
 */
export const openDisposablePostgres = async (suite: string) => {
  const created = await createSuiteDatabase(suite);
  const { url } = created;
  const admin = openDatabase(url);
  const pools: Database[] = [admin];
  try {
    expect((await admin.execute(sql`SELECT to_regnamespace('malm') AS schema`)).rows).toStrictEqual(
      [{ schema: null }],
    );
    await ensureApiRole(admin);
    await migrate(url);
    await migrate(url);
  } catch (error) {
    // The caller never receives close() on this path, so end the pool and drop the database here.
    await admin.$client.end();
    await created.drop();
    throw error;
  }
  return {
    url,
    admin,
    /** Enables login for a migrated role and opens a pool as that role. */
    connect: async (role: 'malm_api' | 'malm_controller' | 'malm_gateway' | 'malm_operator') => {
      await enableRoleLogin(role);
      const connection = new URL(url);
      connection.username = role;
      connection.password = rolePassword;
      const pool = openDatabase(connection.toString());
      pools.push(pool);
      return pool;
    },
    close: async () => {
      const settled = await Promise.allSettled(pools.map((pool) => pool.$client.end()));
      await created.drop();
      expect(settled.filter((result) => result.status === 'rejected')).toStrictEqual([]);
    },
  };
};

/**
 * Roles are cluster-wide and PostgreSQL fails concurrent ALTER ROLE on the same role with
 * "tuple concurrently updated", so parallel suites serialize it on an advisory lock. Advisory
 * locks are scoped to one database, so the lock is taken in the shared cluster database.
 */
const enableRoleLogin = async (role: string) => {
  expect.assert(dbUrl);
  const cluster = openDatabase(dbUrl);
  try {
    await cluster.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('malm-test-role-login'))`);
      await tx.execute(
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD ${sql.raw(`'${rolePassword}'`)}`,
      );
    });
  } finally {
    await cluster.$client.end();
  }
};

/** `malm_api` is created outside the migrations, and another suite may have created it already. */
export const ensureApiRole = (database: Database) =>
  database.execute(
    sql`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'malm_api') THEN CREATE ROLE malm_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
  );

const cliEntry =
  process.env['MALM_TEST_CLI_ENTRY'] ??
  fileURLToPath(new URL('../../apps/cli/dist/index.js', import.meta.url));

/** Runs the built CLI in JSON mode against a loopback API; never rejects. A killed run reports its signal. */
export const runCli = (
  origin: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; timeout?: number },
) =>
  new Promise<{ code: number | NodeJS.Signals; stdout: string; stderr: string }>((complete) => {
    execFile(
      process.execPath,
      [cliEntry, '--json', '--api-origin', origin, '--allow-loopback-http', ...args],
      { env: options.env, cwd: options.cwd, timeout: options.timeout ?? 30000 },
      (error, stdout, stderr) => {
        complete({
          code: error ? (error.signal ?? (typeof error.code === 'number' ? error.code : 1)) : 0,
          stdout,
          stderr,
        });
      },
    );
  });
