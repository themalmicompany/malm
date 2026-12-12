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
  requestedFor,
  resultFor,
  scope,
  sibling,
  vault,
} from './collect.fixture.ts';
import { expect, test, vi } from 'vitest';
import type * as ControllerModel from '../model.ts';
import {
  controllerCaptureRequestedSchema,
  controllerCollectedCaptureSchema,
} from './capture.schema.ts';
import { readControllerFact } from '../state.ts';
import { join } from 'node:path';

useCollectHarness();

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
        vault: { store: 'malm', secret_id: scope.org_id, version: 1 },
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
