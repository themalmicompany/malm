import { expect, test } from 'vitest';
import {
  attemptDirectory,
  before,
  captureSha,
  config,
  configFor,
  issue,
  otherIssue,
  parseUnresolved,
  podIdentity,
  pool,
  releaseFor,
  scope,
  workFor,
} from './observation-lifecycle.fixture.ts';
import { host, store } from './observation-lifecycle-mocks.fixture.ts';
import { observeAfterRelease, observeBeforeLaunch } from './observation-lifecycle.ts';
import { observationUnresolvedPath } from './observation.ts';

test('the final read is skipped once acknowledged or when the frozen config declares none', async () => {
  expect(
    await observeAfterRelease(config, pool, {
      scope,
      released: releaseFor({ pending: false }),
      directory: attemptDirectory,
      signal: before(),
    }),
  ).toBeNull();

  host.readReleasedControllerWork.mockResolvedValue(workFor(configFor(false)));
  expect(
    await observeAfterRelease(config, pool, {
      scope,
      released: releaseFor(),
      directory: attemptDirectory,
      signal: before(),
    }),
  ).toBeNull();
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('a declaring trial with no sealed baseline is unresolved and never acknowledged', async () => {
  await expect(
    observeAfterRelease(config, pool, {
      scope,
      released: releaseFor(),
      directory: attemptDirectory,
      signal: before(),
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(
    parseUnresolved(store.facts.get(observationUnresolvedPath(attemptDirectory, 'after'))),
  ).toMatchObject({ phase: 'after', reason: 'RELEASE_MISMATCH' });
});

test('a baseline sealed under different frozen work is unresolved', async () => {
  await observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() });
  host.readReleasedControllerWork.mockResolvedValue({
    ...workFor(),
    input_manifest: { ...workFor().input_manifest, sha256: 'd'.repeat(64) },
  });

  await expect(
    observeAfterRelease(config, pool, {
      scope,
      released: releaseFor(),
      directory: attemptDirectory,
      signal: before(),
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
});

test('the final read follows the stop and binds its acknowledgement', async () => {
  await observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() });
  const released = releaseFor();

  const receipt = await observeAfterRelease(config, pool, {
    scope,
    released: released,
    directory: attemptDirectory,
    signal: before(),
  });
  expect(receipt).toMatchObject({
    phase: 'after',
    generation: 1,
    capture_sha256: captureSha,
    release_acknowledgement_sha256: captureSha,
    issue_id: issue,
  });
  expect(receipt?.phase === 'after' && receipt.stop_proof_sha256).toMatch(/^[a-f0-9]{64}$/u);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(2);

  const reused = await observeAfterRelease(config, pool, {
    scope,
    released: released,
    directory: attemptDirectory,
    signal: before(),
  });
  expect(reused).toStrictEqual(receipt);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(2);
});

test('a stop identity or capture manifest that differs from the release is refused', async () => {
  await observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() });

  await expect(
    observeAfterRelease(config, pool, {
      scope,
      released: releaseFor({ stopIdentity: { ...podIdentity, uid: 'other-pod' } }),
      directory: attemptDirectory,
      signal: before(),
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);

  await expect(
    observeAfterRelease(config, pool, {
      scope,
      released: releaseFor({ configSha: '0'.repeat(64) }),
      directory: attemptDirectory,
      signal: before(),
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(
    parseUnresolved(store.facts.get(observationUnresolvedPath(attemptDirectory, 'after'))),
  ).toMatchObject({ phase: 'after', reason: 'RELEASE_MISMATCH' });
});

test('a final read before the committed stop is refused without a receipt', async () => {
  await observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() });
  const stoppedAt = new Date(Date.now() + 30_000).toISOString();
  const releasedAt = new Date(Date.now() + 31_000).toISOString();

  await expect(
    observeAfterRelease(config, pool, {
      scope,
      released: releaseFor({ stoppedAt, releasedAt }),
      directory: attemptDirectory,
      signal: before(),
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CONFLICT' });
  expect(
    [...store.facts.keys()].filter((path) => path.includes('observation-after-1-')),
  ).toHaveLength(0);
});

test('no grading, verdict or result fact is written by either phase', async () => {
  await observeBeforeLaunch(config, pool, { scope, directory: attemptDirectory, signal: before() });
  await observeAfterRelease(config, pool, {
    scope,
    released: releaseFor(),
    directory: attemptDirectory,
    signal: before(),
  });

  for (const [path, text] of store.facts) {
    expect(path.includes('outcome') || path.includes('verdict') || path.includes('grade')).toBe(
      false,
    );
    expect(text).not.toContain(otherIssue);
  }
});
