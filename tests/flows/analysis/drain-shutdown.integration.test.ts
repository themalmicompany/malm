import './drain-mocks.fixture.ts';
import { describe, expect, test } from 'vitest';
import { analysisExecutionSchema } from '@malm/eval-contracts';
import { drainControllerAnalysis } from '../../../apps/api/src/evals/analysis/controller/drain.ts';
import {
  analystUntilTerm,
  drainServicesMissing,
  drainSuite,
  writeOutput,
} from './drain-suite.fixture.ts';
import { host, operationCount, state } from './drain-host.fixture.ts';

describe.skipIf(drainServicesMissing)('a controller shutdown drains one running analysis', () => {
  const drain = drainSuite();

  test('a shutdown before the analyst launches stops without a model call and resumes later', async () => {
    const seeded = await drain.seed();
    const shutdown = new AbortController();
    host.runBoundedChild.mockImplementation(async (_config, input) => {
      state.childCalls++;
      expect(input.entry).toBe('controller-analysis.js');
      await writeOutput(analysisExecutionSchema.parse(input.invocation), 'output', 'completed');
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });

    const claimed = await drain.claim(seeded);
    shutdown.abort();
    await expect(drain.run(seeded, claimed, { signal: shutdown.signal })).resolves.toBeUndefined();

    const pending = await drain.readRow(seeded.analysisId);
    expect({
      status: pending.status,
      message: pending.message,
      output: pending.output,
      child_calls: state.childCalls,
      stops: operationCount('stop'),
      grants: await drain.grantCount(seeded),
    }).toStrictEqual({
      status: 'preparing',
      message: null,
      output: null,
      child_calls: 0,
      stops: 0,
      grants: 0,
    });

    // The next controller claims the same preparing row and finishes it normally.
    const again = await drain.claim(seeded);
    const live = new AbortController();
    await expect(drain.run(seeded, again, { signal: live.signal })).resolves.toBeUndefined();
    const resumed = await drain.readRow(seeded.analysisId);
    expect({
      status: resumed.status,
      message: resumed.message,
      output: resumed.output === null ? null : 'set',
      child_calls: state.childCalls,
      grants: await drain.grantCount(seeded),
      placements: operationCount('place'),
    }).toStrictEqual({
      status: 'completed',
      message: null,
      output: 'set',
      child_calls: 1,
      grants: 1,
      placements: 1,
    });
  });

  test('a shutdown before the deadline lets the analyst finish with its original launch', async () => {
    const seeded = await drain.seed();
    const shutdown = new AbortController();
    const window = drainControllerAnalysis(shutdown.signal, 5000);
    const began = Promise.withResolvers<undefined>();
    host.runBoundedChild.mockImplementation(async (_config, input, signal) => {
      state.childCalls++;
      expect(input.entry).toBe('controller-analysis.js');
      const invocation = analysisExecutionSchema.parse(input.invocation);
      expect(invocation.recovery).toBeUndefined();
      expect(signal.aborted).toBe(false);
      began.resolve(undefined);
      // The analyst beats the drain window. The real child would only receive TERM at the
      // deadline, after which it would record an unfinished output instead.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(signal.aborted).toBe(false);
      await writeOutput(invocation, 'output', 'completed');
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });

    const claimed = await drain.claim(seeded);
    const job = drain.run(seeded, claimed, {
      signal: window.signal,
      shutdown: shutdown.signal,
    });
    await began.promise;
    shutdown.abort();
    await expect(job).resolves.toBeUndefined();
    window.dispose();

    const row = await drain.readRow(seeded.analysisId);
    expect({
      status: row.status,
      message: row.message,
      output: row.output === null ? null : 'set',
      released: row.released_at !== null,
      launch_requested: row.reviewer?.launch_requested,
      launch_granted: row.launch_granted_at !== null,
      child_calls: state.childCalls,
      grants: await drain.grantCount(seeded),
      placements: operationCount('place'),
    }).toStrictEqual({
      status: 'completed',
      message: null,
      output: 'set',
      released: true,
      launch_requested: true,
      launch_granted: true,
      child_calls: 1,
      grants: 1,
      placements: 1,
    });
  });

  test('cancellation during the drain stops the analyst and settles cancelled', async () => {
    const seeded = await drain.seed();
    const shutdown = new AbortController();
    const window = drainControllerAnalysis(shutdown.signal, 60_000);
    const began = Promise.withResolvers<undefined>();
    host.runBoundedChild.mockImplementation(
      analystUntilTerm(() => {
        began.resolve(undefined);
      }),
    );

    const claimed = await drain.claim(seeded);
    const startedAt = Date.now();
    const job = drain.run(seeded, claimed, {
      signal: window.signal,
      shutdown: shutdown.signal,
    });
    await began.promise;
    shutdown.abort();
    await drain.requestCancel(seeded);
    await expect(job).resolves.toBeUndefined();
    window.dispose();

    const row = await drain.readRow(seeded.analysisId);
    expect({
      status: row.status,
      message: row.message,
      child_calls: state.childCalls,
      grants: await drain.grantCount(seeded),
      stopped_before_deadline: Date.now() - startedAt < 30_000,
    }).toStrictEqual({
      status: 'cancelled',
      message: null,
      child_calls: 1,
      grants: 1,
      stopped_before_deadline: true,
    });
  });
});
