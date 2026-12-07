import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { openDatabase } from '../../../../database/connection.ts';
import type * as FileSystem from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { controllerExecutionActionSchema, controllerScopeSchema } from '@malm/eval-contracts';
import type * as telemetry from '../telemetry.ts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import type { z } from 'zod';

type ControllerHeadroom = Record<
  'memory_available' | 'memory_reserved' | 'disk_available' | 'disk_required',
  bigint
>;

const host = vi.hoisted(() => {
  const statements: unknown[] = [];
  const statfsPaths: string[] = [];
  const statfsOptions: unknown[] = [];
  return {
    files: new Map<string, string>(),
    diskBytes: 68_719_476_736n,
    blockBytes: 4096n,
    held: 0,
    statements,
    statfsPaths,
    statfsOptions,
    observeHeadroom: vi.fn<(values: ControllerHeadroom) => void>(),
  };
});

const missing = (path: string) =>
  Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), {
    code: 'ENOENT',
    errno: -2,
    path,
    syscall: 'open',
  });

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof FileSystem>()),
  readFile: (path: string) => {
    const contents = host.files.get(path);
    return contents === undefined ? Promise.reject(missing(path)) : Promise.resolve(contents);
  },
  statfs: (path: string, options: unknown) => {
    host.statfsPaths.push(path);
    host.statfsOptions.push(options);
    return Promise.resolve({ bavail: host.diskBytes / host.blockBytes, bsize: host.blockBytes });
  },
}));
vi.mock('../telemetry.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof telemetry>()),
  observeControllerHeadroom: host.observeHeadroom,
}));

import {
  controllerBlockingLimit,
  controllerHasHeadroom,
  recordCapacityWait,
  trialReservationMib,
} from './capacity.ts';

const MiB = 1024n ** 2n;
const GiB = 1024n ** 3n;
const runtimeBytes = 768n * MiB;

const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_REHEARSAL: '1',
  CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
  CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
  CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
});
/** One connection pool, never connected: `execute` is replaced by the fixed held count. */
const pool = Object.assign(openDatabase(config.CONTROLLER_DATABASE_URL), {
  execute: (statement: unknown) => {
    host.statements.push(statement);
    return Promise.resolve({ rows: [{ count: host.held }] });
  },
});

const scope = controllerScopeSchema.parse({
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '10000000-0000-4000-8000-000000000002',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '10000000-0000-4000-8000-000000000003',
  controller_id: '10000000-0000-4000-8000-000000000004',
  controller_epoch: 1,
});
const sibling = controllerScopeSchema.parse({
  ...scope,
  trial_id: 'scenario-0-coding-agent-0-repeat-2',
  request_id: '10000000-0000-4000-8000-000000000005',
});
const actionScope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  evaluation_id: '10000000-0000-4000-8000-000000000006',
  execution_id: '10000000-0000-4000-8000-000000000007',
  request_id: '10000000-0000-4000-8000-000000000008',
  controller_id: '60000000-0000-4000-8000-000000000001',
  action_revision: 1,
};
type Action = z.infer<typeof controllerExecutionActionSchema>;
let saved: Action;
let preparation: Action;
const savedAction = (lease_expires_at: string) =>
  controllerExecutionActionSchema.parse({
    protocol: 'controller_execution_action_v1',
    scope: actionScope,
    phase: 'saved',
    state: 'unknown',
    artifact_sha256: 'a'.repeat(64),
    saved: { active: true },
    resources: {
      concurrency: 3,
      cpu_millis: 500,
      memory_mib: 768,
      disk_mib: 128,
      pids: 192,
      timeout_seconds: 0,
      model_calls: 0,
      model_tokens: 0,
    },
    lease_expires_at,
  });
const preparationAction = (lease_expires_at: string) =>
  controllerExecutionActionSchema.parse({
    protocol: 'controller_execution_action_v1',
    scope: actionScope,
    phase: 'preparation',
    state: 'requested',
    artifact_sha256: 'a'.repeat(64),
    resources: {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 512,
      disk_mib: 128,
      pids: 256,
      timeout_seconds: 0,
      model_calls: 0,
      model_tokens: 0,
    },
    lease_expires_at,
  });
const unitHash = (value: object) => canonicalJson(toJsonValue(value)).hash.slice(0, 32);

