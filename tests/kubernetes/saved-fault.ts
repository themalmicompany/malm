import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'vitest';
import { sql } from 'drizzle-orm';
import type { Database } from '../../apps/api/src/database/connection.ts';
import { parseJson } from '@malm/contracts';
import type { z } from 'zod';
import type { controllerActionClaimSchema } from '@malm/eval-contracts';

export const controlSavedCoordinator = async (
  control: string,
  operation: 'kill' | 'restart' | 'inspect' | 'pause' | 'resume' | 'inspect-cancelled',
  scope: z.infer<typeof controllerActionClaimSchema>,
) => {
  const pending = promisify(execFile)(
    'python3',
    [
      '-c',
      "import runpy,sys;runpy.run_path(sys.argv.pop(1),run_name='__main__')",
      'tests/kubernetes/fixtures/saved-fault.py',
      control,
      operation,
    ],
    { timeout: 75000, maxBuffer: 16384 },
  );
  pending.child.stdin?.end(JSON.stringify(scope));
  const result = await pending.catch(() => {
    throw new Error(
      'Owned saved-action failure injection failed; retain its SQL action and private runtime state.',
    );
  });
  return parseJson(result.stdout);
};

/** Block the real grading acknowledgement, kill its coordinator, then recover the same output. */
export const interruptSavedCommit = async (
  admin: Database,
  control: string,
  scope: z.infer<typeof controllerActionClaimSchema>,
  trial: string,
) => {
  const deadline = Date.now() + 60000;
  for (;;) {
    const rows = (
      await admin.execute(
        sql`SELECT state FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND request_id=${scope.request_id} AND trial_id=${trial}`,
      )
    ).rows;
    if (rows[0]?.['state'] === 'requested') {
      break;
    }
    expect(rows).toStrictEqual([{ state: 'queued' }]);
    expect(Date.now()).toBeLessThan(deadline);
    await delay(25);
  }
  const held = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const locked = admin.transaction(async (client) => {
    const rows = (
      await client.execute(
        sql`SELECT state FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND request_id=${scope.request_id} AND trial_id=${trial} FOR UPDATE`,
      )
    ).rows;
    expect(rows).toStrictEqual([{ state: 'requested' }]);
    held.resolve(undefined);
    await release.promise;
  });
  void locked.catch(held.reject);
  await held.promise;
  let before: ReturnType<typeof parseJson> | undefined;
  try {
    before = await controlSavedCoordinator(control, 'kill', scope);
  } finally {
    release.resolve(undefined);
    await locked;
  }
  const restarted = await controlSavedCoordinator(control, 'restart', scope);
  return async () => {
    const after = await controlSavedCoordinator(control, 'inspect', scope);
    expect.assert(before && typeof before === 'object' && !Array.isArray(before));
    expect.assert(after && typeof after === 'object' && !Array.isArray(after));
    expect(after['proof']).toStrictEqual(before['proof']);
    expect(after['pid']).not.toBe(before['pid']);
    return { before, restarted, after };
  };
};
