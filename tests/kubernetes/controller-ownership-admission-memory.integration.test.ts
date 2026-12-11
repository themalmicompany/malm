import { describe, expect, test, vi } from 'vitest';
import type * as FileSystem from 'node:fs/promises';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { reviewLoop } from './controller-ownership-loop.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { admitTrialAttempts } from '../../apps/api/src/evals/executions/controller/admission.ts';
import { useControllerDatabase, admin, seed, trialId } from './controller-ownership.fixture.ts';

// A 1 GiB controller container on a host with 13 GiB free, as in #300. Its working set
// (usage less inactive file cache) is 782 MiB, which leaves room for two 96 MiB compute trials.
const host = vi.hoisted(
  () =>
    new Map<string, string>([
      ['/proc/meminfo', 'MemTotal: 16777216 kB\nMemAvailable: 13631488 kB\n'],
      ['/sys/fs/cgroup/memory.max', '1073741824\n'],
      ['/sys/fs/cgroup/memory.current', `${String(900 * 1024 ** 2)}\n`],
      ['/sys/fs/cgroup/memory.stat', `anon 1\ninactive_file ${String(118 * 1024 ** 2)}\n`],
    ]),
);

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FileSystem>();
  return {
    ...fs,
    readFile: (...input: Parameters<typeof fs.readFile>) => {
      const [path] = input;
      const contents = typeof path === 'string' ? host.get(path) : undefined;
      return contents === undefined ? fs.readFile(...input) : Promise.resolve(contents);
    },
    statfs: () => Promise.resolve({ bavail: 1n << 24n, bsize: 4096n }),
  };
});

// Each admitted trial's runtime stays live until the test finishes it.
const running = vi.hoisted(() => new Map<string, () => void>());
vi.mock(import('../../apps/api/src/evals/executions/controller/runtime.ts'), async (original) => ({
  ...(await original()),
  runControllerTrials: ({ claims }) =>
    new Promise<void>((resolve) => running.set(claims[0]?.scope.trial_id ?? '', resolve)),
}));

const repeat = (n: number) => trialId.replace('repeat-1', `repeat-${String(n)}`);

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: admission memory',
  () => {
    useControllerDatabase();

    test('compute trials beyond the controller cgroup headroom stay queued until one finishes', async () => {
      const first = await seed(randomUUID(), 'kubernetes_v1', 3);
      await admin.execute(
        sql`UPDATE malm.executions SET status='running' WHERE id=${first.execution_id}`,
      );
      await admin.execute(sql`UPDATE malm.execution_states SET preparation='{}'::jsonb
      WHERE execution_id=${first.execution_id}`);
      for (const n of [2, 3]) {
        await admin.execute(sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status)
        VALUES (${first.org_id},${first.execution_id},${repeat(n)},1,${first.request_id},${'a'.repeat(64)},0,0,${n},'queued')`);
      }
      const loop = reviewLoop(first, vi.fn());
      const admit = () =>
        admitTrialAttempts(loop, true, {
          closed: Promise.resolve(),
          wait: () => Promise.resolve(),
        });
      const state = async () => ({
        attempts: (
          await admin.execute(sql`SELECT trial_id,attempt,status FROM malm.attempts
          WHERE execution_id=${first.execution_id} ORDER BY trial_id,attempt`)
        ).rows,
        capacity_wait: (
          await admin.execute(sql`SELECT capacity_wait FROM malm.execution_states
          WHERE execution_id=${first.execution_id}`)
        ).rows[0]?.['capacity_wait'],
      });

      await admit();
      expect(await state()).toStrictEqual({
        attempts: [
          { trial_id: repeat(1), attempt: 1, status: 'preparing' },
          { trial_id: repeat(2), attempt: 1, status: 'preparing' },
          { trial_id: repeat(3), attempt: 1, status: 'queued' },
        ],
        capacity_wait: { limit: 'memory', per_trial_mib: 1792 },
      });

      // The first trial ends and releases its attempt; its runtime leaves the tracked set.
      await admin.execute(sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp()
      WHERE execution_id=${first.execution_id} AND trial_id=${repeat(1)}`);
      const [firstJob] = loop.active.values();
      running.get(repeat(1))?.();
      await firstJob;
      expect(loop.active.size).toBe(1);

      await admit();
      expect(await state()).toStrictEqual({
        attempts: [
          { trial_id: repeat(1), attempt: 1, status: 'completed' },
          { trial_id: repeat(2), attempt: 1, status: 'preparing' },
          { trial_id: repeat(3), attempt: 1, status: 'preparing' },
        ],
        capacity_wait: null,
      });
    });
  },
);
