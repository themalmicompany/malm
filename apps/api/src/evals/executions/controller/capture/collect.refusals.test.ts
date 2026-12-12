import { host } from './collect-mocks.fixture.ts';
import {
  collectedAbsent,
  refusal,
  run,
  saveFact,
  useCollectHarness,
} from './collect-host.fixture.ts';
import {
  allocation,
  attemptPath,
  computeName,
  computeSpool,
  config,
  intentFor,
  outcomeFor,
  requestedFor,
  resultFor,
} from './collect.fixture.ts';
import { expect, test } from 'vitest';
import { controllerComputeWorkspace } from '@malm/eval-contracts';
import { computeCollectionFailureSchema } from './capture.schema.ts';
import { readControllerFact } from '../state.ts';
import { join } from 'node:path';

useCollectHarness();

const computeRefusals: {
  name: string;
  arrange: () => Promise<void>;
  message: string;
}[] = [
  {
    name: 'compute runtime name',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), {
        ...requestedFor(true),
        compute_name: 'runtime-' + '0'.repeat(32),
      });
    },
    message: 'Capture differs from its original compute runtime name.',
  },
  {
    name: 'acknowledged outcome',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue({
        ...outcomeFor('unknown'),
        directory: join(controllerComputeWorkspace, 'elsewhere'),
      });
    },
    message: 'Capture requires the original acknowledged runtime outcome.',
  },
  {
    name: 'changed capture request',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      await saveFact(attemptPath('capture-requested.json'), {
        ...intentFor('unknown'),
        fingerprint: 'b'.repeat(64),
      });
    },
    message: 'Capture request changed after its durable intent.',
  },
  {
    name: 'recorded compute failure',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      await saveFact(attemptPath('compute-collection-failed.json'), {
        code: 'TRIAL_CHECKPOINT_INCOMPLETE',
        phase: 'execution',
      });
    },
    message:
      'Compute capture failed during execution (TRIAL_CHECKPOINT_INCOMPLETE); retain its source and workspace.',
  },
  {
    name: 'unanchored compute child failure',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: 'not a capture failure' });
    },
    message: 'Compute capture failed; retain its source and workspace.',
  },
  {
    name: 'different compute spool',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      host.runChild.mockResolvedValue({
        code: 0,
        stdout: JSON.stringify(resultFor(join(controllerComputeWorkspace, 'other'), 'unknown')),
        stderr: '',
      });
    },
    message: 'Compute capture returned a different spool.',
  },
  {
    name: 'missing compute checkpoint',
    arrange: async () => {
      await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
      await saveFact(
        join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
        allocation(),
      );
      host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
      host.runChild.mockResolvedValue({
        code: 0,
        stdout: JSON.stringify(resultFor(computeSpool(), 'unknown')),
        stderr: '',
      });
      host.download.mockResolvedValue(null);
    },
    message: 'Compute capture reported a checkpoint that could not be found.',
  },
];

test.each(computeRefusals)('the compute path refuses a $name', async ({ arrange, message }) => {
  expect.hasAssertions();
  await arrange();

  await refusal(run(), message);

  await collectedAbsent();
});

test('a confirmed compute failure stays durable and refuses the retry without running the child again', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
  await saveFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
    allocation(),
  );
  host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
  host.runChild.mockResolvedValue({
    code: 1,
    stdout: '',
    stderr:
      'CaptureError: Worker evidence capture failed: TRIAL_CHECKPOINT_INCOMPLETE during execution. Preserve the native evidence.',
  });
  const failure = { code: 'TRIAL_CHECKPOINT_INCOMPLETE', phase: 'execution' };
  const message =
    'Compute capture failed during execution (TRIAL_CHECKPOINT_INCOMPLETE); retain its source and workspace.';

  await refusal(run(), message);

  expect(host.writes).toStrictEqual(['capture-requested.json', 'compute-collection-failed.json']);
  await expect(
    readControllerFact(
      attemptPath('compute-collection-failed.json'),
      computeCollectionFailureSchema,
    ),
  ).resolves.toStrictEqual(failure);
  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.download).not.toHaveBeenCalled();

  host.runChild.mockReset();
  host.runChild.mockRejectedValue(new Error('Unexpected capture child.'));
  host.download.mockReset();
  host.download.mockRejectedValue(new Error('Unexpected compute download.'));

  await refusal(run(), message);

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.download).not.toHaveBeenCalled();
  expect(host.writes).toStrictEqual([]);
  await expect(
    readControllerFact(
      attemptPath('compute-collection-failed.json'),
      computeCollectionFailureSchema,
    ),
  ).resolves.toStrictEqual(failure);
  await collectedAbsent();
});

test('a retry with an existing durable intent rejects a pre-aborted signal with its original reason', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
  await saveFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
    allocation(),
  );
  await saveFact(attemptPath('capture-requested.json'), intentFor('unknown'));
  host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
  host.runChild.mockImplementation((_config, _input, signal) => {
    signal.throwIfAborted();
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  });
  const reason = new Error('cancel fixture');
  const controller = new AbortController();
  controller.abort(reason);

  const error: unknown = await run(controller.signal).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  expect(error).toBe(reason);

  expect(host.runChild.mock.calls[0]?.[2]).toBe(controller.signal);
  expect(host.download).not.toHaveBeenCalled();
  expect(host.writes).toStrictEqual([]);
  await collectedAbsent();
});
