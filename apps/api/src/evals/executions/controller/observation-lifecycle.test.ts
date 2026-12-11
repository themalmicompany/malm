import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  mtestEvalConfigSchema,
  linearObservationReceiptSchema,
  linearObservationRequestSchema,
} from '@malm/eval-contracts';
import {
  artifact,
  attemptDirectory,
  baseConfig,
  before,
  config,
  configFor,
  configSha,
  connectionId,
  connectionName,
  connectionRow,
  issue,
  observedIssue,
  parseUnresolved,
  pool,
  readConnection,
  releaseFor,
  requestFor,
  scope,
  source,
  token,
  workFor,
} from './observation-lifecycle.fixture.ts';
import { credentialHost, host, store } from './observation-lifecycle-mocks.fixture.ts';
import {
  observationPlanFor,
  observeAfterRelease,
  observeBeforeLaunch,
} from './observation-lifecycle.ts';
import {
  observationAbortedPath,
  observationExitPath,
  observationReceiptPath,
  observationRequestPath,
  observationUnresolvedPath,
  saveLinearObservationReceipt,
} from './observation.ts';

test('the plan resolves one frozen issue per scenario, agent and repetition', () => {
  const frozen = configFor();

  expect(
    observationPlanFor(frozen, { scenario_id: 'update', coding_agent_index: 0, repetition: 1 }),
  ).toStrictEqual({ issue_id: issue });
  expect(
    observationPlanFor(frozen, { scenario_id: 'other', coding_agent_index: 0, repetition: 1 }),
  ).toBeUndefined();
  expect(
    observationPlanFor(configFor(false), {
      scenario_id: 'update',
      coding_agent_index: 0,
      repetition: 1,
    }),
  ).toBeUndefined();
  expect(() =>
    observationPlanFor(frozen, { scenario_id: 'update', coding_agent_index: 1, repetition: 1 }),
  ).toThrow('no frozen MTEST observation allocation');
});

test('a scenario without the block stays inert: no read, no fact, no child', async () => {
  host.readControllerWork.mockResolvedValue(workFor(configFor(false)));

  expect(
    await observeBeforeLaunch(config, pool, {
      scope,
      directory: attemptDirectory,
      signal: before(),
    }),
  ).toBe(null);
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(host.resolvePublicDestination).not.toHaveBeenCalled();
  expect(store.facts.size).toBe(0);
});

test('the baseline reuses frozen work already held by the placement path', async () => {
  const first = await observeBeforeLaunch(config, pool, {
    scope,
    directory: attemptDirectory,
    signal: before(),
    work: workFor(),
  });

  expect(first).toMatchObject({ phase: 'before', generation: 1, issue_id: issue });
  expect(host.readControllerWork).not.toHaveBeenCalled();
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  expect(host.runBoundedChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { read_token: token },
  });
});

test('a missing, disabled, other-org or non-trial observer connection fails before any request', async () => {
  const cases = [
    { label: 'missing', row: undefined },
    { label: 'disabled', row: connectionRow({ status: 'disabled' }) },
    { label: 'other org', row: connectionRow({ org_id: '10000000-0000-4000-8000-000000000009' }) },
    { label: 'model use', row: connectionRow({ use: 'model' }) },
    { label: 'sandbox use', row: connectionRow({ use: 'sandbox' }) },
  ];
  for (const item of cases) {
    store.facts.clear();
    host.runBoundedChild.mockClear();
    credentialHost.readObservationConnection.mockResolvedValue({
      reference: readConnection,
      row: item.row,
    });
    await expect(
      observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() }),
    ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
    expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(false);
  }
});

test('an observer connection shared with an env reference is unavailable', async () => {
  const declared = configFor();
  const shared = mtestEvalConfigSchema.parse({
    ...declared,
    env: {
      ...declared.env,
      OBSERVER_TOKEN: {
        kind: 'connection',
        name: connectionName,
        field: 'read_token',
        id: connectionId,
        revision: 1,
      },
    },
  });
  host.readControllerWork.mockResolvedValue(workFor(shared));

  await expect(
    observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(false);
});

test('a missing connection cipher is unavailable before any request', async () => {
  const withoutConnectionKeys = { ...baseConfig };

  await expect(
    observeBeforeLaunch(withoutConnectionKeys, pool, {
      scope,
      directory: attemptDirectory,
      signal: before(),
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(false);
});

test('an observer connection disabled between phases fails the final read closed', async () => {
  credentialHost.readObservationConnection
    .mockResolvedValueOnce({ reference: readConnection, row: connectionRow() })
    .mockResolvedValueOnce({
      reference: readConnection,
      row: connectionRow({ status: 'disabled' }),
    });

  await observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() });
  await expect(
    observeAfterRelease(config, pool, {
      scope,
      released: releaseFor(),
      directory: attemptDirectory,
      signal: before(),
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  expect(
    [...store.facts.keys()].filter((path) => path.includes('observation-after-')),
  ).toStrictEqual([]);
});

test('the observer credential never appears in a controller fact', async () => {
  await observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() });
  await observeAfterRelease(config, pool, {
    scope,
    released: releaseFor(),
    directory: attemptDirectory,
    signal: before(),
  });

  for (const [path, value] of store.facts) {
    expect(path).not.toContain(token);
    expect(value).not.toContain(token);
  }
});

test('the baseline reads once and reuses its committed receipt without another child', async () => {
  const first = await observeBeforeLaunch(config, pool, {
    scope,
    directory: attemptDirectory,
    signal: before(),
  });
  expect(first).toMatchObject({
    phase: 'before',
    generation: 1,
    issue_id: issue,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
  });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(true);

  const second = await observeBeforeLaunch(config, pool, {
    scope,
    directory: attemptDirectory,
    signal: before(),
  });
  expect(second).toStrictEqual(first);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
});

test('a lost first read advances to one new generation and keeps the original request', async () => {
  await observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() });
  const firstRequest = store.facts.get(observationRequestPath(attemptDirectory, 'before', 1));
  // Simulate a crash after the request but before the receipt was published.
  const receipt = [...store.facts.keys()].find((path) => path.includes('observation-before-1-'));
  expect(receipt).toBeDefined();
  store.facts.delete(receipt ?? '');

  const settled = await observeBeforeLaunch(config, pool, {
    scope,
    directory: attemptDirectory,
    signal: before(),
  });
  expect(settled).toMatchObject({ phase: 'before', generation: 2 });
  expect(store.facts.get(observationRequestPath(attemptDirectory, 'before', 1))).toBe(firstRequest);
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 2))).toBe(true);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(2);
});

