import './drain-mocks.fixture.ts';
import { describe, expect, test } from 'vitest';
import { analysisExecutionSchema } from '@malm/eval-contracts';
import { analysisRestartMessage } from '../../../apps/api/src/evals/analysis/controller/settle.ts';
import { drainServicesMissing, drainSuite, writeOutput } from './drain-suite.fixture.ts';
import { host, state } from './drain-host.fixture.ts';

describe.skipIf(drainServicesMissing)('a failed analyst recovers on the next controller', () => {
  const drain = drainSuite();

  /** The analyst exits before writing output. */
  const analystFailsWithoutOutput = () => {
    state.childCalls++;
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };

  test('a normal analyst failure recovers without the restart message', async () => {
    const seeded = await drain.seed();
    // The analyst failed before writing output; the first controller's catch settles
    // `recovery_required` on the same row.
    host.runBoundedChild.mockImplementation(analystFailsWithoutOutput);

    const live = new AbortController();
    const claimed = await drain.claim(seeded);
    await expect(drain.run(seeded, claimed, { signal: live.signal })).rejects.toThrow();
    const failed = await drain.readRow(seeded.analysisId);
    expect({
      status: failed.status,
      output: failed.output,
      message: failed.message,
      grants: await drain.grantCount(seeded),
    }).toStrictEqual({
      status: 'recovery_required',
      output: null,
      message: 'Original reviewer output needs recovery; no model replay is authorized.',
      grants: 1,
    });
    // The scheduler must keep offering this ordinary recovery row; a direct claim would hide
    // the queue filter that previously dropped it.
    expect(await drain.pendingIds(seeded)).toContain(seeded.analysisId);

    host.runBoundedChild.mockImplementation(async (_config, input) => {
      state.childCalls++;
      const invocation = analysisExecutionSchema.parse(input.invocation);
      expect(invocation.recovery).toBeDefined();
      await writeOutput(invocation, 'recovered-fixture/report', 'error');
      // The same exit record as the failed attempt: the controller fact stays immutable.
      return { code: 0, stdout: '', stderr: '' };
    });
    const again = await drain.claim(seeded);
    await expect(drain.run(seeded, again, { signal: live.signal })).resolves.toBeUndefined();
    const settled = await drain.readRow(seeded.analysisId);
    expect({
      status: settled.status,
      message: settled.message,
      child_calls: state.childCalls,
      grants: await drain.grantCount(seeded),
    }).toStrictEqual({
      status: 'error',
      message: null,
      child_calls: 2,
      grants: 1,
    });
  });

  test('a controller cut off from its analyst recovers with the restart message', async () => {
    const seeded = await drain.seed();
    // The analyst failed before writing output, and the process never ran its catch.
    host.runBoundedChild.mockImplementation(analystFailsWithoutOutput);

    const live = new AbortController();
    const claimed = await drain.claim(seeded);
    await expect(drain.run(seeded, claimed, { signal: live.signal })).rejects.toThrow();
    await drain.crashBeforeCatch(seeded);

    host.runBoundedChild.mockImplementation(async (_config, input) => {
      state.childCalls++;
      const invocation = analysisExecutionSchema.parse(input.invocation);
      expect(invocation.recovery).toBeDefined();
      await writeOutput(invocation, 'recovered-fixture/report', 'error');
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });
    const again = await drain.claim(seeded);
    await expect(drain.run(seeded, again, { signal: live.signal })).resolves.toBeUndefined();
    const settled = await drain.readRow(seeded.analysisId);
    expect({
      status: settled.status,
      message: settled.message,
      child_calls: state.childCalls,
      grants: await drain.grantCount(seeded),
    }).toStrictEqual({
      status: 'error',
      message: analysisRestartMessage(again),
      child_calls: 2,
      grants: 1,
    });
  });
});
