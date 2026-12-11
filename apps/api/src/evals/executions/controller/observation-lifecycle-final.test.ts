import { randomUUID } from 'node:crypto';
import type * as FileSystem from 'node:fs/promises';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  linearObservationReceiptSchema,
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
} from '@malm/eval-contracts';
import type * as ObservationCredentialModule from './observation-credential.ts';
import { observeAfterRelease, observeBeforeLaunch } from './observation-lifecycle.ts';
import {
  observationReceiptPath,
  observationRequestPath,
  observationUnresolvedPath,
  saveLinearObservationReceipt,
} from './observation.ts';
import { host, store } from './observation-lifecycle-mocks.fixture.ts';
import {
  artifact,
  baseConfig,
  before,
  captureSha,
  configFor,
  configSha,
  issue,
  observedIssue,
  otherIssue,
  parseUnresolved,
  podIdentity,
  pool,
  releaseFor,
  requestFor,
  scope,
  source,
  useObservationLifecycle,
  workFor,
} from './observation-lifecycle.fixture.ts';

vi.mock(
  './state.ts',
  async () => (await import('./observation-lifecycle-mocks.fixture.ts')).stateModule,
);
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof FileSystem>()),
  readdir: (await import('./observation-lifecycle-mocks.fixture.ts')).listFacts,
}));
vi.mock(
  './release.ts',
  async () => (await import('./observation-lifecycle-mocks.fixture.ts')).releaseModule,
);
vi.mock(
  './runtime/child.ts',
  async () => (await import('./observation-lifecycle-mocks.fixture.ts')).childModule,
);
vi.mock(
  '@malm/http-client/public-destination',
  async () => (await import('./observation-lifecycle-mocks.fixture.ts')).publicDestinationModule,
);
vi.mock('./observation-credential.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ObservationCredentialModule>()),
  readObservationConnection: (await import('./observation-lifecycle-mocks.fixture.ts'))
    .credentialHost.readObservationConnection,
}));
vi.mock(
  './work.ts',
  async () => (await import('./observation-lifecycle-mocks.fixture.ts')).workModule,
);

const lifecycle = useObservationLifecycle();
let config = baseConfig;
let attemptDirectory = '';
beforeEach(() => {
  ({ config, attemptDirectory } = lifecycle);
});

test('two receipts for one phase are a conflict, never a choice', async () => {
  const settled = await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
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
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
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
    observationReceiptPath(attemptDirectory, 'before', 1, orphan.identity),
    JSON.stringify(orphan),
  );

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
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
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('the final read is skipped once acknowledged or when the frozen config declares none', async () => {
  expect(
    await observeAfterRelease(
      config,
      pool,
      scope,
      releaseFor({ pending: false }),
      attemptDirectory,
      before(),
    ),
  ).toBeNull();

  host.readReleasedControllerWork.mockResolvedValue(workFor(configFor(false)));
  expect(
    await observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before()),
  ).toBeNull();
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('a declaring trial with no sealed baseline is unresolved and never acknowledged', async () => {
  await expect(
    observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(
    parseUnresolved(store.facts.get(observationUnresolvedPath(attemptDirectory, 'after'))),
  ).toMatchObject({ phase: 'after', reason: 'RELEASE_MISMATCH' });
});

test('a baseline sealed under different frozen work is unresolved', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  host.readReleasedControllerWork.mockResolvedValue({
    ...workFor(),
    input_manifest: { ...workFor().input_manifest, sha256: 'd'.repeat(64) },
  });

  await expect(
    observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
});

test('the final read follows the stop and binds its acknowledgement', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  const released = releaseFor();

  const receipt = await observeAfterRelease(
    config,
    pool,
    scope,
    released,
    attemptDirectory,
    before(),
  );
  expect(receipt).toMatchObject({
    phase: 'after',
    generation: 1,
    capture_sha256: captureSha,
    release_acknowledgement_sha256: captureSha,
    issue_id: issue,
  });
  expect(receipt?.phase === 'after' && receipt.stop_proof_sha256).toMatch(/^[a-f0-9]{64}$/u);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(2);

  const reused = await observeAfterRelease(
    config,
    pool,
    scope,
    released,
    attemptDirectory,
    before(),
  );
  expect(reused).toStrictEqual(receipt);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(2);
});

test('a stop identity or capture manifest that differs from the release is refused', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());

  await expect(
    observeAfterRelease(
      config,
      pool,
      scope,
      releaseFor({ stopIdentity: { ...podIdentity, uid: 'other-pod' } }),
      attemptDirectory,
      before(),
    ),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);

  await expect(
    observeAfterRelease(
      config,
      pool,
      scope,
      releaseFor({ configSha: '0'.repeat(64) }),
      attemptDirectory,
      before(),
    ),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(
    parseUnresolved(store.facts.get(observationUnresolvedPath(attemptDirectory, 'after'))),
  ).toMatchObject({ phase: 'after', reason: 'RELEASE_MISMATCH' });
});

test('a final read before the committed stop is refused without a receipt', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  const stoppedAt = new Date(Date.now() + 30_000).toISOString();
  const releasedAt = new Date(Date.now() + 31_000).toISOString();

  await expect(
    observeAfterRelease(
      config,
      pool,
      scope,
      releaseFor({ stoppedAt, releasedAt }),
      attemptDirectory,
      before(),
    ),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CONFLICT' });
  expect(
    [...store.facts.keys()].filter((path) => path.includes('observation-after-1-')),
  ).toHaveLength(0);
});

test('no grading, verdict or result fact is written by either phase', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  await observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before());

  for (const [path, text] of store.facts) {
    expect(path.includes('outcome') || path.includes('verdict') || path.includes('grade')).toBe(
      false,
    );
    expect(text).not.toContain(otherIssue);
  }
});
