import { beforeEach, expect, test, vi } from 'vitest';
import { ApiError } from '@malm/contracts';
import type * as Diagnostics from '../diagnostics.ts';
import type * as ChildPod from '../runtime/child-pod.ts';
import { host } from './main-host.fixture.ts';
import {
  action,
  config,
  diagnostic,
  podHost,
  pool,
  resetHost,
  scope,
  store,
} from './main.fixture.ts';
import { recordedPreparation } from './main-restart.fixture.ts';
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

test('claimed preparation passes the resolved binding identity to its launch gate', async () => {
  const policy = [
    {
      reference: 'TARGET_REF',
      revision: 1,
      purpose: 'product-test',
      destination: 'https://example.invalid',
      vault: {
        store: 'malm',
        connection_id: '10000000-0000-4000-8000-000000000006',
        version: 2,
        field: 'token',
      },
    },
  ];
  const refusal = new ApiError(409, 'CONNECTION_REFERENCE_UNAVAILABLE', 'Fixture binding changed.');
  host.credentials.mockResolvedValue({ environment: {}, policy });
  host.requestPreparation.mockRejectedValueOnce(refusal);

  await expect(
    runControllerPreparation({ config, pool, store, action, signal: new AbortController().signal }),
  ).rejects.toBe(refusal);
  expect(host.requestPreparation).toHaveBeenCalledWith(
    pool,
    scope,
    expect.objectContaining({ credentialPolicy: policy }),
  );
  expect(host.requestPreparation.mock.calls[0]?.[2].fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.uncertain).toHaveBeenCalledWith(pool, scope);
});

test.each(['CONNECTION_VERSION_UNAVAILABLE', 'CONNECTION_CHANGED'] as const)(
  'a claimed preparation closes without requesting launch when resolving credentials returns %s',
  async (code) => {
    const refusal = new ApiError(409, code, 'Fixture credential refused.');
    host.credentials.mockRejectedValueOnce(refusal);

    await expect(
      runControllerPreparation({
        config,
        pool,
        store,
        action,
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(refusal);

    expect(host.fail.mock.calls).toStrictEqual([[pool, scope]]);
    expect(host.uncertain).not.toHaveBeenCalled();
    expect(host.stage).not.toHaveBeenCalled();
    expect(host.requestPreparation).not.toHaveBeenCalled();
    expect(host.runChild).not.toHaveBeenCalled();
    expect(diagnostic()).toStrictEqual({
      name: 'ControllerOperationError',
      code,
      message: `Preparation could not resolve its connection credentials.; cause=Error[${code}]: Fixture credential refused.`,
      cause: undefined,
    });
  },
);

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
  ).rejects.toMatchObject({ code: 'CONNECTION_VERSION_UNAVAILABLE' });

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

test('an unchanged revision adopts its verified prepared image without building', async () => {
  const { saved, registry } = recordedPreparation();
  host.findReusable.mockResolvedValue(saved);
  host.runChild.mockResolvedValueOnce({
    code: 0,
    stdout: JSON.stringify(registry) + '\n',
    stderr: '',
  });

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify', image_export: saved.preparation.image_export },
  });
  expect(host.reuse).toHaveBeenCalledWith(pool, scope, saved);
  expect(host.requestPreparation).not.toHaveBeenCalled();
  expect(host.stage).not.toHaveBeenCalled();
});

test('a reusable image missing from the registry falls back to a fresh build', async () => {
  const { saved } = recordedPreparation();
  host.findReusable.mockResolvedValue(saved);
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(false);
  host.runChild.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'missing' });

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(host.reuse).not.toHaveBeenCalled();
  expect(host.stage).toHaveBeenCalledTimes(1);
});
