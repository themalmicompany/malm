import './drain-mocks.fixture.ts';
import { describe, expect, test } from 'vitest';
import { join } from 'node:path';
import { analysisRestartInterimMessage } from '../../../apps/api/src/evals/analysis/controller.ts';
import { drainControllerAnalysis } from '../../../apps/api/src/evals/analysis/controller/drain.ts';
import { analysisRestartMessage } from '../../../apps/api/src/evals/analysis/controller/settle.ts';
import { analystUntilTerm, drainServicesMissing, drainSuite } from './drain-suite.fixture.ts';
import { host, state } from './drain-host.fixture.ts';

describe.skipIf(drainServicesMissing)('a drain deadline interrupts one running analysis', () => {
  const drain = drainSuite();

  /** Start the analyst, shut down once it runs, and let the 50 ms drain deadline stop it. */
  const interruptAtDeadline = async (seeded: Awaited<ReturnType<typeof drain.seed>>) => {
    const shutdown = new AbortController();
    const window = drainControllerAnalysis(shutdown.signal, 50);
    const began = Promise.withResolvers<undefined>();
    host.runBoundedChild.mockImplementation(
      analystUntilTerm(() => {
        began.resolve(undefined);
      }),
    );
    const claimed = await drain.claim(seeded);
    const job = drain.run(seeded, claimed, {
      signal: window.signal,
      shutdown: shutdown.signal,
    });
    await began.promise;
    shutdown.abort();
    await expect(job).rejects.toThrow();
    window.dispose();
  };

  test('the drain deadline settles without replay and keeps the restart message', async () => {
    const seeded = await drain.seed();
    await interruptAtDeadline(seeded);

    // FOUND-208: the catch path confirms the child stopped before it reads launch.json.
    const confirmed = state.order.lastIndexOf('confirm');
    const launchRead = state.order.lastIndexOf('read:' + join(seeded.root, 'launch.json'));
    expect(confirmed).toBeGreaterThan(-1);
    expect(launchRead).toBeGreaterThan(confirmed);

    const interrupted = await drain.readRow(seeded.analysisId);
    expect({
      status: interrupted.status,
      output: interrupted.output,
      message: interrupted.message,
      child_calls: state.childCalls,
      grants: await drain.grantCount(seeded),
    }).toStrictEqual({
      status: 'recovery_required',
      output: null,
      message: analysisRestartInterimMessage,
      child_calls: 1,
      grants: 1,
    });

    // The next controller republishes the already-recorded unfinished output; no new analyst.
    // The child recorded `cancelled` on TERM, but nobody cancelled, so it settles `error`.
    const again = await drain.claim(seeded);
    const live = new AbortController();
    await expect(drain.run(seeded, again, { signal: live.signal })).resolves.toBeUndefined();
    const settled = await drain.readRow(seeded.analysisId);
    expect({
      status: settled.status,
      message: settled.message,
      output: settled.output === null ? null : 'set',
      child_calls: state.childCalls,
      grants: await drain.grantCount(seeded),
    }).toStrictEqual({
      status: 'error',
      message: analysisRestartMessage(again),
      output: 'set',
      child_calls: 1,
      grants: 1,
    });
    expect(settled.message).toBe(
      'Interrupted by a platform restart before the analyst finished. Resubmitting is safe: ' +
        `malm analysis start --evaluation ${again.evaluation_id} --execution ${again.execution_id}` +
        `${'kind' in again.source ? ' --source ready' : ''} --yes (use --dry-run instead of --yes to preview first).`,
    );
  });

  test('a cut-off controller that already recorded its output keeps the restart message', async () => {
    const seeded = await drain.seed();
    await interruptAtDeadline(seeded);
    // The analyst recorded its unfinished output on TERM, but the controller died before its
    // catch: the row is still `running` and no second child exists.
    await drain.crashBeforeCatch(seeded);

    const again = await drain.claim(seeded);
    const live = new AbortController();
    await expect(drain.run(seeded, again, { signal: live.signal })).resolves.toBeUndefined();
    const settled = await drain.readRow(seeded.analysisId);
    expect({
      status: settled.status,
      message: settled.message,
      output: settled.output === null ? null : 'set',
      child_calls: state.childCalls,
      grants: await drain.grantCount(seeded),
    }).toStrictEqual({
      status: 'error',
      message: analysisRestartMessage(again),
      output: 'set',
      child_calls: 1,
      grants: 1,
    });
  });
});
