import { afterAll, beforeAll, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { sql } from 'drizzle-orm';
import { openDatabase, type Database } from '../../../apps/api/src/database/connection.ts';
import { migrate } from '../../../apps/api/src/database/migrate.ts';
import { checkRuntimeRole } from '../../../apps/api/src/database/client.ts';
import type { ObjectStore } from '@malm/object-storage';
import type { analysisFixture } from './analysis.fixture.ts';
import {
  createSuiteDatabase,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
export let admin: Database, api: Database, controller: Database, model: Database, directory: string;
const connections: Database[] = [];
export let forwarded = 0;
export const provider = createServer((request, response) => {
  void (async () => {
    expect(request.headers.authorization).toBe('Bearer finite-fixture');
    await finished(request.resume());
    forwarded++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"id":"finite-fixture","output":[]}');
  })().catch((error: unknown) => {
    response.destroy(error instanceof Error ? error : new Error('Finite fixture failed.'));
  });
});

export const useAnalysisService = () => {
  beforeAll(async () => {
    suiteDatabase = await createSuiteDatabase('analysis');
    url = suiteDatabase.url;
    directory = await mkdtemp(join(tmpdir(), 'malm-analysis-sql-'));
    admin = openDatabase(url);
    connections.push(admin);
    const initialized = (await admin.execute(sql`SELECT to_regnamespace('malm') AS schema`))
      .rows[0]?.['schema'];
    expect([null, 'malm']).toContain(initialized);
    await admin.execute(
      sql`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
    );
    await migrate(url);
    await migrate(url);
    const connect = async (role: string) => {
      await admin.execute(
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD 'analysis-local-fixture'`,
      );
      const target = new URL(url);
      target.username = role;
      target.password = 'analysis-local-fixture';
      const pool = openDatabase(target.toString());
      connections.push(pool);
      return pool;
    };
    api = await connect('malm_api');
    controller = await connect('malm_controller');
    model = await connect('malm_gateway');
    await checkRuntimeRole(api);
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  }, 60000);
  afterAll(async () => {
    provider.closeAllConnections();
    await new Promise<void>((resolve) =>
      provider.close(() => {
        resolve();
      }),
    );
    await Promise.all(connections.map((pool) => pool.$client.end()));
    await suiteDatabase?.drop();
    if (directory) {
      await rm(directory, { recursive: true });
    }
  });
};

export const objectStore = (fixture: Awaited<ReturnType<typeof analysisFixture>>): ObjectStore =>
  ({
    readVerified: (reference) => {
      const body = reference.sha256 === fixture.page.hash ? fixture.page : fixture.native;
      expect(reference.sha256).toBe(body.hash);
      return Promise.resolve(Readable.from([body.bytes]));
    },
    writeStaging: vi.fn(),
    verify: vi.fn(),
    seal: vi.fn(),
    deleteStaging: vi.fn(),
    putJson: vi.fn(),
    readJson: vi.fn(),
    close: vi.fn(),
  }) satisfies ObjectStore;
export const executionResources = {
  concurrency: 1,
  cpu_millis: 1000,
  memory_mib: 3072,
  disk_mib: 4096,
  pids: 256,
  timeout_seconds: 120,
};
