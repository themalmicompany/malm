import { vi, type Mock } from 'vitest';
import { parseJson } from '@malm/contracts';

/** Controller facts the mocked state module keeps in memory, keyed by path. */
export const store = { facts: new Map<string, string>() };
export const credentialHost: {
  readObservationConnection: Mock<(...args: unknown[]) => Promise<unknown>>;
} = { readObservationConnection: vi.fn() };
export const host: {
  readControllerWork: Mock<(...args: unknown[]) => Promise<unknown>>;
  readReleasedControllerWork: Mock<(...args: unknown[]) => Promise<unknown>>;
  pinnedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
  retainedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
  runBoundedChild: Mock<
    (
      config: unknown,
      input: { invocation: { issue_id: string } },
    ) => Promise<{ code: number | null; stdout: string; stderr: string }>
  >;
  resolvePublicDestination: Mock<(...args: unknown[]) => Promise<unknown>>;
} = {
  readControllerWork: vi.fn(),
  readReleasedControllerWork: vi.fn(),
  pinnedControllerRuntime: vi.fn(),
  retainedControllerRuntime: vi.fn(),
  runBoundedChild: vi.fn(),
  resolvePublicDestination: vi.fn(),
};

/** Replacement for `./state.ts`: facts live in `store` and never change once saved. */
export const stateModule = {
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = store.facts.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    store.facts.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = store.facts.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(parseJson(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = store.facts.get(path);
    if (text === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(schema.parse(parseJson(text)));
  },
};
/** Replacement for `readdir`: the direct children of `path` among the stored facts. */
export const listFacts = (path: string) =>
  Promise.resolve(
    [...store.facts.keys()]
      .filter((entry) => entry.startsWith(path + '/'))
      .map((entry) => entry.slice(path.length + 1))
      .filter((entry) => !entry.includes('/')),
  );
export const releaseModule = {
  pinnedControllerRuntime: host.pinnedControllerRuntime,
  retainedControllerRuntime: host.retainedControllerRuntime,
};
export const childModule = { runBoundedChild: host.runBoundedChild };
export const publicDestinationModule = {
  resolvePublicDestination: host.resolvePublicDestination,
};
export const workModule = {
  readControllerWork: host.readControllerWork,
  readReleasedControllerWork: host.readReleasedControllerWork,
};
