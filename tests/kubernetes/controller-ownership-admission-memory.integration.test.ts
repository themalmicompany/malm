import { describe, expect, test, vi } from 'vitest';
import type * as FileSystem from 'node:fs/promises';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { reviewLoop } from './controller-ownership-loop.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { admitTrialAttempts } from '../../apps/api/src/evals/executions/controller/admission.ts';
import { resumePendingRecoveries } from '../../apps/api/src/evals/executions/controller/trial-finalize.ts';
import { useControllerDatabase, admin, seed, trialId } from './controller-ownership.fixture.ts';

// A 1 GiB controller container on a host with 13 GiB free, as in #300. Its idle working set
// (usage less inactive file cache) is 782 MiB, and each live compute trial adds 96 MiB to it,
// so it has room for two trials. Finalize then runs with only 146 MiB of container headroom.
const MiB = 1024 ** 2;
const host = vi.hoisted(
  () =>
    new Map<string, string>([
      ['/proc/meminfo', 'MemTotal: 16777216 kB\nMemAvailable: 13631488 kB\n'],
      ['/sys/fs/cgroup/memory.max', '1073741824\n'],
      ['/sys/fs/cgroup/memory.stat', `anon 1\ninactive_file ${String(118 * 1024 ** 2)}\n`],
    ]),
);
const workingSet = (trials: number) =>
  host.set('/sys/fs/cgroup/memory.current', `${String((900 + 96 * trials) * MiB)}\n`);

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
    // The finished trial left its outcome, so recovery finalizes it.
    readdir: (...input: Parameters<typeof fs.readdir>) =>
      String(input[0]).startsWith('/fixture/state/')
        ? Promise.resolve(['outcome.json'])
        : fs.readdir(...input),
  };
});

// Capture and release talk to the compute pod and storage; here they record the result.
const captured = vi.hoisted(() => vi.fn<(scope: { trial_id: string }) => Promise<void>>());
vi.mock(
  import('../../apps/api/src/evals/executions/controller/capture/failure.ts'),
  async (original) => ({
    ...(await original()),
    boundCaptureFailures: async (_loop, scope) => {
      await captured(scope);
      return true;
    },
  }),
);
vi.mock(
  import('../../apps/api/src/evals/executions/controller/capture/release.ts'),
  async (original) => ({
    ...(await original()),
    resumeControllerRelease: vi.fn(),
    releaseControllerCapture: vi.fn(),
  }),
);
vi.mock(import('../../apps/api/src/evals/executions/controller/release.ts'), async (original) => ({
  ...(await original()),
  retainedControllerRuntime: (config) => Promise.resolve(config),
}));

// Each admitted trial's runtime stays live, holding controller memory, until the test ends it.
const running = vi.hoisted(() => new Map<string, () => void>());
vi.mock(import('../../apps/api/src/evals/executions/controller/runtime.ts'), async (original) => ({
  ...(await original()),
  runControllerTrials: ({ claims }) => {
    workingSet(running.size + 1);
    return new Promise<void>((resolve) =>
      running.set(claims[0]?.scope.trial_id ?? '', () => {
        running.delete(claims[0]?.scope.trial_id ?? '');
        workingSet(running.size);
        resolve();
      }),
    );
  },
}));

const repeat = (n: number) => trialId.replace('repeat-1', `repeat-${String(n)}`);

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: admission memory',
  () => {
    useControllerDatabase();

    test('compute trials beyond the controller cgroup headroom stay queued until one finalizes', async () => {
      workingSet(0);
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
        capacity_wait: { limit: 'memory', per_trial_mib: 96 },
      });

      // The first trial's runtime ends; its runtime leaves the tracked set.
      await admin.execute(sql`UPDATE malm.attempts SET may_have_started=true
      WHERE execution_id=${first.execution_id} AND trial_id=${repeat(1)}`);
      const [firstJob] = loop.active.values();
      running.get(repeat(1))?.();
      await firstJob;
      expect(loop.active.size).toBe(1);

      // Recovery finalizes it with 146 MiB of container headroom: host memory bounds capture.
      captured.mockImplementation(async (scope) => {
        await admin.execute(sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp()
        WHERE execution_id=${first.execution_id} AND trial_id=${scope.trial_id}`);
      });
      await resumePendingRecoveries(loop);
      await Promise.all(loop.control.values());
      expect(captured.mock.calls.map(([scope]) => scope.trial_id)).toStrictEqual([repeat(1)]);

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