/** Distinct from `runtimeBytes` in both directions, so each reserve is told apart. */
const nextResources: NonNullable<Parameters<typeof controllerHasHeadroom>[5]> = {
  concurrency: 4,
  cpu_millis: 500,
  memory_mib: 640,
  disk_mib: 96,
  pids: 192,
  timeout_seconds: 0,
  model_calls: 0,
  model_tokens: 0,
};
const memoryAvailable = (kib: number) =>
  host.files.set(
    '/proc/meminfo',
    `MemTotal: 16777216 kB\nMemAvailable: ${String(kib)} kB\nSwapTotal: 0 kB\n`,
  );
const diskAvailable = (bytes: bigint) => {
  host.diskBytes = bytes;
};
const heldTrials = (count: number) => {
  host.held = count;
};
const expectObserved = (values: ControllerHeadroom) => {
  expect(host.observeHeadroom).toHaveBeenCalledTimes(1);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([values]);
};

beforeEach(() => {
  host.files.clear();
  host.diskBytes = 64n * GiB;
  host.blockBytes = 4096n;
  host.held = 0;
  host.statements.length = 0;
  host.statfsPaths.length = 0;
  host.statfsOptions.length = 0;
  host.observeHeadroom.mockClear();
  const lease = new Date(Date.now() + 120_000).toISOString();
  saved = savedAction(lease);
  preparation = preparationAction(lease);
});

afterAll(async () => {
  await pool.$client.end();
});

test('admits an idle host with available memory and disk', async () => {
  memoryAvailable(8 * 1024 * 1024);
  diskAvailable(64n * GiB);

  await expect(controllerHasHeadroom(config, pool, [], false)).resolves.toBe(true);

  expectObserved({
    memory_available: 8n * GiB,
    memory_reserved: runtimeBytes,
    disk_available: 64n * GiB,
    disk_required: 0n,
  });
});

test('refuses to admit when MemAvailable is missing', async () => {
  host.files.set('/proc/meminfo', 'MemTotal: 1048576 kB\nSwapTotal: 0 kB\n');

  await expect(controllerHasHeadroom(config, pool, [], false)).rejects.toThrow(
    'Controller memory headroom is unavailable.',
  );

  expect(host.observeHeadroom).not.toHaveBeenCalled();
});

test('reserves one runtime per tracked runtime unit', async () => {
  memoryAvailable(8 * 1024 * 1024);

  await expect(
    controllerHasHeadroom(config, pool, [{ scope, runtimeUnit: undefined }], false),
  ).resolves.toBe(true);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: 8n * GiB,
      memory_reserved: 2n * runtimeBytes,
      disk_available: 64n * GiB,
      disk_required: 0n,
    },
  ]);

  // Grouped trials share one runtime unit and one reservation.
  const unit = `malm-kube-${'a'.repeat(32)}`;
  await expect(
    controllerHasHeadroom(
      config,
      pool,
      [
        { scope, runtimeUnit: unit },
        { scope: sibling, runtimeUnit: unit },
      ],
      false,
    ),
  ).resolves.toBe(true);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: 8n * GiB,
      memory_reserved: 2n * runtimeBytes,
      disk_available: 64n * GiB,
      disk_required: 0n,
    },
  ]);
});
test('reserves nothing for a tracked scope with a null runtime unit', async () => {
  memoryAvailable(8 * 1024 * 1024);

  await expect(
    controllerHasHeadroom(config, pool, [{ scope, runtimeUnit: null }], false),
  ).resolves.toBe(true);

  expectObserved({
    memory_available: 8n * GiB,
    memory_reserved: runtimeBytes,
    disk_available: 64n * GiB,
    disk_required: 0n,
  });
});

test('reserves the full saved concurrency', async () => {
  memoryAvailable(8 * 1024 * 1024);
  diskAvailable(64n * GiB);

  await expect(controllerHasHeadroom(config, pool, [], false, [saved])).resolves.toBe(true);

  expectObserved({
    memory_available: 8n * GiB,
    memory_reserved: 4n * runtimeBytes,
    disk_available: 64n * GiB,
    disk_required: 128n * MiB,
  });
});

