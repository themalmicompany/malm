import { vi } from 'vitest';
import type { createComputeResource } from './compute-access.ts';

/**
 * The mocked host the child-pod tests share: journal facts, kubectl, the sealed stop
 * helper, resource creates and the journal filesystem. It imports nothing else, so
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
};

/** Journal facts live in `host.facts`, keyed by path. */
export const stateDouble = () => ({
  optionalControllerFact: vi.fn((path: string) => Promise.resolve(host.facts.get(path) ?? null)),
  saveControllerFact: vi.fn((path: string, value: unknown) => {
    host.facts.set(path, value);
    return Promise.resolve();
  }),
});
