import { describe, expect, test } from 'vitest';
import type { ControllerScope } from '@malm/eval-contracts';
import { applyOrganizationAction } from '../../apps/api/src/auth/lifecycle/apply.ts';
import {
  renewTrialLease,
  withControllerAttempt,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useControllerDatabase,
  admin,
  controller,
  org,
  own,
} from './controller-ownership.fixture.ts';

/** Keep one controller transaction of `scope` open until the returned release runs. */
const holdAttempt = async (scope: ControllerScope) => {
  let release!: () => void;
  let locked!: () => void;
  const taken = new Promise<void>((resolve) => (locked = resolve));
  const held = withControllerAttempt(controller, scope, async () => {
    locked();
    await new Promise<void>((resolve) => (release = resolve));
  });
  await taken;
  return async () => {
    release();
    await held;
  };
};

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: two executions in one organization',
  () => {
    useControllerDatabase();

    test('one execution in a controller transaction does not stall the other execution', async () => {
      const looping = await own();
      const running = await own();
      const release = await holdAttempt(looping);
      try {
        // Before the fix this waited on the organization row until the 5 s statement timeout.
        await expect(renewTrialLease(controller, running)).resolves.toBe(true);
      } finally {
        await release();
      }
    });

    test('suspending the organization still waits for an in-flight controller transaction', async () => {
      const scope = await own();
      const release = await holdAttempt(scope);
      try {
        await expect(applyOrganizationAction(admin, org, 'suspend')).rejects.toMatchObject({
          cause: { code: '55P03' },
        });
      } finally {
        await release();
      }
      await expect(applyOrganizationAction(admin, org, 'suspend')).resolves.toMatchObject({
        status: 'suspended',
      });
      expect(await renewTrialLease(controller, scope)).toBe(false);
      await applyOrganizationAction(admin, org, 'resume');
    });
  },
);
