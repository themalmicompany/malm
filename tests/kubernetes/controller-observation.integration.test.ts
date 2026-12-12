import { describe, expect, test } from 'vitest';
// Registers the host mocks, so it loads before any controller module.
import { facts, host } from './controller-observation.host.fixture.ts';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { observeBeforeLaunch } from '../../apps/api/src/evals/executions/controller/observation-lifecycle.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  artifact,
  observedConfig,
  useObservationSuite,
} from './controller-observation.suite.fixture.ts';

describe.skipIf(!dbUrl)('controller observation lifecycle on actual isolated PostgreSQL', () => {
  const { suite, own } = useObservationSuite();

  test('the baseline reads the frozen issue before launch and reuses its receipt', async () => {
    const scope = await own();
    const directory = join(suite.stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const frozen = observedConfig();
    const frozenScenario = frozen.scenarios[0];
    const allocation =
      frozenScenario && 'observation' in frozenScenario
        ? frozenScenario.observation?.allocations[0]
        : undefined;
    expect.assert(allocation);

    const first = await observeBeforeLaunch(suite.controllerRuntime, suite.controller, {
      scope,
      directory,
      signal: new AbortController().signal,
    });
    expect(first).toMatchObject({
      phase: 'before',
      generation: 1,
      issue_id: allocation.issue_id,
      source_sha256: 'c'.repeat(64),
      config_sha256: canonicalJson(toJsonValue(frozen)).hash,
      artifact_sha256: artifact,
    });
    expect(host.runBoundedChild).toHaveBeenCalledTimes(1);

    const second = await observeBeforeLaunch(suite.controllerRuntime, suite.controller, {
      scope,
      directory,
      signal: new AbortController().signal,
    });
    expect(second).toStrictEqual(first);
    expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  });

  test('a scenario without the block issues no read and writes no fact', async () => {
    const scope = await own(false);
    const directory = join(suite.stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
    const before = facts.store.size;

    expect(
      await observeBeforeLaunch(suite.controllerRuntime, suite.controller, {
        scope,
        directory,
        signal: new AbortController().signal,
      }),
    ).toBeNull();
    expect(facts.store.size).toBe(before);
    expect(host.runBoundedChild).not.toHaveBeenCalled();
  });

  test('a stale controller epoch is refused before any Linear read', async () => {
    const scope = await own();
    const directory = join(suite.stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');

    await expect(
      observeBeforeLaunch(suite.controllerRuntime, suite.controller, {
        scope: { ...scope, controller_epoch: scope.controller_epoch + 1 },
        directory,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'TRIAL_SCOPE_STALE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
  });
});
