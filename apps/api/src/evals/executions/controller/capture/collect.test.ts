import { host } from './collect-mocks.fixture.ts';
import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { controllerComputeWorkspace, controllerScopeSchema } from '@malm/eval-contracts';
import type * as ControllerModel from '../model.ts';
import { errorCode } from '@malm/os-compat';
import {
  computeCollectionFailureSchema,
  controllerCaptureRequestedSchema,
  controllerCollectedCaptureSchema,
} from './capture.schema.ts';
import { readControllerFact, saveControllerFact } from '../state.ts';
import { collectControllerCapture } from './collect.ts';
import {
  attempt,
  attemptPath,
  captureUnit,
  collectedFor,
  computeName,
  computeSpool,
  config,
  configSha,
  intentFor,
  invocationFor,
  modelSecret,
  outcomeFor,
  pool,
  requestedFor,
  resetCollectHost,
  resultFor,
  scope,
  vault,
  allocation,
} from './collect.fixture.ts';

const run = (signal = new AbortController().signal) => {
  host.writes = [];
  return collectControllerCapture(config, pool, scope, signal);
};

const sibling = controllerScopeSchema.parse({
  ...scope,
  trial_id: 'scenario-0-coding-agent-0-repeat-2',
  request_id: '30000000-0000-4000-8000-000000000002',
});

const saveFact = async (path: string, value: object) => {
  // The attempt root is created 0:2000 0750 by the controller, so children can
  // traverse to a directory handed to them.
  await mkdir(dirname(path), { recursive: true, mode: 0o750 });
  await saveControllerFact(path, value);
};

const collectedAbsent = async () => {
  const error: unknown = await lstat(attemptPath('capture-collected.json')).catch(
    (reason: unknown) => reason,
  );
  expect(errorCode(error)).toStrictEqual('ENOENT');
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const refusal = async (promise: Promise<unknown>, message: string) => {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(messageOf(error)).toStrictEqual(message);
};

beforeEach(resetCollectHost);

afterAll(async () => {
  await pool.$client.end();
});

test('a retained capture is returned unchanged without reading or collecting again', async () => {
  const result = resultFor(vault(), 'unknown');
  const retained = collectedFor(result);
  await saveFact(attemptPath('capture-collected.json'), retained);

  await expect(run()).resolves.toStrictEqual(result);

  expect(host.readOutcome).not.toHaveBeenCalled();
  expect(host.readWork).not.toHaveBeenCalled();
  expect(host.readSecrets).not.toHaveBeenCalled();
  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.download).not.toHaveBeenCalled();
  expect(host.writes).toStrictEqual([]);
  await expect(
    readControllerFact(attemptPath('capture-collected.json'), controllerCollectedCaptureSchema),
  ).resolves.toStrictEqual(retained);
});

const retainedMismatches = [
  {
    name: 'scope',
    fact: () => ({ ...collectedFor(resultFor(vault(), 'unknown')), scope: sibling }),
  },
  {
    name: 'artifact',
    fact: () => ({
      ...collectedFor(resultFor(vault(), 'unknown')),
      artifact_sha256: 'b'.repeat(64),
    }),
  },
  {
    name: 'directory',
    fact: () => ({
      ...collectedFor(resultFor(vault(), 'unknown')),
      result: { ...resultFor(vault(), 'unknown'), directory: attemptPath('capture', 'elsewhere') },
    }),
  },
];

test.each(retainedMismatches)(
  'a retained capture with a different $name is refused',
  async ({ fact }) => {
    await saveFact(attemptPath('capture-collected.json'), fact());

    await refusal(run(), 'Retained capture belongs to another scope or release.');

    expect(host.readOutcome).not.toHaveBeenCalled();
    expect(host.runChild).not.toHaveBeenCalled();
    expect(host.download).not.toHaveBeenCalled();
  },
);

