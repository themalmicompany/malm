import { beforeEach, expect, test, vi } from 'vitest';
import type * as Diagnostics from '../diagnostics.ts';
import type * as ChildPod from '../runtime/child-pod.ts';
import { host } from './main-host.fixture.ts';
import {
  action,
  config,
  name,
  namespace,
  podHost,
  pool,
  preparationSha256,
  resetHost,
  scope,
  store,
  unit,
  work,
} from './main.fixture.ts';
import { recordedPreparation, recoveredRefusal, restart } from './main-restart.fixture.ts';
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

test('a restart cancelled during registry verification never starts an upload', async () => {
  const recorded = recordedPreparation();
  let cancelled = false;
  host.runChild.mockImplementation(async () => {
    await Promise.resolve();
    cancelled = true;
    return { code: 1, stdout: '', stderr: '' };
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    cancelledAfterRead: () => cancelled,
  });

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify' },
  });
  expect(host.fail).toHaveBeenCalledOnce();
  expect(host.commit).not.toHaveBeenCalled();
});

test('a live pod cancelled during registry verification never starts an upload', async () => {
  const recorded = recordedPreparation();
  const active = { ...work(), organization_live: true, cancelled: false };
  host.readWork.mockImplementation(() => Promise.resolve({ ...active }));
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  host.runChild
    .mockResolvedValueOnce({
      code: 0,
      stdout: JSON.stringify({ outcome: 'prepared', preparation: recorded.preparation }),
      stderr: '',
    })
    .mockImplementationOnce(async () => {
      await Promise.resolve();
      active.cancelled = true;
      return { code: 1, stdout: '', stderr: '' };
    });

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(active.cancelled).toBe(true);
  expect(host.runChild).toHaveBeenCalledTimes(2);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({ invocation: { operation: 'prepare' } });
  expect(host.runChild.mock.calls[1]?.[1]).toMatchObject({ invocation: { operation: 'verify' } });
  expect(host.fail).toHaveBeenCalledOnce();
  expect(host.commit).not.toHaveBeenCalled();
});

test('a live pod stop proof with a replacement UID refuses before registry work', async () => {
  const recorded = recordedPreparation();
  const replaced = { ...podHost, replacement_uid: 'replacement-uid' };
  host.readWork.mockResolvedValue({ ...work(), organization_live: true, cancelled: false });
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: replaced });
  host.runChild
    .mockResolvedValueOnce({
      code: 0,
      stdout: JSON.stringify({ outcome: 'prepared', preparation: recorded.preparation }),
      stderr: '',
    })
    .mockResolvedValueOnce({ code: 1, stdout: '', stderr: '' })
    .mockResolvedValue({ code: 0, stdout: JSON.stringify(recorded.registry), stderr: '' });

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({ invocation: { operation: 'prepare' } });
  expect(host.saveFact).not.toHaveBeenCalledWith(
    expect.stringMatching(/prepared-image\.json$/),
    expect.anything(),
  );
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledOnce();
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toMatchObject({
    host: replaced,
    preparation: { refusal_code: 'PREPARATION_POD_FAILED' },
  });
});

test('a restart with a prior upload intent verifies without sending a second upload', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: '' });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    publishRequested: true,
  });

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify' },
  });
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledOnce();
});

test('a cancellation during the publish fence stops before transmitting the archive', async () => {
  const recorded = recordedPreparation();
  let cancelled = false;
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: '' });
  host.saveFact.mockImplementation(async (path: string) => {
    await Promise.resolve();
    if (path.endsWith('publish-requested.json')) {
      cancelled = true;
    }
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    cancelledAfterRead: () => cancelled,
  });

  expect(host.runChild).toHaveBeenCalledOnce();
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { operation: 'verify' },
  });
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledOnce();
});

