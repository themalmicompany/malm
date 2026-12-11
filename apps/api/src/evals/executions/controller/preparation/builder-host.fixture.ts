import { vi, type Mock } from 'vitest';
import type * as NodeChildProcess from 'node:child_process';
import type * as NodeFiles from 'node:fs/promises';

type ExecCallback = (error: unknown, stdout: unknown, stderr?: string) => void;
/** The `execFile(file, args, options, callback)` call each builder exec records. */
type ExecFileCall = [file: string, args: string[], options: unknown, callback: ExecCallback];

/**
 * The builder's host boundaries; each builder test file mocks these modules with
 * these doubles. This module imports nothing it doubles, so a mock factory can
 * load it while the doubled module is still being mocked.
 */
export const host = {
  execFile: vi.fn<(...call: ExecFileCall) => unknown>(),
  /** Probe files take a configurable uid so the not-root-owned refusal stays reachable. */
  probeOwnership: { uid: 0 },
};

export const childProcessDouble = (actual: typeof NodeChildProcess) => ({
  ...actual,
  execFile: host.execFile,
});

export const controlDouble = () => ({
  controllerKubectlArgs: () => [],
  controllerChildEnvironment: () => ({}),
});

export const childDouble = (): { runControllerRegistry: Mock } => ({
  runControllerRegistry: vi.fn(),
});

export const childPodDouble = (): Record<string, unknown> => ({
  ChildPodError: class ChildPodError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.name = 'ChildPodError';
      this.code = code;
    }
  },
  preparationBuilderJournal: vi.fn(),
  preparePreparationPod: vi.fn(),
  verifyPreparationBuilder: vi.fn(),
});

/** The real controller fact store and probe checks require root ownership, which
 * a test user cannot create. Stubbing only the reported uid (exactly as
 * `state.test.ts` does) keeps every other read real. */
export const filesDouble = (files: typeof NodeFiles) => ({
  ...files,
  open: async (
    path: Parameters<typeof NodeFiles.open>[0],
    flags: Parameters<typeof NodeFiles.open>[1],
    mode: Parameters<typeof NodeFiles.open>[2],
  ) => {
    const handle = await files.open(path, flags, mode);
    const inspect = handle.stat.bind(handle);
    return Object.assign(handle, {
      stat: async () => {
        const info = await inspect();
        // Facts are controller-owned (root); probe evidence uses the configured uid.
        const uid = String(path).includes('/probes/') ? host.probeOwnership.uid : 0;
        return Object.assign(info, { uid });
      },
    });
  },
});

/**
 * Answer each `execFile(file, args, options, callback)` call with `reply`. The
 * mock records a call before it runs the implementation, so the arguments are
 * read from that record.
 */
export const replyToBuilderExec = (reply: (args: string[], callback: ExecCallback) => unknown) => {
  host.execFile.mockImplementation(() => {
    const call = host.execFile.mock.lastCall;
    if (!call) {
      throw new Error('execFile ran without a recorded call.');
    }
    const [, args, , callback] = call;
    return reply(args, callback);
  });
};