test('the compute path publishes the child spool and records the exact facts in order', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
  const allocationFact = allocation();
  await saveFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
    allocationFact,
  );
  host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
  const captured = resultFor(vault(), 'unknown');
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(resultFor(computeSpool(), 'unknown')),
    stderr: '',
  });
  host.download.mockResolvedValue(captured);

  const expectedInvocation = invocationFor('unknown');
  const signal = new AbortController().signal;
  await expect(run(signal)).resolves.toStrictEqual(captured);

  expect(host.download.mock.calls).toStrictEqual([
    [
      config,
      allocationFact,
      expectedInvocation.collection.identity,
      attempt(),
      signal,
      captured.sha256,
    ],
  ]);
  expect(host.runChild.mock.calls[0]?.[1]).toStrictEqual({
    unit: captureUnit,
    directory: attemptPath('capture-runtime'),
    entry: 'trial-capture.js',
    invocation: expectedInvocation,
    computeCapture: allocationFact,
  });
  expect(host.writes).toStrictEqual(['capture-requested.json', 'capture-collected.json']);
  await expect(
    readControllerFact(attemptPath('capture-requested.json'), controllerCaptureRequestedSchema),
  ).resolves.toStrictEqual(intentFor('unknown'));
  await expect(
    readControllerFact(attemptPath('capture-collected.json'), controllerCollectedCaptureSchema),
  ).resolves.toStrictEqual(collectedFor(captured));
});

test.each([true, false])('capture scans durable values with grant present %s', async (hasGrant) => {
  const component = 'fixture-nested-value';
  const structured = JSON.stringify({ nested: [component] });
  const grant = 'x'.repeat(43);
  const model = await vi.importActual<typeof ControllerModel>('../model.ts');
  host.readSecrets.mockImplementationOnce(model.readControllerCaptureSecrets);
  if (hasGrant) {
    await saveFact(attemptPath('model-nonce.json'), {
      scope: {
        ...scope,
        runtime: 'kubernetes_v1',
        purpose: 'task',
        provider: 'openai',
        model: 'gpt-5.5',
        operation: 'responses',
      },
      nonce: grant,
      base_url: 'https://models.invalid',
      ca_sha256: '0'.repeat(64),
    });
  }
  await saveFact(attemptPath('target-credentials.json'), {
    scope,
    config_sha256: configSha,
    environment: { TARGET_REF: structured },
    candidate_env: ['TARGET_REF'],
    secrets: [structured],
    policy: [
      {
        reference: 'TARGET_REF',
        revision: 1,
        purpose: 'product-test',
        destination: 'https://example.invalid',
        vault: { store: 'malm', secret_id: scope.org_id, version: 1, field: 'token' },
      },
    ],
    egress: [],
  });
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
  host.download.mockResolvedValue(resultFor(vault(), 'unknown'));

  await run();

  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: {
      collection: {
        secrets: [hasGrant ? grant : modelSecret, structured, component],
        ephemeral_secrets: hasGrant ? [grant] : [],
      },
    },
  });
});

test('a capture without its compute placement is refused before any child runs', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(false));

  await refusal(run(), 'Capture requires its original compute runtime placement.');

  expect(host.runChild).not.toHaveBeenCalled();
  await collectedAbsent();
});

test('a rerun after the durable intent completes without rewriting the intent', async () => {
  await saveFact(attemptPath('runtime-requested.json'), requestedFor(true));
  await saveFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', computeName, 'placement.json'),
    allocation(),
  );
  host.readOutcome.mockResolvedValue(outcomeFor('unknown'));
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: 'fixture child failed' });
  await refusal(run(), 'Compute capture failed; retain its source and workspace.');
  await expect(
    readControllerFact(attemptPath('capture-requested.json'), controllerCaptureRequestedSchema),
  ).resolves.toStrictEqual(intentFor('unknown'));
  host.writes = [];

  const captured = resultFor(vault(), 'unknown');
  host.runChild.mockReset();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(resultFor(computeSpool(), 'unknown')),
    stderr: '',
  });
  host.download.mockReset();
  host.download.mockResolvedValue(captured);

  await expect(run()).resolves.toStrictEqual(captured);
  expect(host.writes).toStrictEqual(['capture-collected.json']);
  await expect(
    readControllerFact(attemptPath('capture-collected.json'), controllerCollectedCaptureSchema),
  ).resolves.toStrictEqual(collectedFor(captured));
});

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
