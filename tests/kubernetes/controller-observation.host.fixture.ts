import { vi, type Mock } from 'vitest';
import type * as FileSystem from 'node:fs/promises';

/** Routes the observation lifecycle's state, child and release collaborators to a virtual host. */
const facts = vi.hoisted(() => ({ store: new Map<string, string>(), root: '' }));
const host = vi.hoisted(
  (): {
    runBoundedChild: Mock<
      (config: unknown, input: { invocation: { issue_id: string } }) => Promise<unknown>
    >;
    pinnedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
    retainedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
    resolvePublicDestination: Mock<(...args: unknown[]) => Promise<unknown>>;
  } => ({
    runBoundedChild: vi.fn(),
    pinnedControllerRuntime: vi.fn(),
    retainedControllerRuntime: vi.fn(),
    resolvePublicDestination: vi.fn(),
  }),
);

vi.mock('../../apps/api/src/evals/executions/controller/state.ts', () => ({
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = facts.store.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    facts.store.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = facts.store.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = facts.store.get(path);
    if (text === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
}));
vi.mock('../../apps/api/src/evals/executions/controller/runtime/child.ts', () => ({
  runBoundedChild: host.runBoundedChild,
}));
// The fact store is virtual; only the controller state tree is listed from it.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    readdir: (path: string) => {
      if (facts.root && path.startsWith(facts.root)) {
        return Promise.resolve(
          [...facts.store.keys()]
            .filter((entry) => entry.startsWith(path + '/'))
            .map((entry) => entry.slice(path.length + 1))
            .filter((entry) => !entry.includes('/')),
        );
      }
      return actual.readdir(path);
    },
  };
});
vi.mock('../../apps/api/src/evals/executions/controller/release.ts', () => ({
  pinnedControllerRuntime: host.pinnedControllerRuntime,
  retainedControllerRuntime: host.retainedControllerRuntime,
}));
vi.mock('@malm/http-client/public-destination', () => ({
  resolvePublicDestination: host.resolvePublicDestination,
}));

export { facts, host };
