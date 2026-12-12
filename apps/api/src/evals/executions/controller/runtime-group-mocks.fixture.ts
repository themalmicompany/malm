import { vi } from 'vitest';
import { host } from './runtime-group-host.fixture.ts';
import type * as FileSystem from 'node:fs/promises';
import type { TimerOptions } from 'node:timers';
import type * as Timers from 'node:timers/promises';
import type * as controlModule from './control.ts';

/** Route every collaborator of runControllerTrials to the shared host. Import before runtime.ts. */
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    mkdir: () => Promise.resolve(),
    lstat: async () => {
      const info = await actual.lstat('.');
      Object.defineProperty(info, 'uid', { value: 0 });
      return info;
    },
    chown: () => Promise.resolve(),
    lchown: () => Promise.resolve(),
    chmod: () => Promise.resolve(),
  };
});
// Route heartbeat sleeps through the same fake clock as the deadline timers.
vi.mock('node:timers/promises', async (original) => ({
  ...(await original<typeof Timers>()),
  setTimeout: <T>(ms?: number, value?: T, options?: TimerOptions) =>
    new Promise<T | undefined>((resolve, reject) => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve(value);
      }, ms);
      const abort = () => {
        clearTimeout(timer);
        reject(new Error('Heartbeat sleep aborted.'));
      };
      signal?.addEventListener('abort', abort, { once: true });
    }),
}));
vi.mock('./runtime/placement.ts', () => ({ placeControllerTrial: host.place }));
vi.mock('./runtime/child.ts', () => ({
  runBoundedChild: host.runBoundedChild,
}));
vi.mock('./control.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof controlModule>()),
  kubernetesControl: host.kubernetesControl,
}));
vi.mock('./state.ts', () => ({ saveControllerFact: host.saveControllerFact }));
vi.mock('./credentials.ts', () => ({
  controllerTargetCredentials: host.controllerTargetCredentials,
}));
vi.mock('./model.ts', () => ({
  controllerModelCredential: host.controllerModelCredential,
  groupedRehearsalNonce: (nonce: string) => nonce,
}));
vi.mock('./preparation/inputs.ts', () => ({ copyControllerInputs: vi.fn() }));
vi.mock('./runtime/completion.ts', () => ({
  readControllerMemberCompletion: vi.fn(),
}));
vi.mock('./runtime/compute-placement.ts', () => ({
  computeName: vi.fn(),
  placeComputeRuntime: vi.fn(),
}));
vi.mock('./runtime/compute-inputs.ts', () => ({ stageComputeInputs: vi.fn() }));
vi.mock('./runtime/compute-access.ts', () => ({
  grantComputeTrialAccess: vi.fn(),
  revokeComputeTrialAccess: vi.fn(),
}));
vi.mock('./telemetry.ts', () => ({
  measureControllerPhase: (_phase: string, work: () => Promise<unknown>) => work(),
  observeControllerAgent: vi.fn(),
}));
vi.mock('./ownership.ts', () => ({
  renewTrialLease: host.renewTrialLease,
}));
vi.mock('./ownership-release.ts', () => ({
  holdTrialFinalization: host.holdTrialFinalization,
  markTrialUncertain: host.markTrialUncertain,
}));
vi.mock('./work.ts', () => ({
  readControllerWork: host.readControllerWork,
}));
