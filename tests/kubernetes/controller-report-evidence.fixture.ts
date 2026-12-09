import { afterAll, beforeAll, expect } from 'vitest';
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { startFakeS3 } from '../support/object-storage.fixture.ts';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  controllerResultEntrySchema,
  controllerResultPageSchema,
  nativeCheckpointLimits,
} from '@malm/eval-contracts';
import type {
  controllerActionClaimSchema,
  controllerExecutionSummarySchema,
  controllerTrialCheckpointSchema,
} from '@malm/eval-contracts';
import { controllerReportKey } from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import { stageControllerReportEvidence } from '../../apps/api/src/evals/executions/controller/report/evidence.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import { createSuiteDatabase, type SuiteDatabase } from '../support/disposable-postgres.fixture.ts';
import {
  bucket,
  evaluation,
  frozen,
  org,
  resources,
  seedReport,
} from './controller-report-evidence.seed.fixture.ts';

let suiteDatabase: SuiteDatabase | undefined;
const connections: Database[] = [];
let closeServer: (() => Promise<void>) | undefined;
export let controller: Database;
export let directory = '';
export let store: ObjectStore;
export let summary: z.infer<typeof controllerExecutionSummarySchema>;
export let page: z.infer<typeof controllerResultPageSchema>;
export let scope: z.infer<typeof controllerActionClaimSchema>;
export let checkpoints: z.infer<typeof controllerTrialCheckpointSchema>[] = [];
export let contents: Buffer[][] = [];

export const listing = async (path: string, base = path): Promise<string[]> => {
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = join(path, entry.name);
      return entry.isDirectory() ? listing(full, base) : [relative(base, full)];
    }),
  );
  return nested.flat().sort();
};
// The writers pass a creation mode, which the process umask masks. Derive the mask from a probe file
// instead of reading process.umask(), which Node deprecates.
export const fileMode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;
let maskedMode: number | undefined;
export const createdMode = async (mode: number): Promise<number> => {
  if (maskedMode === undefined) {
    const probe = join(directory, `.umask-${randomUUID()}`);
    await writeFile(probe, '', { flag: 'wx', mode: 0o666 });
    maskedMode = 0o666 & ~(await fileMode(probe));
    await rm(probe, { force: true });
  }
  return mode & ~maskedMode;
};

// The report coordinator creates the private evidence directory before staging, so its parent
// must exist and every refused case leaves that directory empty.
export const prepare = async (name: string) => {
  const path = join(directory, name);
  await mkdir(path, { mode: 0o700 });
  return path;
};

export const stage = (
  input: z.infer<typeof controllerExecutionSummarySchema>,
  path: string,
  diskBytes = resources.disk_mib * 1024 ** 2,
) =>
  stageControllerReportEvidence({
    pool: controller,
    store,
    bucket,
    summary: input,
    directory: path,
    diskBytes,
    signal: AbortSignal.timeout(30000),
  });

export const storePage = async (variant: z.infer<typeof controllerResultPageSchema>) => {
  const encoded = canonicalJson(toJsonValue(variant));
  const saved = await store.putJson(
    { bucket, key: controllerReportKey(scope, encoded.hash, 'page') },
    parseJson(Buffer.from(encoded.bytes).toString('utf8')),
    { maxBytes: nativeCheckpointLimits.metadata },
  );
  return { key: saved.key, bytes: saved.bytes, sha256: saved.sha256 };
};

export const entryWith = (
  entry: z.infer<typeof controllerResultEntrySchema>,
  checkpoint: { key: string; bytes: number; sha256: string },
) =>
  controllerResultEntrySchema.parse({
    trial_id: entry.trial_id,
    attempt: entry.attempt,
    scenario_id: entry.scenario_id,
    coding_agent_index: entry.coding_agent_index,
    repetition: entry.repetition,
    status: entry.status,
    task_may_have_started: entry.task_may_have_started,
    checkpoint,
    ordinal: entry.ordinal,
  });

export const pageWith = async (
  replace: (entry: z.infer<typeof controllerResultEntrySchema>, index: number) => unknown,
) => {
  const entries = page.entries.map((entry, index) => replace(entry, index));
  return storePage(controllerResultPageSchema.parse({ ...page, entries }));
};

/** Registers the suite hooks; `host` is the test file's hoisted fs mock state. */
export const useReportEvidence = (host: { stagingRoot: string }) => {
  beforeAll(async () => {
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('kubernetes-report-evidence');
    const url = suiteDatabase.url;
    directory = await mkdtemp(join(await realpath('/tmp'), 'malm246-'));
    host.stagingRoot = directory;
    const fake = await startFakeS3(bucket);
    store = fake.store;
    closeServer = fake.close;
    const admin = openDatabase(url);
    connections.push(admin);
    await admin.execute(
      sql`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
    );
    await migrate(url);
    await enrollOrganization(admin, org, 'Report evidence fixture');
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation}::uuid,${org}::uuid,${toJsonValue(frozen)}::jsonb,'api-key','fixture-key') ON CONFLICT (id) DO NOTHING`,
    );
    await admin.execute(sql`ALTER ROLE malm_controller LOGIN PASSWORD 'report-evidence-fixture'`);
    const target = new URL(url);
    target.username = 'malm_controller';
    target.password = 'report-evidence-fixture';
    controller = openDatabase(target.toString());
    connections.push(controller);
    ({ scope, page, summary, checkpoints, contents } = await seedReport({
      admin,
      controller,
      store,
    }));
  }, 120000);

  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.$client.end()));
    await suiteDatabase?.drop();
    if (closeServer) {
      store.close();
      await closeServer();
    }
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  });
};
