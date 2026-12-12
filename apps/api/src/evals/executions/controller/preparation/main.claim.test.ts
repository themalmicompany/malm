import { beforeEach, expect, test, vi } from 'vitest';
import type * as Diagnostics from '../diagnostics.ts';
import type * as ChildPod from '../runtime/child-pod.ts';
import { host } from './main-host.fixture.ts';
import { action, config, podHost, pool, resetHost, scope, store } from './main.fixture.ts';
import { runControllerPreparation } from './main.ts';

vi.mock('node:fs/promises', async () => {
  const { host } = await import('./main-host.fixture.ts');
  return { mkdir: host.mkdir, lstat: host.lstat };
});
vi.mock('../actions/ownership.ts', async () =>
  (await import('./main-host.fixture.ts')).ownershipDouble(),
);
vi.mock('../actions/preparation.ts', async () =>
  (await import('./main-host.fixture.ts')).preparationDouble(),
);
vi.mock('../actions/preparation-reuse.ts', async () =>
  (await import('./main-host.fixture.ts')).reuseDouble(),
);
vi.mock('../release.ts', async () => ({
  pinnedControllerRuntime: (await import('./main-host.fixture.ts')).host.pinnedRuntime,
}));
vi.mock('../runtime/child.ts', async () =>
  (await import('./main-host.fixture.ts')).registryDouble(),
);
vi.mock('./builder.ts', async () => (await import('./main-host.fixture.ts')).builderDouble());
vi.mock('../runtime/child-pod.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildPod>()),
  recoverPreparationPod: (await import('./main-host.fixture.ts')).host.recoverPod,
}));
vi.mock('../diagnostics.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Diagnostics>()),
  reportControllerError: (await import('./main-host.fixture.ts')).host.reportError,
}));
vi.mock('../control.ts', async () => ({
  controllerKubectl: (await import('./main-host.fixture.ts')).host.kubectl,
}));
vi.mock('../state.ts', async () => (await import('./main-host.fixture.ts')).stateDouble());
vi.mock('../credentials.ts', async () => ({
  controllerTargetCredentials: (await import('./main-host.fixture.ts')).host.credentials,
}));
vi.mock('./inputs.ts', async () => (await import('./main-host.fixture.ts')).inputsDouble());

beforeEach(resetHost);

test('a claimed preparation cannot launch with missing vault provenance', async () => {
  host.credentials.mockResolvedValue({
    environment: { TARGET: 'fixture' },
    policy: [
      {
        reference: 'TARGET_REF',
        revision: 1,
        purpose: 'product-test',
        destination: 'https://example.invalid',
      },
    ],
  });

  await expect(
    runControllerPreparation({ config, pool, store, action, signal: new AbortController().signal }),
  ).rejects.toMatchObject({ code: 'SECRET_VERSION_UNAVAILABLE' });

  expect(host.fail.mock.calls).toStrictEqual([[pool, scope]]);
  expect(host.uncertain).not.toHaveBeenCalled();
  expect(host.stage).not.toHaveBeenCalled();
  expect(host.requestPreparation).not.toHaveBeenCalled();
  expect(host.renew).not.toHaveBeenCalled();
  expect(host.runChild).not.toHaveBeenCalled();
});

test('a claimed preparation leaves a transient credential error retryable', async () => {
  const transient = new Error('Database blip');
  host.credentials.mockRejectedValueOnce(transient);

  await expect(
    runControllerPreparation({ config, pool, store, action, signal: new AbortController().signal }),
  ).rejects.toBe(transient);

  expect(host.fail).not.toHaveBeenCalled();
  expect(host.uncertain).not.toHaveBeenCalled();
  expect(host.stage).not.toHaveBeenCalled();
  expect(host.requestPreparation).not.toHaveBeenCalled();
  expect(host.runChild).not.toHaveBeenCalled();
});

test('a Connection-backed preparation never carries target credential values', async () => {
  host.requestPreparation.mockResolvedValue(true);
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: '' });
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(host.runChild).toHaveBeenCalledTimes(1);
  const intent = host.saveFact.mock.calls.find(([path]) => String(path).endsWith('intent.json'));
  expect(JSON.stringify(intent?.[1])).not.toContain('"environment"');
  expect(JSON.stringify(host.saveFact.mock.calls)).not.toContain('TARGET_TOKEN');
  expect(JSON.stringify(host.requestPreparation.mock.calls)).not.toContain('TARGET_TOKEN');
});
