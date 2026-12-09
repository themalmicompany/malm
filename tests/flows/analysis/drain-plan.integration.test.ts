import './drain-mocks.fixture.ts';
import { describe, expect, test } from 'vitest';
import { analysisExecutionSchema } from '@malm/eval-contracts';
import { drainServicesMissing, drainSuite, writeOutput } from './drain-suite.fixture.ts';
import { host, state } from './drain-host.fixture.ts';

describe.skipIf(drainServicesMissing)('an analysis runs on the auth of its execution', () => {
  const drain = drainSuite();

  const analyse = async (plan: boolean) => {
    const seeded = await drain.seed();
    if (plan) {
      await drain.usePlan(seeded);
    }
    const placements: unknown[] = [];
    host.runBoundedChild.mockImplementation(async (_config, input) => {
      state.childCalls++;
      const invocation = analysisExecutionSchema.parse(input.invocation);
      placements.push(invocation.placement.environment.plan_auth);
      await writeOutput(invocation, 'output', 'completed');
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });
    const live = new AbortController();
    await expect(
      drain.run(seeded, await drain.claim(seeded), { signal: live.signal }),
    ).resolves.toBeUndefined();
    const row = await drain.readRow(seeded.analysisId);
    return {
      status: row.status,
      pod_plan_auth: placements,
      grant_plan_auth: await drain.grantPlanAuth(seeded),
      scope: { execution_id: seeded.fixture.execution, org_id: seeded.fixture.org },
    };
  };

  test('a Claude analyst of a plan execution mounts its plan Secret and holds a plan grant', async () => {
    const result = await analyse(true);
    expect(result).toStrictEqual({
      status: 'completed',
      pod_plan_auth: [result.scope],
      grant_plan_auth: [true],
      scope: result.scope,
    });
  });

  test('an analyst of a key execution gets no plan Secret and a key grant', async () => {
    const result = await analyse(false);
    expect(result).toStrictEqual({
      status: 'completed',
      pod_plan_auth: [undefined],
      grant_plan_auth: [null],
      scope: result.scope,
    });
  });
});