test('cancellation at the commit fence does not log preparation success', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry),
    stderr: '',
  });
  host.commit.mockResolvedValue('cancelled');
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await restart({
      exit: { code: 0 },
      observed: { outcome: 'prepared', preparation: recorded.preparation },
    });

    expect(host.commit).toHaveBeenCalledOnce();
    expect(host.fail).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining('controller_preparation_finished'),
    );
  } finally {
    log.mockRestore();
  }
});

test('a restart cancelled after its first read closes the recorded pod without publishing', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(recorded.registry) + '\n',
    stderr: '',
  });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    cancelledAfterRead: () => true,
  });

  expect(host.readWork).toHaveBeenCalledTimes(2);
  expect(host.recoverPod).toHaveBeenCalledTimes(1);
  // A cancellation observed before publish never verifies, uploads or commits.
  expect(host.runChild.mock.calls).toHaveLength(0);
  expect(host.commit).not.toHaveBeenCalled();
  // The recorded UID still closes through the existing cancellation transaction.
  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: recorded.stopped,
  });
  expect(host.fail.mock.calls[0]?.[2]?.expected).toStrictEqual({
    preparation_pod_namespace: namespace,
    preparation_pod_mode: true,
    preparation_exit_code: 0,
  });
});

test('an export with no controller-recorded exit refuses without a commit', async () => {
  const recorded = recordedPreparation();

  await restart({
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toStrictEqual(
    recoveredRefusal({
      exit_code: null,
      refusal_code: 'PREPARATION_POD_RECOVERED',
      message:
        'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
    }),
  );
});

test('a retained pod result with a refusal code refuses without a commit', async () => {
  const recorded = recordedPreparation();

  await restart({
    exit: { code: 0 },
    observed: {
      outcome: 'prepared',
      preparation: {
        ...recorded.preparation,
        stopped: {
          ...recorded.stopped,
          refusal_code: 'PREPARATION_POD_CONTAINERS_UNAVAILABLE',
        },
      },
    },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toStrictEqual(
    recoveredRefusal({
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_RECOVERED',
      message:
        'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
    }),
  );
});

test('a retained pod result with a late message refuses without a commit', async () => {
  const recorded = recordedPreparation();

  await restart({
    exit: { code: 0 },
    observed: {
      outcome: 'prepared',
      preparation: {
        ...recorded.preparation,
        stopped: { ...recorded.stopped, message: 'late coordinator note' },
      },
    },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toStrictEqual(
    recoveredRefusal({
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_RECOVERED',
      message:
        'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
    }),
  );
});

test('an export that fails registry verification refuses without a commit', async () => {
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValue({ code: 1, stdout: '', stderr: 'registry unavailable' });

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
  });

  expect(host.runChild).toHaveBeenCalledTimes(2);
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toStrictEqual(
    recoveredRefusal({
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_FAILED',
      message:
        'Pod-mode preparation did not complete: Frozen preparation image is not completely verified in the private registry.',
    }),
  );
});

test('a stop proof for a different pod UID refuses without a commit', async () => {
  const recorded = recordedPreparation();
  const replacement = 'other-pod-uid';

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    recovered: {
      created: true,
      host: { ...podHost, uid: replacement, replacement_uid: replacement },
    },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: { ...podHost, uid: replacement, replacement_uid: replacement },
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_RECOVERED',
      message:
        'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
    },
  });
});

test('a restart without a recorded pod creation refuses without a commit', async () => {
  const recorded = recordedPreparation();
  const absent = {
    kind: 'pod' as const,
    protocol: 'controller_preparation_pod_v1' as const,
    unit,
    namespace,
    name,
    pod_absent: true as const,
    observed_at: new Date().toISOString(),
  };

  await restart({
    exit: { code: 0 },
    observed: { outcome: 'prepared', preparation: recorded.preparation },
    recovered: { created: false, host: absent },
  });

  expect(host.runChild).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toStrictEqual({
    protocol: 'controller_preparation_no_start_v1',
    scope,
    host: absent,
    launch: 'not_requested',
    preparation_resources_absent: true,
  });
});