test('reserves one runtime for held trials beyond the tracked scopes under admission', async () => {
  memoryAvailable(8 * 1024 * 1024);
  heldTrials(3);

  await expect(controllerHasHeadroom(config, pool, [], false)).resolves.toBe(true);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: 8n * GiB,
      memory_reserved: runtimeBytes,
      disk_available: 64n * GiB,
      disk_required: 0n,
    },
  ]);

  // Admission places the next runtime in its compute pod, so only the held trial is reserved.
  await expect(controllerHasHeadroom(config, pool, [], true)).resolves.toBe(true);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: 8n * GiB,
      memory_reserved: runtimeBytes,
      disk_available: 64n * GiB,
      disk_required: 0n,
    },
  ]);

  heldTrials(2);
  await expect(
    controllerHasHeadroom(
      config,
      pool,
      [
        { scope, runtimeUnit: null },
        { scope: sibling, runtimeUnit: null },
      ],
      true,
    ),
  ).resolves.toBe(true);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: 8n * GiB,
      memory_reserved: 0n,
      disk_available: 64n * GiB,
      disk_required: 0n,
    },
  ]);
});

test('refuses admission on a disk shortfall even when memory fits', async () => {
  memoryAvailable(8 * 1024 * 1024);
  diskAvailable(100n * MiB);

  await expect(controllerHasHeadroom(config, pool, [], false, [preparation])).resolves.toBe(false);

  expectObserved({
    memory_available: 8n * GiB,
    memory_reserved: 2n * runtimeBytes,
    disk_available: 100n * MiB,
    disk_required: 128n * MiB,
  });
});

test('admits at the disk boundary and refuses one filesystem block below', async () => {
  memoryAvailable(8 * 1024 * 1024);
  // 128 MiB held preparation plus the 96 MiB next request.
  diskAvailable(224n * MiB);

  await expect(
    controllerHasHeadroom(config, pool, [], false, [preparation], nextResources),
  ).resolves.toStrictEqual(true);
  expectObserved({
    memory_available: 8n * GiB,
    // 512 MiB preparation + 256 MiB layout + 640 MiB next + 256 MiB next layout.
    memory_reserved: 1664n * MiB,
    disk_available: 224n * MiB,
    disk_required: 224n * MiB,
  });

  diskAvailable(224n * MiB - host.blockBytes);

  await expect(
    controllerHasHeadroom(config, pool, [], false, [preparation], nextResources),
  ).resolves.toStrictEqual(false);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: 8n * GiB,
      memory_reserved: 1664n * MiB,
      disk_available: 224n * MiB - host.blockBytes,
      disk_required: 224n * MiB,
    },
  ]);
});

test('refuses admission on a memory shortfall even when disk fits', async () => {
  memoryAvailable(512 * 1024);
  diskAvailable(64n * GiB);

  await expect(controllerHasHeadroom(config, pool, [], false)).resolves.toBe(false);

  expectObserved({
    memory_available: 512n * MiB,
    memory_reserved: runtimeBytes,
    disk_available: 64n * GiB,
    disk_required: 0n,
  });
});

test('reserves a tracked runtime under an explicit unit name', async () => {
  memoryAvailable(8 * 1024 * 1024);
  const unit = `malm-report-${unitHash(scope)}`;
  const tracked = [{ scope, runtimeUnit: unit }];

  await expect(controllerHasHeadroom(config, pool, tracked, false)).resolves.toStrictEqual(true);
  expectObserved({
    memory_available: 8n * GiB,
    memory_reserved: 2n * runtimeBytes,
    disk_available: 64n * GiB,
    disk_required: 0n,
  });
});

test('reserves a runtime for report and analysis actions', async () => {
  memoryAvailable(8 * 1024 * 1024);
  const report = { ...preparation, phase: 'report' as const };
  const analysis = { ...preparation, phase: 'analysis' as const };
  const disk = 128n * MiB;

  await expect(controllerHasHeadroom(config, pool, [], false, [report])).resolves.toStrictEqual(
    true,
  );
  expectObserved({
    memory_available: 8n * GiB,
    memory_reserved: 2n * runtimeBytes,
    disk_available: 64n * GiB,
    disk_required: disk,
  });

  await expect(controllerHasHeadroom(config, pool, [], false, [analysis])).resolves.toStrictEqual(
    true,
  );
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: 8n * GiB,
      memory_reserved: 2n * runtimeBytes,
      disk_available: 64n * GiB,
      disk_required: disk,
    },
  ]);
});

test('reserves the next preparation memory by its phase', async () => {
  memoryAvailable(8 * 1024 * 1024);

  await expect(
    controllerHasHeadroom(config, pool, [], false, [], nextResources),
  ).resolves.toStrictEqual(true);
  // 640 MiB request plus the 256 MiB layout: neither a runtime nor a concurrency multiple.
  expectObserved({
    memory_available: 8n * GiB,
    memory_reserved: 896n * MiB,
    disk_available: 64n * GiB,
    disk_required: 96n * MiB,
  });

  await expect(
    controllerHasHeadroom(config, pool, [], false, [], nextResources, 'saved'),
  ).resolves.toStrictEqual(true);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: 8n * GiB,
      memory_reserved: 4n * runtimeBytes,
      disk_available: 64n * GiB,
      disk_required: 96n * MiB,
    },
  ]);
});

