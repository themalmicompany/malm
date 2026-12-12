import { vi, type Mock } from 'vitest';
import { constants } from 'node:fs';
import type * as FileSystem from 'node:fs/promises';
import { access, open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { inputPathSchema } from '@malm/eval-contracts';
import type { controllerCaptureInvocationSchema } from '@malm/eval-contracts';
import type * as CaptureFiles from '../../apps/api/src/evals/executions/controller/capture/files.ts';
import type { releaseSettledComputeGroup } from '../../apps/api/src/evals/executions/controller/runtime/compute-lifecycle.ts';
import type { ExecutionControllerConfig } from '../../apps/api/src/evals/executions/controller/config.schema.ts';

// Import this module before any controller module: it registers the host mocks every capture
// suite shares.

export type CaptureInvocation = ReturnType<typeof controllerCaptureInvocationSchema.parse>;

const host = vi.hoisted(
  (): {
    facts: Map<string, string>;
    stateRoot: string;
    vaultDirectory: string;
    reclaimed: Set<string>;
    tamper: string | undefined;
    /** Extra run files the collector adds to the manifest. */
    evidence: string[];
    storeFailure: string | undefined;
    runDirectory: string;
    computeSpool: string;
    download: Mock<(...args: unknown[]) => Promise<unknown>>;
    releaseCompute: Mock<typeof releaseSettledComputeGroup>;
    runBoundedChild: Mock<
      (
        config: ExecutionControllerConfig,
        input: { unit: string; directory: string; entry: string; invocation: CaptureInvocation },
        signal: AbortSignal,
      ) => Promise<{ code: number | null; stdout: string; stderr: string }>
    >;
    kubernetesControl: Mock<
      (config: ExecutionControllerConfig, request: Record<string, unknown>) => Promise<unknown>
    >;
    observeAfterRelease: Mock<(...args: unknown[]) => Promise<unknown>>;
  } => ({
    facts: new Map<string, string>(),
    stateRoot: '',
    vaultDirectory: '',
    reclaimed: new Set<string>(),
    tamper: undefined,
    evidence: [],
    storeFailure: undefined,
    runDirectory: '',
    computeSpool: '',
    download: vi.fn(),
    releaseCompute: vi.fn(),
    runBoundedChild: vi.fn(),
    kubernetesControl: vi.fn(),
    observeAfterRelease: vi.fn(),
  }),
);

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** Opens the file only when it is a single-link regular file of the declared size. */
const openDeclaredFile = async (path: string, bytes: number): Promise<FileHandle> => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== bytes) {
      throw new Error('Capture file differs from its declared inventory.');
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
};

/** Walks the directory one component at a time, never following a symbolic link. */
const openWithoutDescriptors = async (directory: string, path: string, bytes: number) => {
  inputPathSchema.parse(path.startsWith('files/') ? path.slice('files/'.length) : path);
  if (resolve(directory) !== directory) {
    throw new Error('Capture directory must be an absolute normalized path.');
  }
  const parts = [...directory.split('/').filter(Boolean), ...path.split('/')];
  const name = parts.pop();
  if (!name) {
    throw new Error('Capture file name is missing.');
  }
  let parentPath = '/';
  let parent = await open(parentPath, directoryFlags);
  try {
    for (const part of parts) {
      const next = await open(join(parentPath, part), directoryFlags);
      await parent.close();
      parent = next;
      parentPath = join(parentPath, part);
    }
    return await openDeclaredFile(join(parentPath, name), bytes);
  } finally {
    await parent.close();
  }
};

vi.mock('../../apps/api/src/evals/executions/controller/state.ts', () => ({
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = host.facts.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    host.facts.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = host.facts.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = host.facts.get(path);
    if (text === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
}));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    chown: () => Promise.resolve(),
    lchown: (path: string, uid: number) => {
      if (uid === 0) {
        host.reclaimed.add(path);
      } else {
        host.reclaimed.delete(path);
      }
      return Promise.resolve();
    },
    // Linux refuses to rename a directory whose own mode forbids the `..` update, so a
    // non-root host needs temporary owner write permission with the sealed mode restored.
    rename: async (from: string, to: string) => {
      const info = await actual.lstat(from);
      if (process.getuid?.() === 0 || !info.isDirectory()) {
        return actual.rename(from, to);
      }
      const mode = info.mode & 0o7777;
      await actual.chmod(from, mode | 0o200);
      try {
        await actual.rename(from, to);
      } catch (error) {
        await actual.chmod(from, mode);
        throw error;
      }
      await actual.chmod(to, mode);
    },
    lstat: async (path: string) => {
      const info = await actual.lstat(path);
      if (host.stateRoot && path.startsWith(host.stateRoot)) {
        Object.defineProperty(info, 'uid', {
          value: host.reclaimed.has(path) || path === host.vaultDirectory ? 0 : 2000,
        });
      }
      return info;
    },
  };
});
vi.mock('../../apps/api/src/evals/executions/controller/capture/compute-download.ts', () => ({
  downloadComputeCapture: host.download,
}));
vi.mock(
  '../../apps/api/src/evals/executions/controller/runtime/compute-lifecycle.ts',
  async (original) => ({
    ...(await original<object>()),
    releaseSettledComputeGroup: host.releaseCompute,
  }),
);
vi.mock('../../apps/api/src/evals/executions/controller/runtime/child.ts', () => ({
  runBoundedChild: host.runBoundedChild,
}));
vi.mock('../../apps/api/src/evals/executions/controller/control.ts', async (original) => ({
  ...(await original<object>()),
  kubernetesControl: host.kubernetesControl,
  controllerKubectl: vi.fn(),
}));
vi.mock('../../apps/api/src/evals/executions/controller/capture/files.ts', async (original) => {
  const actual = await original<typeof CaptureFiles>();
  const descriptorRelative = await access('/proc/self/fd').then(
    () => true,
    () => false,
  );
  // A host without /proc/self/fd validates and walks the same path without descriptor-relative lookups.
  return descriptorRelative ? actual : { ...actual, openCaptureFile: openWithoutDescriptors };
});
vi.mock('../../apps/api/src/evals/executions/controller/model.ts', () => ({
  readControllerCaptureSecrets: () => Promise.resolve({ grant: undefined, durable: [] }),
}));
vi.mock('../../apps/api/src/evals/executions/controller/observation-lifecycle.ts', () => ({
  observeAfterRelease: host.observeAfterRelease,
}));

export { host };
