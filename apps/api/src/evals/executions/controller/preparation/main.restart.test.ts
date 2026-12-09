import { beforeEach, expect, test, vi } from 'vitest';
import { basename } from 'node:path';
import type * as Diagnostics from '../diagnostics.ts';
import type * as ChildPod from '../runtime/child-pod.ts';
import { host } from './main-host.fixture.ts';
import { namespace, podHost, pool, resetHost, scope } from './main.fixture.ts';
import { immutableFacts, recordedPreparation, restart } from './main-restart.fixture.ts';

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

test('a restart resumes the recorded coordinator result and commits it', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry) + '\n',
    stderr: '',
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  expect(host.readWork).toHaveBeenCalledTimes(3);
  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    entry: 'registry.py',
    invocation: { operation: 'verify', image_export: recorded.exported },
  });
  expect(host.commit).toHaveBeenCalledTimes(1);
  expect(host.commit.mock.calls[0]?.[2]?.image).toStrictEqual(recorded.saved);
  expect(host.commit.mock.calls[0]?.[2]?.stopped).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: recorded.stopped,
  });
  expect(host.commit.mock.calls[0]?.[2]?.expected).toStrictEqual({
    preparation_pod_namespace: namespace,
    preparation_pod_mode: true,
    preparation_exit_code: 0,
  });
  expect(host.fail).not.toHaveBeenCalled();
});

test('a restart immediately after sealing the transfer reuses its recorded builder exit', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry),
    stderr: '',
  });

  await restart({
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    transferred: true,
  });

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify' },
  });
  expect(host.commit.mock.calls[0]?.[2]?.image).toStrictEqual(recorded.saved);
  expect(host.fail).not.toHaveBeenCalled();
});

test.each(['verify', 'publish'] as const)(
  'a restart re-observes the recorded UID after slow registry %s',
  async (operation) => {
    const recorded = recordedPreparation();
    const afterRegistry = {
      ...podHost,
      observed_at: new Date(Date.parse(podHost.observed_at) + 61_000).toISOString(),
    };
    if (operation === 'publish') {
      host.runChild.mockResolvedValueOnce({ code: 1, stdout: '', stderr: '' });
    }
    host.runChild.mockImplementationOnce(() => {
      host.recoverPod.mockResolvedValue({ created: true, host: afterRegistry });
      return Promise.resolve({ code: 0, stdout: JSON.stringify(recorded.registry), stderr: '' });
    });

    await restart({
      exit: { code: 0 },
      observed: { outcome: 'prepared', preparation: recorded.preparation },
    });

    expect(host.runChild.mock.lastCall?.[1]).toMatchObject({ invocation: { operation } });
    expect(host.recoverPod).toHaveBeenCalledTimes(2);
    const lastRegistryCallOrder = host.runChild.mock.invocationCallOrder.at(-1);
    expect.assert(lastRegistryCallOrder !== undefined);
    expect(host.recoverPod.mock.invocationCallOrder[1]).toBeGreaterThan(lastRegistryCallOrder);
    expect(host.commit).toHaveBeenCalledTimes(1);
    expect(host.commit.mock.calls[0]?.[2]?.stopped).toStrictEqual({
      protocol: 'controller_preparation_stop_v1',
      scope,
      host: afterRegistry,
      preparation: recorded.stopped,
    });
    expect(host.fail).not.toHaveBeenCalled();
  },
);

test('a replacement UID observed after registry work prevents the resumed commit', async () => {
  const recorded = recordedPreparation();
  const replaced = { ...podHost, replacement_uid: 'replacement-uid' };
  host.runChild.mockImplementationOnce(() => {
    host.recoverPod.mockResolvedValue({ created: true, host: replaced });
    return Promise.resolve({ code: 0, stdout: JSON.stringify(recorded.registry), stderr: '' });
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(
    host.saveFact.mock.calls.some(([path]) => basename(String(path)) === 'prepared-image.json'),
  ).toBe(false);
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toMatchObject({ host: replaced });
});

test('a restart after verified publish re-saves the identical fact and commits', async () => {
  const recorded = recordedPreparation();
  const facts = immutableFacts({ 'prepared-image.json': recorded.saved });
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry) + '\n',
    stderr: '',
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  // The recorded export still verifies; replay never uploads it a second time.
  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    entry: 'registry.py',
    invocation: { operation: 'verify' },
  });
  // The pre-publish fact already exists and must be accepted unchanged.
  const reSave = host.saveFact.mock.calls.filter(([path]) =>
    String(path).endsWith('prepared-image.json'),
  );
  expect(reSave).toHaveLength(1);
  expect(reSave[0]?.[1]).toStrictEqual(recorded.saved);
  expect(facts.get('prepared-image.json')).toStrictEqual(recorded.saved);
  expect(host.commit).toHaveBeenCalledTimes(1);
  expect(host.commit.mock.calls[0]?.[2]?.image).toStrictEqual(recorded.saved);
  expect(host.commit.mock.calls[0]?.[2]?.stopped).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: recorded.stopped,
  });
  expect(host.fail).not.toHaveBeenCalled();
});

test.each(['verify', 'publish'] as const)(
  'a restart cancelled during registry %s closes the recorded pod before committing',
  async (operation) => {
    const recorded = recordedPreparation();
    const afterRegistry = {
      ...podHost,
      observed_at: new Date(Date.parse(podHost.observed_at) + 61_000).toISOString(),
    };
    const missing = { code: 1, stdout: '', stderr: '' };
    const verified = { code: 0, stdout: JSON.stringify(recorded.registry), stderr: '' };
    let cancelled = false;
    host.runChild.mockResolvedValue(verified);
    if (operation === 'publish') {
      host.runChild.mockResolvedValueOnce(missing);
    }
    host.runChild.mockImplementationOnce(async () => {
      await Promise.resolve();
      cancelled = true;
      host.recoverPod.mockResolvedValue({ created: true, host: afterRegistry });
      return operation === 'verify' ? missing : verified;
    });

    await restart({
      exit: { code: 0 },
      observed: { outcome: 'prepared', preparation: recorded.preparation },
      cancelledAfterRead: () => cancelled,
    });

    const operations = operation === 'verify' ? ['verify'] : ['verify', 'publish'];
    expect(host.runChild).toHaveBeenCalledTimes(operations.length);
    operations.forEach((expected, index) => {
      expect(host.runChild.mock.calls[index]?.[1]).toMatchObject({
        invocation: { operation: expected },
      });
    });
    expect(host.commit).not.toHaveBeenCalled();
    expect(host.saveFact).not.toHaveBeenCalledWith(
      expect.stringMatching(/prepared-image\.json$/),
      expect.anything(),
    );
    expect(host.fail).toHaveBeenCalledExactlyOnceWith(pool, scope, {
      stopped: {
        protocol: 'controller_preparation_stop_v1',
        scope,
        host: afterRegistry,
        preparation: recorded.stopped,
      },
      expected: {
        preparation_pod_namespace: namespace,
        preparation_pod_mode: true,
        preparation_exit_code: 0,
      },
    });
  },
);