test('an abort before the request writes no fact and consumes no generation', async () => {
  const controller = new AbortController();
  controller.abort();

  await expect(
    observeBeforeLaunch(config, pool, {
      scope,
      directory: attemptDirectory,
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(false);
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('a shutdown abort after the request write reuses the same generation', async () => {
  const controller = new AbortController();
  host.runBoundedChild.mockImplementationOnce(() => {
    controller.abort();
    return Promise.reject(new Error('aborted'));
  });

  await expect(
    observeBeforeLaunch(config, pool, {
      scope,
      directory: attemptDirectory,
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  const original = store.facts.get(observationRequestPath(attemptDirectory, 'before', 1));
  expect(original).toBeDefined();
  const identity = linearObservationRequestSchema.parse(JSON.parse(original ?? '{}')).identity;
  expect(
    store.facts.has(
      observationAbortedPath(attemptDirectory, { phase: 'before', generation: 1, identity }),
    ),
  ).toBe(true);
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 2))).toBe(false);

  const settled = await observeBeforeLaunch(config, pool, {
    scope,
    directory: attemptDirectory,
    signal: before(),
  });
  expect(settled).toMatchObject({ phase: 'before', generation: 1, identity });
  expect(store.facts.get(observationRequestPath(attemptDirectory, 'before', 1))).toBe(original);
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 2))).toBe(false);
});

test('a child exit consumes a generation even after an abort marker', async () => {
  const controller = new AbortController();
  host.runBoundedChild.mockImplementationOnce(() => {
    controller.abort();
    return Promise.reject(new Error('aborted'));
  });
  await expect(
    observeBeforeLaunch(config, pool, {
      scope,
      directory: attemptDirectory,
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  const original = store.facts.get(observationRequestPath(attemptDirectory, 'before', 1));
  const identity = linearObservationRequestSchema.parse(JSON.parse(original ?? '{}')).identity;
  store.facts.set(
    observationExitPath(attemptDirectory, identity),
    JSON.stringify({ scope, identity, code: 1, stderr: '' }),
  );

  const settled = await observeBeforeLaunch(config, pool, {
    scope,
    directory: attemptDirectory,
    signal: before(),
  });
  expect(settled).toMatchObject({ phase: 'before', generation: 2 });
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 2))).toBe(true);
});

test('a second lost read writes a terminal unresolved marker and never reads again', async () => {
  store.facts.set(
    observationRequestPath(attemptDirectory, 'before', 2),
    JSON.stringify(requestFor({ generation: 2 })),
  );

  await expect(
    observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  const marker = store.facts.get(observationUnresolvedPath(attemptDirectory, 'before'));
  expect(marker).toBeDefined();
  expect(parseUnresolved(marker)).toMatchObject({
    phase: 'before',
    reason: 'READ_EXHAUSTED',
  });

  await expect(
    observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('two receipts for one phase are a conflict, never a choice', async () => {
  const settled = await observeBeforeLaunch(config, pool, {
    scope,
    directory: attemptDirectory,
    signal: before(),
  });
  if (!settled) {
    throw new Error('Expected a sealed before receipt.');
  }
  const second = requestFor({ generation: 2 });
  await saveLinearObservationReceipt(
    attemptDirectory,
    linearObservationReceiptSchema.parse({
      ...settled,
      identity: second.identity,
      generation: 2,
    }),
  );
  store.facts.set(observationRequestPath(attemptDirectory, 'before', 2), JSON.stringify(second));

  await expect(
    observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  expect(
    parseUnresolved(store.facts.get(observationUnresolvedPath(attemptDirectory, 'before'))),
  ).toMatchObject({ reason: 'RECEIPT_CONFLICT' });
});

test('a receipt without its request is a conflict', async () => {
  const orphan = {
    protocol: 'linear_mtest_observation_v2',
    phase: 'before',
    generation: 1,
    scope,
    identity: randomUUID(),
    issue_id: issue,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    destination: 'https://api.linear.app/graphql',
    observed_at: new Date().toISOString(),
    committed_at: new Date().toISOString(),
    issue: observedIssue,
  };
  store.facts.set(
    observationReceiptPath(attemptDirectory, {
      phase: 'before',
      generation: 1,
      identity: orphan.identity,
    }),
    JSON.stringify(orphan),
  );

  await expect(
    observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('a request from a different scope is refused', async () => {
  store.facts.set(
    observationRequestPath(attemptDirectory, 'before', 1),
    JSON.stringify(
      requestFor({ scope: { ...scope, org_id: '10000000-0000-4000-8000-000000000009' } }),
    ),
  );

  await expect(
    observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});
