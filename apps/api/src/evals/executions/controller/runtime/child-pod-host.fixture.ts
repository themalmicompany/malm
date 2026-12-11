import { vi } from 'vitest';
import type { kubernetesChild } from '../sandbox/kubernetes-child.ts';
import type { createComputeResource } from './compute-access.ts';

/**
 * The mocked host the child-pod tests share: journal facts, kubectl, the sealed stop
 * helper, the environment's child operations, resource creates and the journal filesystem. It imports nothing else, so
 * each test file's `vi.mock` factory can load it while the mocked modules resolve.
 */
export const host = {
  facts: new Map<string, unknown>(),
  kubectl: vi.fn<(config: unknown, args: string[]) => Promise<{ stdout: string }>>(),
  control: vi.fn<(config: unknown, request: object) => Promise<unknown>>(),
  create: vi.fn<typeof createComputeResource>(),
  mkdir: vi.fn<(...args: unknown[]) => Promise<void>>(),
  readdir: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  rename: vi.fn<(...args: unknown[]) => Promise<void>>(),
  /** Malm's Kubernetes environment, which places offline and inspector children. */
  child: {
    place: vi.fn<typeof kubernetesChild.place>(),
    discard: vi.fn<typeof kubernetesChild.discard>(),
    stage: vi.fn<typeof kubernetesChild.stage>(),
    invoke: vi.fn<typeof kubernetesChild.invoke>(),
    export: vi.fn<typeof kubernetesChild.export>(),
  },
};

/** The `vi.mock` factory for the environment adapter. */
export const kubernetesChildDouble = () => ({ kubernetesChild: host.child });

/** Journal facts live in `host.facts`, keyed by path. */
export const stateDouble = () => ({
  optionalControllerFact: vi.fn((path: string) => Promise.resolve(host.facts.get(path) ?? null)),
  saveControllerFact: vi.fn((path: string, value: unknown) => {
    host.facts.set(path, value);
    return Promise.resolve();
  }),
});
