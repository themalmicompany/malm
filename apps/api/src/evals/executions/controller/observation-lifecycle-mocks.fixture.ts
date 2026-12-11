import { vi, type Mock } from 'vitest';
import type * as FileSystem from 'node:fs/promises';
import { parseJson } from '@malm/contracts';
import type * as ObservationCredentialModule from './observation-credential.ts';

/** Route the observation lifecycle's collaborators to an in-memory host. Import before the lifecycle. */
const store = vi.hoisted(() => ({ facts: new Map<string, string>() }));
const credentialHost = vi.hoisted(
  (): { readObservationConnection: Mock<(...args: unknown[]) => Promise<unknown>> } => ({
    readObservationConnection: vi.fn(),
  }),
);
const host = vi.hoisted(
  (): {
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
  } => ({
    readControllerWork: vi.fn(),
    readReleasedControllerWork: vi.fn(),
    pinnedControllerRuntime: vi.fn(),
    retainedControllerRuntime: vi.fn(),
    runBoundedChild: vi.fn(),
    resolvePublicDestination: vi.fn(),
  }),
);

vi.mock('./state.ts', () => ({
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
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof FileSystem>()),
  readdir: (path: string) =>
    Promise.resolve(
      [...store.facts.keys()]
        .filter((entry) => entry.startsWith(path + '/'))
        .map((entry) => entry.slice(path.length + 1))
        .filter((entry) => !entry.includes('/')),
    ),
}));
vi.mock('./release.ts', () => ({
  pinnedControllerRuntime: host.pinnedControllerRuntime,
  retainedControllerRuntime: host.retainedControllerRuntime,
}));
vi.mock('./runtime/child.ts', () => ({ runBoundedChild: host.runBoundedChild }));
vi.mock('@malm/http-client/public-destination', () => ({
  resolvePublicDestination: host.resolvePublicDestination,
}));
vi.mock('./observation-credential.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ObservationCredentialModule>()),
  readObservationConnection: credentialHost.readObservationConnection,
}));
vi.mock('./work.ts', () => ({
  readControllerWork: host.readControllerWork,
  readReleasedControllerWork: host.readReleasedControllerWork,
}));

export { credentialHost, host, store };
