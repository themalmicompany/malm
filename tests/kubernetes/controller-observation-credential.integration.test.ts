import { describe, expect, test } from 'vitest';
// Registers the host mocks, so it loads before any controller module.
import { facts, host } from './controller-observation.host.fixture.ts';
import { v4 as randomUUID } from 'uuid';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { mtestEvalConfigSchema } from '@malm/eval-contracts';
import { observeBeforeLaunch } from '../../apps/api/src/evals/executions/controller/observation-lifecycle.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  cipher,
  observedConfig,
  org,
  otherReaderConnection,
  readerConnection,
  readerToken,
  rotationConnection,
  rotationConnectionId,
  useObservationSuite,
} from './controller-observation.suite.fixture.ts';

describe.skipIf(!dbUrl)('controller observation lifecycle on actual isolated PostgreSQL', () => {
  const { suite, own, workFor } = useObservationSuite();

  test('another org’s connection id is unavailable through the real scoped read', async () => {
    const frozen = observedConfig(true, otherReaderConnection);
    const scope = await own(true, frozen);
    const directory = join(suite.stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const written = facts.store.size;

    await expect(
      observeBeforeLaunch(suite.controllerRuntime, suite.controller, {
        scope,
        directory,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
    expect(facts.store.size).toBe(written);
  });

  test('an attempt whose controller or epoch changed is unavailable before any read', async () => {
    const scope = await own();
    const directory = join(suite.stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const work = workFor(scope);

    for (const stale of [
      { ...scope, controller_id: randomUUID() },
      { ...scope, controller_epoch: scope.controller_epoch + 1 },
    ]) {
      facts.store.clear();
      host.runBoundedChild.mockClear();
      await expect(
        observeBeforeLaunch(suite.controllerRuntime, suite.controller, {
          scope: stale,
          directory,
          signal: new AbortController().signal,
          work,
        }),
      ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
      expect(host.runBoundedChild).not.toHaveBeenCalled();
      expect(facts.store.size).toBe(0);
    }
  });

  test('an observer connection shared with an env reference is unavailable', async () => {
    const declared = observedConfig();
    const shared = mtestEvalConfigSchema.parse({
      ...declared,
      env: {
        ...declared.env,
        OBSERVER_TOKEN: {
          kind: 'connection',
          name: readerConnection.name,
          field: 'read_token',
          id: readerConnection.id,
          revision: readerConnection.revision,
        },
      },
    });
    const scope = await own(true, shared);
    const directory = join(suite.stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const written = facts.store.size;

    await expect(
      observeBeforeLaunch(suite.controllerRuntime, suite.controller, {
        scope,
        directory,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
    expect(facts.store.size).toBe(written);
  });

  test('a pinned observer version rotated out of active is unavailable', async () => {
    const scope = await own(true, observedConfig(true, rotationConnection));
    const directory = join(suite.stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const written = facts.store.size;
    const sealed = cipher.encrypt(
      JSON.stringify({ values: { read_token: readerToken }, history: [] }),
      org,
      rotationConnectionId,
      2,
    );
    // A connection keeps one row; a rotation bumps its revision, so the pinned
    // revision is no longer found.
    await suite.admin.execute(
      sql`UPDATE malm.connections SET revision=2,encrypted_token=${sealed.encrypted_token},key_id=${sealed.key_id} WHERE org_id=${org} AND id=${rotationConnectionId}`,
    );

    await expect(
      observeBeforeLaunch(suite.controllerRuntime, suite.controller, {
        scope,
        directory,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
    expect(facts.store.size).toBe(written);
  });
});