test('skips the runtime reserve for an admitted compute runtime', async () => {
  memoryAvailable(8 * 1024 * 1024);

  await expect(controllerHasHeadroom(config, pool, [], true)).resolves.toStrictEqual(true);
  expectObserved({
    memory_available: 8n * GiB,
    memory_reserved: 0n,
    disk_available: 64n * GiB,
    disk_required: 0n,
  });

  await expect(controllerHasHeadroom(config, pool, [], false)).resolves.toStrictEqual(true);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: 8n * GiB,
      memory_reserved: runtimeBytes,
      disk_available: 64n * GiB,
      disk_required: 0n,
    },
  ]);
});
test('admits when available memory exactly equals the reserve and refuses one byte short', async () => {
  memoryAvailable(Number(runtimeBytes / 1024n));
  diskAvailable(64n * GiB);

  await expect(controllerHasHeadroom(config, pool, [], false)).resolves.toStrictEqual(true);
  expectObserved({
    memory_available: runtimeBytes,
    memory_reserved: runtimeBytes,
    disk_available: 64n * GiB,
    disk_required: 0n,
  });

  memoryAvailable(Number(runtimeBytes / 1024n) - 1);

  await expect(controllerHasHeadroom(config, pool, [], false)).resolves.toStrictEqual(false);
  expect(host.observeHeadroom.mock.lastCall).toStrictEqual([
    {
      memory_available: runtimeBytes - 1024n,
      memory_reserved: runtimeBytes,
      disk_available: 64n * GiB,
      disk_required: 0n,
    },
  ]);
});

test('counts held trials for this controller and reads its own state directory', async () => {
  memoryAvailable(8 * 1024 * 1024);

  await expect(controllerHasHeadroom(config, pool, [], false)).resolves.toStrictEqual(true);

  expect(host.statements[0]).toStrictEqual(
    sql`SELECT malm.controller_held_attempts(${config.CONTROLLER_ID}::uuid) AS count`,
  );
  expect(host.statfsPaths).toStrictEqual([config.CONTROLLER_STATE_DIRECTORY]);
  expect(host.statfsOptions).toStrictEqual([{ bigint: true }]);
});

test('names memory, then disk, as the limit that holds admission, and null with headroom', async () => {
  diskAvailable(64n * GiB);
  memoryAvailable(1024);
  await expect(controllerBlockingLimit(config, pool, [], false)).resolves.toBe('memory');
  memoryAvailable(8 * 1024 * 1024);
  await expect(controllerBlockingLimit(config, pool, [], false)).resolves.toBeNull();
  diskAvailable(64n * MiB);
  await expect(controllerBlockingLimit(config, pool, [], false, [preparation])).resolves.toBe(
    'disk',
  );
});

test('a trial reserves its pod memory plus the runtime process', () => {
  expect(trialReservationMib).toBe(1792);
});

const recorded = async (limit: 'memory' | 'disk' | null) => {
  const queries: { sql: string; params: unknown[] }[] = [];
  const dialect = new PgDialect();
  const client = {
    execute: (statement: Parameters<PgDialect['sqlToQuery']>[0]) => {
      queries.push(dialect.sqlToQuery(statement));
      return Promise.resolve({ rows: [] });
    },
  };
  // No test above opens a transaction, so the never-connected pool can stand in for one.
  Object.assign(pool, {
    transaction: (run: (value: typeof client) => Promise<unknown>) => run(client),
  });
  await recordCapacityWait(pool, { org_id: scope.org_id, execution_id: scope.execution_id }, limit);
  return queries;
};

test('records the binding limit and per-trial reservation on the execution, and clears it', async () => {
  const set = await recorded('memory');
  expect(set.at(-1)?.sql).toContain('UPDATE malm.execution_states SET capacity_wait=');
  expect(set.at(-1)?.params).toContain('{"limit":"memory","per_trial_mib":1792}');
  expect((await recorded(null)).at(-1)?.params).toStrictEqual([
    null,
    scope.org_id,
    scope.execution_id,
    null,
  ]);
});
